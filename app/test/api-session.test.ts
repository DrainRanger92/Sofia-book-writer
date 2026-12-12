import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Author } from "../src/domain/types.js";
import {
  TEST_PUBLIC_URL,
  TEST_TELEGRAM_ID,
  buildSignedInitData,
} from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

function initDataFor(
  telegramId = TEST_TELEGRAM_ID,
  overrides: Parameters<typeof buildSignedInitData>[0] = {},
): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
    ...overrides,
  });
}

function authHeaders(initData: string): Record<string, string> {
  return { "x-telegram-init-data": initData };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function errorOf(body: Record<string, unknown>): Record<string, unknown> {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)
    : {};
}

describe("GET /api/session", () => {
  let app: TestApp;
  let server: TestServer;
  let author: Author;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, TEST_TELEGRAM_ID);
    server = await startTestServer({
      app,
      config: testConfig({ TELEGRAM_BOT_USERNAME: "sofia_bot" }),
      now: () => NOW_MS,
    });
  });

  afterEach(async () => {
    await server.close();
    await app.close();
  });

  it("идемпотентно создаёт автора и возвращает публичные данные", async () => {
    const response = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor()),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await readJson(response);
    expect(body["author"]).toEqual({ firstName: "София", username: "sofia" });
    expect(body["activeBook"]).toBeNull();
    expect(body["activeChapter"]).toBeNull();
    expect(body["botUsername"]).toBe("sofia_bot");
    expect(body["publicUrl"]).toBe(TEST_PUBLIC_URL);
    expect(body["limits"]).toEqual({
      maxAudioSec: 600,
      maxAudioBytes: 20_000_000,
      maxJsonBytes: 65_536,
    });
    // Внутренние идентификаторы и telegram_id наружу не попадают.
    const text = JSON.stringify(body);
    expect(text).not.toContain('"telegramId"');
    expect(text).not.toContain(String(TEST_TELEGRAM_ID));
    expect(text).not.toContain(author.id);
  });

  it("повторный запрос не создаёт второго автора", async () => {
    const first = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor()),
    });
    const second = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor(TEST_TELEGRAM_ID, { username: "sofia_new" })),
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await readJson(second))["author"]).toEqual({
      firstName: "София",
      username: "sofia_new",
    });

    const count = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from authors where telegram_id = $1",
      [TEST_TELEGRAM_ID],
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("показывает активные книгу и главу владельца", async () => {
    const book = await app.books.createBook(author.id, "Моя книга");
    const added = await app.chapters.addChapter(author.id, { title: "Первая глава" });
    expect(added.kind).toBe("created");

    const response = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor()),
    });
    const body = await readJson(response);

    expect(body["activeBook"]).toEqual({ id: book.id, title: "Моя книга" });
    const chapter = body["activeChapter"] as Record<string, unknown>;
    expect(chapter["title"]).toBe("Первая глава");
    expect(chapter["position"]).toBe(0);
    expect(typeof chapter["id"]).toBe("string");
  });

  it("не показывает активные книгу и главу другого автора", async () => {
    const other = await createAuthor(app, 700_002, "other");
    await app.books.createBook(other.id, "ЧУЖАЯ-КНИГА");

    const response = await fetch(
      `${server.baseUrl}/api/session?ownerId=${other.id}&telegramId=700002`,
      { headers: authHeaders(initDataFor()) },
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).not.toContain("ЧУЖАЯ-КНИГА");
    expect(text).not.toContain(other.id);
    expect((JSON.parse(text) as Record<string, unknown>)["activeBook"]).toBeNull();
  });

  it("без initData отвечает 401 по-русски и JSON, а не HTML", async () => {
    const response = await fetch(`${server.baseUrl}/api/session`);
    const text = await response.text();

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(text).not.toContain("<html");
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(errorOf(body)).toEqual({
      code: "unauthorized",
      message: "Откройте мини-приложение из бота.",
    });
  });

  it("отклоняет подделанный hash, чужой токен и слишком длинную строку", async () => {
    const forged = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor(TEST_TELEGRAM_ID, { hash: "b".repeat(64) })),
    });
    const foreignToken = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(
        initDataFor(TEST_TELEGRAM_ID, { botToken: "000000000:other-test-token" }),
      ),
    });
    const tooLong = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders("x".repeat(8 * 1024 + 1)),
    });

    expect(forged.status).toBe(401);
    expect(foreignToken.status).toBe(401);
    expect(tooLong.status).toBe(401);
  });

  it("отклоняет просроченный и будущий auth_date и отсутствие user", async () => {
    const expired = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor(TEST_TELEGRAM_ID, { authDate: NOW_SEC - 86_401 })),
    });
    const future = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor(TEST_TELEGRAM_ID, { authDate: NOW_SEC + 61 })),
    });
    const noUser = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor(TEST_TELEGRAM_ID, { omitUser: true })),
    });

    for (const response of [expired, future, noUser]) {
      expect(response.status).toBe(401);
      expect(errorOf(await readJson(response))["code"]).toBe("unauthorized");
    }
  });

  it("отклоняет чужой Origin и методы без Origin", async () => {
    const foreignGet = await fetch(`${server.baseUrl}/api/session`, {
      headers: { ...authHeaders(initDataFor()), origin: "https://evil.example.test" },
    });

    expect(foreignGet.status).toBe(403);
    expect(errorOf(await readJson(foreignGet))["code"]).toBe("forbidden_origin");

    for (const method of ["POST", "PATCH", "DELETE"]) {
      const response = await fetch(`${server.baseUrl}/api/session`, {
        method,
        headers: authHeaders(initDataFor()),
      });
      expect(response.status, method).toBe(403);
      expect(errorOf(await readJson(response))["code"], method).toBe(
        "forbidden_origin",
      );
    }
  });

  it("принимает GET с Origin TMA и отклоняет неподдерживаемый метод", async () => {
    const allowed = await fetch(`${server.baseUrl}/api/session`, {
      headers: { ...authHeaders(initDataFor()), origin: TEST_PUBLIC_URL },
    });
    const wrongMethod = await fetch(`${server.baseUrl}/api/session`, {
      method: "POST",
      headers: { ...authHeaders(initDataFor()), origin: TEST_PUBLIC_URL },
    });

    expect(allowed.status).toBe(200);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
    expect(errorOf(await readJson(wrongMethod))["code"]).toBe("method_not_allowed");
  });

  it("без TMA_PUBLIC_URL API отвечает 503 tma_unavailable", async () => {
    await server.close();
    server = await startTestServer({
      app,
      config: testConfig({ TMA_PUBLIC_URL: "" }),
      now: () => NOW_MS,
    });

    const response = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor()),
    });

    expect(response.status).toBe(503);
    expect(errorOf(await readJson(response))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });
  });

  it("без токена бота API недоступен", async () => {
    await server.close();
    server = await startTestServer({
      app,
      config: testConfig({ TELEGRAM_BOT_TOKEN: "" }),
      now: () => NOW_MS,
    });

    const response = await fetch(`${server.baseUrl}/api/session`, {
      headers: authHeaders(initDataFor()),
    });

    expect(response.status).toBe(503);
    expect(errorOf(await readJson(response))["code"]).toBe("tma_unavailable");
  });
});
