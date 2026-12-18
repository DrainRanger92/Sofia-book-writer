/**
 * Гигиена HTTP/API после T-001 (T-025): лог неожиданного `500` без данных
 * запроса и лимиты тела через настоящий роутер.
 *
 * Проверяется поведение, а не формулировки:
 * - неожиданное исключение обработчика даёт `500 internal_error` и одну запись
 *   в логе с `code`/`status`/`describeError`; `initData`, тело, имя автора,
 *   текст рукописи и токен бота в лог не попадают;
 * - ожидаемые отказы (`403`, `404`, `413`, `408`) не пишутся как необработанный
 *   сбой — это не ошибка сервера;
 * - `413` и `408` приходят из роутера через `jsonBody`/`audioBody`, а не только
 *   из тестового HTTP-сервера `body.ts`. Здесь для этого подменена таблица
 *   маршрутов (механизм роутера без обработчиков); настоящие маршруты тела
 *   проверяются отдельно: `test/api-security.test.ts` (JSON 413 на
 *   `POST /api/books`) и `test/api-dictation.test.ts` (408 на
 *   `POST /api/dictation/audio`).
 *
 * Сеть наружу, токены и `.env` не нужны: сервер на loopback, `pg-mem`,
 * фейковая `initData`.
 */
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiRoute } from "../src/http/api/router.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
import { startTestServer, testConfig, type TestServer } from "./helpers/http.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const AUTHOR_MARKER = "АВТОР-МАРКЕР";
const LOGIN_MARKER = "author-marker-login";
const MANUSCRIPT_MARKER = "ТЕКСТ-РУКОПИСИ-МАРКЕР";

const UNEXPECTED_LOG_MESSAGE = "необработанная ошибка API";

function routesEchoBody(): ApiRoute[] {
  return [
    {
      method: "POST",
      pattern: "/api/test/body",
      handler: async (context) => ({
        status: 200,
        body: { body: await context.jsonBody() },
      }),
    },
  ];
}

function routesUnexpectedFailure(): ApiRoute[] {
  return [
    {
      method: "POST",
      pattern: "/api/test/boom",
      handler: async (context) => {
        // Автор разрешается до сбоя: его имя не должно попасть в лог.
        await context.author();
        await context.jsonBody();
        throw new Error("сбой пула: postgresql://sofia:unit-secret@db/sofia");
      },
    },
  ];
}

function routesAudioBody(): ApiRoute[] {
  return [
    {
      method: "POST",
      pattern: "/api/test/audio",
      handler: async (context) => {
        const body = await context.audioBody();
        return { status: 200, body: { sizeBytes: body.sizeBytes } };
      },
    },
  ];
}

function authHeaders(initData: string): Record<string, string> {
  return {
    origin: TEST_PUBLIC_URL,
    "x-telegram-init-data": initData,
    "content-type": "application/json",
  };
}

describe("HTTP-гигиена: 500 в лог без данных запроса", () => {
  let server: TestServer | undefined;
  let app: TestApp | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("пишет code/status/describeError и не раскрывает initData, тело и автора", async () => {
    app = await createTestApp();
    server = await startTestServer({ app, routes: routesUnexpectedFailure() });
    const initData = buildSignedInitData({
      firstName: AUTHOR_MARKER,
      username: LOGIN_MARKER,
    });

    const response = await fetch(`${server.baseUrl}/api/test/boom`, {
      method: "POST",
      headers: authHeaders(initData),
      body: JSON.stringify({ text: MANUSCRIPT_MARKER }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: { code: "internal_error", message: "Внутренняя ошибка сервиса." },
    });

    await vi.waitFor(() => {
      expect(
        server?.logs.some((entry) => entry.message === UNEXPECTED_LOG_MESSAGE),
      ).toBe(true);
    });
    const entry = server.logs.find(
      (item) => item.message === UNEXPECTED_LOG_MESSAGE,
    );
    expect(entry?.level).toBe("error");
    expect(entry?.fields["code"]).toBe("internal_error");
    expect(entry?.fields["status"]).toBe(500);
    // `describeError` — имя типа и сообщение; строка подключения замаскирована.
    expect(String(entry?.fields["error"])).toContain("Error:");
    expect(String(entry?.fields["error"])).not.toContain("unit-secret");

    const serialized = JSON.stringify(server.logs);
    expect(serialized).not.toContain(initData);
    expect(serialized).not.toContain(AUTHOR_MARKER);
    expect(serialized).not.toContain(LOGIN_MARKER);
    expect(serialized).not.toContain(MANUSCRIPT_MARKER);
    expect(serialized).not.toContain(TEST_BOT_TOKEN);
  });

  it("сбой временного файла аудио (storage_failed) — 500 с причиной в логе", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "sofia-storage-failed-"));
    // Каталог загрузок — обычный файл: `mkdir` не может его создать, поэтому
    // `readAudioBody` отдаёт `storage_failed`, а роутер — 500 internal_error.
    const notADir = join(tempDir, "not-a-dir");
    await writeFile(notADir, "x", "utf8");
    server = await startTestServer({
      routes: routesAudioBody(),
      uploadTmpDir: notADir,
    });

    const response = await fetch(`${server.baseUrl}/api/test/audio`, {
      method: "POST",
      headers: {
        origin: TEST_PUBLIC_URL,
        "x-telegram-init-data": buildSignedInitData(),
        "content-type": "audio/webm",
      },
      body: new Uint8Array(8).fill(1),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: { code: "internal_error", message: "Внутренняя ошибка сервиса." },
    });

    await vi.waitFor(() => {
      expect(
        server?.logs.some((entry) => entry.message === UNEXPECTED_LOG_MESSAGE),
      ).toBe(true);
    });
    const entry = server.logs.find(
      (item) => item.message === UNEXPECTED_LOG_MESSAGE,
    );
    expect(entry?.fields["code"]).toBe("internal_error");
    expect(entry?.fields["status"]).toBe(500);
    expect(String(entry?.fields["error"])).toContain("BodyReadError");
  });

  it("ожидаемые 404 и 403 не пишутся как необработанный сбой", async () => {
    server = await startTestServer();

    await fetch(`${server.baseUrl}/api/does-not-exist`);
    await fetch(`${server.baseUrl}/api/session`, {
      headers: {
        origin: "https://evil.example.test",
        "x-telegram-init-data": buildSignedInitData(),
      },
    });

    await vi.waitFor(() => {
      expect(server?.logs.filter((entry) => entry.message === "http-запрос")).toHaveLength(2);
    });
    expect(
      server.logs.filter((entry) => entry.message === UNEXPECTED_LOG_MESSAGE),
    ).toEqual([]);
  });
});

describe("HTTP-гигиена: DELETE без Idempotency-Key и логи без initData/ownerId", () => {
  let server: TestServer | undefined;
  let app: TestApp | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
  });

  it("удаляет книгу и главу без ключа идемпотентности, а логи без initData и ownerId", async () => {
    app = await createTestApp();
    server = await startTestServer({ app });
    const telegramId = 730_001;
    const initData = buildSignedInitData({
      userId: telegramId,
      firstName: AUTHOR_MARKER,
      username: LOGIN_MARKER,
    });
    const author = await app.authors.ensureAuthor({
      telegramId,
      firstName: AUTHOR_MARKER,
      username: LOGIN_MARKER,
    });
    const book = await app.books.createBook(author.id, MANUSCRIPT_MARKER);
    const added = await app.chapters.addChapter(author.id, {
      title: AUTHOR_MARKER,
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    const headers = {
      ...authHeaders(initData),
      origin: TEST_PUBLIC_URL,
    };

    const chapterDelete = await fetch(
      `${server.baseUrl}/api/chapters/${added.chapter.id}`,
      { method: "DELETE", headers },
    );
    const bookDelete = await fetch(`${server.baseUrl}/api/books/${book.id}`, {
      method: "DELETE",
      headers,
    });

    expect(chapterDelete.status).toBe(204);
    expect(await chapterDelete.text()).toBe("");
    expect(bookDelete.status).toBe(204);
    expect(await bookDelete.text()).toBe("");

    const accessLogs = server.logs.filter((entry) => entry.message === "http-запрос");
    expect(accessLogs).toHaveLength(2);
    for (const entry of accessLogs) {
      expect(Object.keys(entry.fields).sort()).toEqual([
        "durationMs",
        "method",
        "route",
        "status",
      ]);
      expect(entry.fields["method"]).toBe("DELETE");
      expect(entry.fields["status"]).toBe(204);
    }
    expect(server.logs.map((entry) => entry.fields["route"])).toEqual([
      "/api/chapters/:chapterId",
      "/api/books/:bookId",
    ]);
    const serialized = JSON.stringify(server.logs);
    for (const forbidden of [
      initData,
      author.id,
      book.id,
      added.chapter.id,
      MANUSCRIPT_MARKER,
      AUTHOR_MARKER,
      LOGIN_MARKER,
      "ownerId",
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }
  });
});

describe("HTTP-гигиена: 413 и 408 через роутер", () => {
  let server: TestServer | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("JSON больше TMA_JSON_MAX_BYTES даёт 413 payload_too_large", async () => {
    server = await startTestServer({
      // Минимально допустимый лимит конфига: тело заметно больше.
      config: testConfig({ TMA_JSON_MAX_BYTES: "1024" }),
      routes: routesEchoBody(),
    });

    const response = await fetch(`${server.baseUrl}/api/test/body`, {
      method: "POST",
      headers: authHeaders(buildSignedInitData()),
      body: JSON.stringify({ text: "x".repeat(2_048) }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: { code: "payload_too_large", message: "Слишком большой запрос." },
    });
  });

  it("таймаут чтения аудио даёт 408 request_timeout и пустой каталог", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "sofia-router-audio-"));
    server = await startTestServer({
      routes: routesAudioBody(),
      uploadTmpDir: tempDir,
      audioBodyTimeoutMs: 50,
    });

    const request = httpRequest(`${server.baseUrl}/api/test/audio`, {
      method: "POST",
      headers: {
        origin: TEST_PUBLIC_URL,
        "x-telegram-init-data": buildSignedInitData(),
        "content-type": "audio/webm",
        "content-length": "100",
      },
    });
    const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
      request.once("response", resolve);
      request.once("error", reject);
    });
    request.write("partial");

    const response = await responsePromise;
    expect(response.statusCode).toBe(408);
    response.resume();
    request.destroy();

    expect(await readdir(tempDir)).toEqual([]);
    // 408 — ожидаемый отказ клиенту, а не сбой сервера.
    expect(
      server.logs.filter((entry) => entry.message === UNEXPECTED_LOG_MESSAGE),
    ).toEqual([]);
  });
});
