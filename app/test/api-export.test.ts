/**
 * HTTP-контракт экспорта TMA (T-013): `POST /api/export`
 * (specs/003-tma/plan.md §4.2).
 *
 * TMA выбирает книгу/главу и формат, а сервер собирает актуальный текст и
 * отправляет файл в личный чат автора. Поэтому тест проверяет не только тело
 * ответа, но и фактическую доставку через фейковый `MessagingPort`: `chatId`
 * равен `author.telegramId`, имя и MIME берутся у рендерера MVP, а содержимое
 * файла в ответ TMA не попадает.
 *
 * Пустая книга возвращает сообщение и не создаёт ни файла, ни сообщения в чате;
 * чужая/несуществующая цель — одинаковый `404 not_found` без названий и id;
 * повтор с тем же `Idempotency-Key` не отправляет второй файл, параллельный
 * дубль получает `409 busy`, а временный файл в `EXPORT_DIR` удаляется после
 * отправки и при ошибке. Экспорт не меняет активные настройки и рукопись.
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem`, фейковом `MessagingPort`
 * и временном каталоге: сеть, Telegram, токены и `.env` не нужны.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCX_MIME_TYPE } from "../src/adapters/export/docx.js";
import { MARKDOWN_MIME_TYPE } from "../src/adapters/export/markdown.js";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import {
  exportFormatSchema,
  exportResponseSchema,
  exportScopeSchema,
  type ExportResponse,
} from "../src/api/contracts.js";
import {
  EXPORT_FORMATS,
  EXPORT_SCOPES,
} from "../src/domain/export.js";
import type { Author } from "../src/domain/types.js";
import { createExportService } from "../src/services/export.js";
import { buildSignedInitData, TEST_PUBLIC_URL } from "./helpers/init-data.js";
import { startTestServer, type TestServer } from "./helpers/http.js";
import {
  createFakeMessagingPort,
  createSilentLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createTestApp, type TestApp } from "./helpers/services.js";
import { docxParagraphs, readZipText } from "./helpers/zip.js";

const NOW_MS = 1_820_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 860_001;
const BOB = 860_002;
const FIXED_NOW = new Date("2026-02-14T23:30:00.000Z");
const DATE = "2026-02-14";
const OLD_UPDATED_AT = new Date("2020-01-02T03:04:05.000Z");

function authHeaders(telegramId = ALICE): Record<string, string> {
  return {
    "x-telegram-init-data": buildSignedInitData({
      authDate: NOW_SEC,
      userId: telegramId,
      firstName: "София",
      username: "sofia",
    }),
  };
}

interface PostOptions {
  key?: string;
  /** Не отправлять `Idempotency-Key` вовсе (проверка обязательности). */
  omitKey?: boolean;
  telegramId?: number;
}

function postExport(
  server: TestServer,
  body: unknown,
  options: PostOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    ...authHeaders(options.telegramId ?? ALICE),
    origin: TEST_PUBLIC_URL,
    "content-type": "application/json",
  };
  const key = options.omitKey === true ? undefined : (options.key ?? randomUUID());
  if (key !== undefined) {
    headers["idempotency-key"] = key;
  }
  return fetch(`${server.baseUrl}/api/export`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function errorOf(body: Record<string, unknown>): {
  code?: unknown;
  message?: unknown;
} {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown; message?: unknown })
    : {};
}

async function readContract(response: Response): Promise<ExportResponse> {
  expect(response.headers.get("content-type")).toContain("application/json");
  return exportResponseSchema.parse(await response.json());
}

function decode(data: Uint8Array): string {
  return new TextDecoder("utf-8").decode(data);
}

describe("TMA: API экспорта (T-013)", () => {
  let app: TestApp;
  let alice: Author;
  let bob: Author;
  let messaging: FakeMessagingPort;
  let directory: string;
  let server: TestServer;

  beforeEach(async () => {
    app = await createTestApp();
    alice = await app.authors.ensureAuthor({
      telegramId: ALICE,
      username: "sofia",
      firstName: "София",
    });
    bob = await app.authors.ensureAuthor({
      telegramId: BOB,
      username: "other",
      firstName: "Другой",
    });
    messaging = createFakeMessagingPort();
    directory = await mkdtemp(join(tmpdir(), "sofia-api-export-"));
    server = await startTestServer({
      app,
      now: () => NOW_MS,
      exporter: createExportService({
        books: app.repositories.books,
        chapters: app.repositories.chapters,
        storage: createFileExportStorage(directory),
        messaging,
        logger: createSilentLogger(),
        now: () => FIXED_NOW,
      }),
    });
  });

  afterEach(async () => {
    await server.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  interface SeededBook {
    bookId: string;
    chapterIds: string[];
  }

  async function seedBook(
    owner: Author,
    title: string,
    chapters: readonly { title: string; text: string }[],
  ): Promise<SeededBook> {
    const book = await app.books.createBook(owner.id, title);
    const chapterIds: string[] = [];
    for (const chapter of chapters) {
      const result = await app.chapters.addChapter(owner.id, {
        title: chapter.title,
        bookId: book.id,
      });
      if (result.kind !== "created") {
        throw new Error(`глава не создана: ${result.kind}`);
      }
      await app.database.pool.query("update chapters set text = $1 where id = $2", [
        chapter.text,
        result.chapter.id,
      ]);
      chapterIds.push(result.chapter.id);
    }
    return { bookId: book.id, chapterIds };
  }

  function expectNoTemporaryFiles(): Promise<void> {
    return expect(readdir(directory)).resolves.toEqual([]);
  }

  it("контракт экспорта использует доменные форматы и цели", () => {
    // Схемы собраны из тех же списков, что реестр рендереров: новый формат
    // нельзя добавить в API, забыв рендерер, и наоборот.
    expect(exportFormatSchema.options).toEqual([...EXPORT_FORMATS]);
    expect(exportScopeSchema.options).toEqual([...EXPORT_SCOPES]);
  });

  it("отправляет всю книгу в Markdown и DOCX: в ответе только имя и формат", async () => {
    const seeded = await seedBook(alice, "Моя книга", [
      { title: "Глава 1", text: "Первый текст." },
      { title: "Глава 2", text: "Второй текст." },
    ]);

    const markdownResponse = await postExport(server, {
      scope: "book",
      targetId: seeded.bookId,
      format: "markdown",
    });
    expect(markdownResponse.status).toBe(200);
    const markdownBody = await readContract(markdownResponse);
    expect(markdownBody).toEqual({
      kind: "sent",
      filename: `moya-kniga-${DATE}.md`,
      format: "markdown",
    });
    // TMA не получает ни байтов файла, ни MIME, ни служебных полей.
    expect(Object.keys(markdownBody).sort()).toEqual(["filename", "format", "kind"]);
    const rawMarkdownBody = JSON.stringify(markdownBody);
    expect(rawMarkdownBody).not.toContain("Первый текст.");
    expect(rawMarkdownBody).not.toContain("Второй текст.");

    expect(messaging.documents).toHaveLength(1);
    const markdown = messaging.documents[0];
    expect(markdown?.chatId).toBe(ALICE);
    expect(markdown?.document.filename).toBe(`moya-kniga-${DATE}.md`);
    expect(markdown?.document.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(decode(markdown?.document.data ?? new Uint8Array())).toBe(
      [
        "# Моя книга",
        "## Глава 1",
        "Первый текст.",
        "## Глава 2",
        "Второй текст.",
      ].join("\n\n") + "\n",
    );
    await expectNoTemporaryFiles();

    const docxResponse = await postExport(server, {
      scope: "book",
      targetId: seeded.bookId,
      format: "docx",
    });
    expect(docxResponse.status).toBe(200);
    expect(await readContract(docxResponse)).toEqual({
      kind: "sent",
      filename: `moya-kniga-${DATE}.docx`,
      format: "docx",
    });

    expect(messaging.documents).toHaveLength(2);
    const docx = messaging.documents[1];
    expect(docx?.chatId).toBe(ALICE);
    expect(docx?.document.filename).toBe(`moya-kniga-${DATE}.docx`);
    expect(docx?.document.mimeType).toBe(DOCX_MIME_TYPE);
    const paragraphs = docxParagraphs(
      readZipText(docx?.document.data ?? new Uint8Array(), "word/document.xml"),
    );
    expect(paragraphs).toContainEqual({ style: "Heading1", text: "Моя книга" });
    expect(paragraphs).toContainEqual({ style: "Heading2", text: "Глава 1" });
    expect(paragraphs).toContainEqual({ style: "Heading2", text: "Глава 2" });
    expect(paragraphs.map((paragraph) => paragraph.text)).toEqual(
      expect.arrayContaining(["Первый текст.", "Второй текст."]),
    );
    await expectNoTemporaryFiles();
  });

  it("отправляет одну главу в Markdown и DOCX без остальных глав", async () => {
    const seeded = await seedBook(alice, "Книга", [
      { title: "Первая", text: "Текст первой." },
      { title: "Вторая", text: "Текст второй." },
    ]);
    const second = seeded.chapterIds[1];
    if (second === undefined) {
      throw new Error("тестовая глава не создана");
    }

    const markdownResponse = await postExport(server, {
      scope: "chapter",
      targetId: second,
      format: "markdown",
    });
    expect(markdownResponse.status).toBe(200);
    expect(await readContract(markdownResponse)).toEqual({
      kind: "sent",
      filename: `vtoraya-${DATE}.md`,
      format: "markdown",
    });
    const markdown = messaging.documents[0];
    expect(markdown?.chatId).toBe(ALICE);
    expect(markdown?.document.mimeType).toBe(MARKDOWN_MIME_TYPE);
    const text = decode(markdown?.document.data ?? new Uint8Array());
    expect(text).toBe("# Вторая\n\nТекст второй.\n");
    expect(text).not.toContain("Текст первой.");
    await expectNoTemporaryFiles();

    const docxResponse = await postExport(server, {
      scope: "chapter",
      targetId: second,
      format: "docx",
    });
    expect(docxResponse.status).toBe(200);
    expect(await readContract(docxResponse)).toEqual({
      kind: "sent",
      filename: `vtoraya-${DATE}.docx`,
      format: "docx",
    });
    const docx = messaging.documents[1];
    expect(docx?.chatId).toBe(ALICE);
    expect(docx?.document.mimeType).toBe(DOCX_MIME_TYPE);
    const paragraphs = docxParagraphs(
      readZipText(docx?.document.data ?? new Uint8Array(), "word/document.xml"),
    );
    expect(paragraphs).toContainEqual({ style: "Heading1", text: "Вторая" });
    expect(paragraphs.map((paragraph) => paragraph.text)).toContain("Текст второй.");
    expect(paragraphs.map((paragraph) => paragraph.text)).not.toContain("Текст первой.");
    await expectNoTemporaryFiles();
  });

  it("пустая книга — только сообщение в ответе, без файла и без сообщения в чат", async () => {
    const empty = await seedBook(alice, "Пустая книга", []);

    for (const format of ["markdown", "docx"] as const) {
      const response = await postExport(server, {
        scope: "book",
        targetId: empty.bookId,
        format,
      });
      expect(response.status).toBe(200);
      const body = await readContract(response);
      expect(body).toEqual({
        kind: "empty-book",
        message: expect.stringContaining("нет глав"),
      });
      if (body.kind === "empty-book") {
        expect(body.message).toContain("Пустая книга");
      }
      // Сообщение показывает TMA: сервис не отправляет его в чат отдельно.
      expect(messaging.sent).toHaveLength(0);
      expect(messaging.documents).toHaveLength(0);
      await expectNoTemporaryFiles();
    }
  });

  it("чужая и несуществующая книга или глава — одинаковый 404 без названий и id", async () => {
    const own = await seedBook(alice, "Своя книга", [
      { title: "Своя глава", text: "Свой текст." },
    ]);
    const foreign = await seedBook(bob, "Чужая книга", [
      { title: "Секретная глава", text: "Секретный текст." },
    ]);
    const foreignChapter = foreign.chapterIds[0];
    if (foreignChapter === undefined) {
      throw new Error("чужая глава не создана");
    }

    const cases: { body: unknown; telegramId: number }[] = [
      {
        body: { scope: "book", targetId: foreign.bookId, format: "markdown" },
        telegramId: ALICE,
      },
      {
        body: { scope: "chapter", targetId: foreignChapter, format: "docx" },
        telegramId: ALICE,
      },
      {
        body: {
          scope: "book",
          targetId: "00000000-0000-4000-8000-000000000000",
          format: "markdown",
        },
        telegramId: ALICE,
      },
      {
        body: {
          scope: "chapter",
          targetId: randomUUID(),
          format: "docx",
        },
        telegramId: ALICE,
      },
      // Не-UUID тоже неотличим от чужого id: ответ тот же, без подсказки.
      {
        body: { scope: "book", targetId: "not-a-uuid", format: "markdown" },
        telegramId: ALICE,
      },
      {
        body: { scope: "chapter", targetId: "../../etc/passwd", format: "docx" },
        telegramId: ALICE,
      },
    ];

    const bodies: string[] = [];
    for (const item of cases) {
      const response = await postExport(server, item.body, {
        telegramId: item.telegramId,
        key: randomUUID(),
      });
      expect(response.status).toBe(404);
      const raw = await response.text();
      bodies.push(raw);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(errorOf(parsed)).toEqual({
        code: "not_found",
        message: "Не найдено.",
      });
      // В ответе нет названий, текста и id чужой книги/главы.
      expect(raw).not.toContain("Чужая книга");
      expect(raw).not.toContain("Секретная глава");
      expect(raw).not.toContain("Секретный текст.");
      expect(raw).not.toContain(foreign.bookId);
      expect(raw).not.toContain(foreignChapter);
    }
    // Чужое, отсутствующее и не-UUID различаются только запросом, не ответом.
    expect(new Set(bodies).size).toBe(1);
    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expectNoTemporaryFiles();

    // Свою цель тот же автор экспортирует: 404 не «сломал» маршрут.
    const ownResponse = await postExport(server, {
      scope: "book",
      targetId: own.bookId,
      format: "markdown",
    });
    expect(ownResponse.status).toBe(200);
    expect(messaging.documents).toHaveLength(1);
  });

  it("повтор с тем же Idempotency-Key не отправляет второй файл", async () => {
    const seeded = await seedBook(alice, "Книга", [
      { title: "Глава", text: "Текст." },
    ]);
    const key = randomUUID();
    const request = {
      scope: "book",
      targetId: seeded.bookId,
      format: "markdown",
    };

    const first = await postExport(server, request, { key });
    expect(first.status).toBe(200);
    const firstBody = await readContract(first);

    const second = await postExport(server, request, { key });
    expect(second.status).toBe(200);
    expect(await readContract(second)).toEqual(firstBody);

    // Повтор получил сохранённый ответ и не выполнил отправку ещё раз.
    expect(messaging.documents).toHaveLength(1);
    expect(messaging.sent).toHaveLength(0);
    await expectNoTemporaryFiles();
  });

  it("параллельный дубль получает 409 busy, второй файл не отправляется", async () => {
    const seeded = await seedBook(alice, "Книга", [
      { title: "Глава", text: "Текст." },
    ]);
    const send = messaging.sendDocument.bind(messaging);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let held = false;
    messaging.sendDocument = async (chatId, document) => {
      if (!held) {
        held = true;
        signalStarted();
        await gate;
      }
      return send(chatId, document);
    };

    const key = randomUUID();
    const request = {
      scope: "book",
      targetId: seeded.bookId,
      format: "docx",
    };
    const firstPromise = postExport(server, request, { key });
    await started;

    const duplicate = await postExport(server, request, { key });
    expect(duplicate.status).toBe(409);
    expect(errorOf(await jsonOf(duplicate))).toEqual({
      code: "busy",
      message: expect.stringContaining("уже выполняется"),
    });

    release();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect((await readContract(first)).kind).toBe("sent");
    expect(messaging.documents).toHaveLength(1);
    await expectNoTemporaryFiles();
  });

  it("ошибка отправки — 502 с русским сообщением, файл удалён", async () => {
    const seeded = await seedBook(alice, "Секретная рукопись", [
      { title: "Тайная глава", text: "Секретный текст." },
    ]);
    const send = messaging.sendDocument.bind(messaging);
    messaging.sendDocument = async () => {
      throw new Error("Telegram недоступен");
    };

    const key = randomUUID();
    const response = await postExport(
      server,
      { scope: "book", targetId: seeded.bookId, format: "markdown" },
      { key },
    );
    expect(response.status).toBe(502);
    const body = await jsonOf(response);
    const error = errorOf(body);
    expect(error["code"]).toBe("export_failed");
    expect(error["message"]).toBe(
      "Не удалось отправить файл в чат. Попробуйте ещё раз.",
    );
    // В ответе нет ни названия книги, ни текста рукописи.
    expect(JSON.stringify(body)).not.toContain("Секретная рукопись");
    expect(JSON.stringify(body)).not.toContain("Секретный текст.");
    expect(messaging.documents).toHaveLength(0);
    await expectNoTemporaryFiles();

    // Причина внешнего сбоя в логе есть, данных рукописи там нет.
    const failure = server.logs.find(
      (entry) => entry.message === "экспорт не доставлен",
    );
    expect(failure?.level).toBe("warn");
    expect(failure?.fields["reason"]).toBe("ExportDeliveryError: Telegram недоступен");
    expect(JSON.stringify(server.logs)).not.toContain("Секретная рукопись");
    expect(JSON.stringify(server.logs)).not.toContain("Секретный текст.");

    // Ключ освобождён после внешней ошибки: повтор с тем же ключом разрешён.
    messaging.sendDocument = send;
    const retry = await postExport(
      server,
      { scope: "book", targetId: seeded.bookId, format: "markdown" },
      { key },
    );
    expect(retry.status).toBe(200);
    expect(messaging.documents).toHaveLength(1);
    await expectNoTemporaryFiles();
  });

  it("внутренний сбой — 500 internal_error с причиной в логе, без маскировки под 502", async () => {
    const seeded = await seedBook(alice, "Секретная рукопись", [
      { title: "Тайная глава", text: "Секретный текст." },
    ]);
    const broken = await startTestServer({
      app,
      now: () => NOW_MS,
      exporter: createExportService({
        books: app.repositories.books,
        chapters: app.repositories.chapters,
        storage: {
          async save() {
            throw new Error("диск недоступен");
          },
          async remove() {
            // Файла нет: удалять нечего.
          },
        },
        messaging,
        logger: createSilentLogger(),
        now: () => FIXED_NOW,
      }),
    });

    try {
      const response = await postExport(broken, {
        scope: "book",
        targetId: seeded.bookId,
        format: "markdown",
      });
      expect(response.status).toBe(500);
      const body = await jsonOf(response);
      expect(errorOf(body)).toEqual({
        code: "internal_error",
        message: "Внутренняя ошибка сервиса.",
      });
      expect(JSON.stringify(body)).not.toContain("Секретная рукопись");
      expect(messaging.documents).toHaveLength(0);
      await expectNoTemporaryFiles();

      // Причина попала в лог в describeError-стиле, но без названия и текста.
      const failure = broken.logs.find(
        (entry) => entry.message === "экспорт не выполнен",
      );
      expect(failure?.level).toBe("error");
      expect(failure?.fields["reason"]).toBe("Error: диск недоступен");
      expect(failure?.fields["scope"]).toBe("book");
      expect(failure?.fields["format"]).toBe("markdown");
      expect(JSON.stringify(broken.logs)).not.toContain("Секретная рукопись");
      expect(JSON.stringify(broken.logs)).not.toContain("Секретный текст.");
    } finally {
      await broken.close();
    }
  });

  it("без сервиса экспорта — 503 tma_unavailable без отправки", async () => {
    const unavailable = await startTestServer({ app, now: () => NOW_MS });
    try {
      const response = await postExport(unavailable, {
        scope: "book",
        targetId: randomUUID(),
        format: "markdown",
      });
      expect(response.status).toBe(503);
      expect(errorOf(await jsonOf(response))).toEqual({
        code: "tma_unavailable",
        message: "Мини-приложение недоступно.",
      });
      expect(messaging.documents).toHaveLength(0);
      expect(messaging.sent).toHaveLength(0);
    } finally {
      await unavailable.close();
    }
  });

  it("два автора экспортируют только своё, файл идёт в чат telegramId автора", async () => {
    const aliceBook = await seedBook(alice, "Книга Алисы", [
      { title: "Глава Алисы", text: "Текст Алисы." },
    ]);
    const bobBook = await seedBook(bob, "Книга Боба", [
      { title: "Глава Боба", text: "Текст Боба." },
    ]);

    const aliceResponse = await postExport(
      server,
      { scope: "chapter", targetId: aliceBook.chapterIds[0], format: "markdown" },
      { telegramId: ALICE },
    );
    expect(aliceResponse.status).toBe(200);
    expect(messaging.documents[0]?.chatId).toBe(ALICE);
    expect(decode(messaging.documents[0]?.document.data ?? new Uint8Array())).toBe(
      "# Глава Алисы\n\nТекст Алисы.\n",
    );

    const bobResponse = await postExport(
      server,
      { scope: "book", targetId: bobBook.bookId, format: "docx" },
      { telegramId: BOB },
    );
    expect(bobResponse.status).toBe(200);
    expect(messaging.documents[1]?.chatId).toBe(BOB);
    expect(messaging.documents[1]?.document.filename).toBe(`kniga-boba-${DATE}.docx`);

    // Боб не может экспортировать книгу или главу Алисы.
    const foreignBook = await postExport(
      server,
      { scope: "book", targetId: aliceBook.bookId, format: "markdown" },
      { telegramId: BOB },
    );
    expect(foreignBook.status).toBe(404);
    const foreignChapter = await postExport(
      server,
      { scope: "chapter", targetId: aliceBook.chapterIds[0], format: "markdown" },
      { telegramId: BOB },
    );
    expect(foreignChapter.status).toBe(404);
    expect(messaging.documents).toHaveLength(2);
  });

  it("не меняет активную книгу, главу, текст и updated_at рукописи", async () => {
    const activeBook = await seedBook(alice, "Активная книга", [
      { title: "Активная глава", text: "Активный текст." },
    ]);
    const otherBook = await seedBook(alice, "Другая книга", [
      { title: "Другая глава", text: "Исходный текст." },
    ]);
    const activeChapter = activeBook.chapterIds[0];
    const otherChapter = otherBook.chapterIds[0];
    if (activeChapter === undefined || otherChapter === undefined) {
      throw new Error("тестовые главы не созданы");
    }
    await app.books.switchActiveBook(alice.id, activeBook.bookId);
    await app.chapters.setActiveChapter(alice.id, activeChapter);
    await app.database.pool.query("update chapters set updated_at = $1 where id = $2", [
      OLD_UPDATED_AT.toISOString(),
      otherChapter,
    ]);

    const beforeChapter = await app.repositories.chapters.findById(
      alice.id,
      otherChapter,
    );
    const beforeSettings = await app.database.pool.query<{
      active_book_id: string | null;
    }>("select active_book_id from author_settings where author_id = $1", [alice.id]);
    const beforeBookSettings = await app.database.pool.query<{
      active_chapter_id: string | null;
    }>("select active_chapter_id from book_settings where book_id = $1", [
      activeBook.bookId,
    ]);
    expect(beforeChapter?.updatedAt.getTime()).toBe(OLD_UPDATED_AT.getTime());

    expect(
      (
        await postExport(server, {
          scope: "book",
          targetId: otherBook.bookId,
          format: "markdown",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postExport(server, {
          scope: "chapter",
          targetId: otherChapter,
          format: "docx",
        })
      ).status,
    ).toBe(200);

    const afterChapter = await app.repositories.chapters.findById(
      alice.id,
      otherChapter,
    );
    expect(afterChapter?.text).toBe(beforeChapter?.text);
    expect(afterChapter?.updatedAt.getTime()).toBe(OLD_UPDATED_AT.getTime());
    const afterSettings = await app.database.pool.query<{
      active_book_id: string | null;
    }>("select active_book_id from author_settings where author_id = $1", [alice.id]);
    const afterBookSettings = await app.database.pool.query<{
      active_chapter_id: string | null;
    }>("select active_chapter_id from book_settings where book_id = $1", [
      activeBook.bookId,
    ]);
    expect(afterSettings.rows[0]?.active_book_id).toBe(
      beforeSettings.rows[0]?.active_book_id,
    );
    expect(afterBookSettings.rows[0]?.active_chapter_id).toBe(
      beforeBookSettings.rows[0]?.active_chapter_id,
    );
    expect(messaging.documents).toHaveLength(2);
    await expectNoTemporaryFiles();
  });

  it("экспортирует без активной книги и главы и не создаёт выбор", async () => {
    const seeded = await seedBook(alice, "Книга без выбора", [
      { title: "Единственная глава", text: "Текст главы." },
    ]);
    const chapterId = seeded.chapterIds[0];
    if (chapterId === undefined) {
      throw new Error("тестовая глава не создана");
    }
    // У автора вообще нет активной книги и главы: экспорт задаётся явной целью.
    await app.database.pool.query(
      "update author_settings set active_book_id = null where author_id = $1",
      [alice.id],
    );
    await app.database.pool.query(
      "update book_settings set active_chapter_id = null where book_id = $1",
      [seeded.bookId],
    );
    expect(await app.books.getActiveBook(alice.id)).toBeNull();

    const bookResponse = await postExport(server, {
      scope: "book",
      targetId: seeded.bookId,
      format: "markdown",
    });
    expect(bookResponse.status).toBe(200);
    expect(await readContract(bookResponse)).toEqual({
      kind: "sent",
      filename: `kniga-bez-vybora-${DATE}.md`,
      format: "markdown",
    });

    const chapterResponse = await postExport(server, {
      scope: "chapter",
      targetId: chapterId,
      format: "docx",
    });
    expect(chapterResponse.status).toBe(200);
    expect(await readContract(chapterResponse)).toEqual({
      kind: "sent",
      filename: `edinstvennaya-glava-${DATE}.docx`,
      format: "docx",
    });

    // Экспорт не появился в активных настройках: выбор остался пустым.
    expect(messaging.documents).toHaveLength(2);
    expect(await app.books.getActiveBook(alice.id)).toBeNull();
    const settings = await app.database.pool.query<{
      active_chapter_id: string | null;
    }>("select active_chapter_id from book_settings where book_id = $1", [
      seeded.bookId,
    ]);
    expect(settings.rows[0]?.active_chapter_id ?? null).toBeNull();
    await expectNoTemporaryFiles();
  });

  it("неверный формат, scope и отсутствие ключа — 400 без файла", async () => {
    const seeded = await seedBook(alice, "Книга", [
      { title: "Глава", text: "Текст." },
    ]);

    const invalidFormat = await postExport(
      server,
      { scope: "book", targetId: seeded.bookId, format: "pdf" },
      { key: randomUUID() },
    );
    expect(invalidFormat.status).toBe(400);
    expect(errorOf(await jsonOf(invalidFormat))["code"]).toBe("validation_error");

    const invalidScope = await postExport(
      server,
      { scope: "all", targetId: seeded.bookId, format: "markdown" },
      { key: randomUUID() },
    );
    expect(invalidScope.status).toBe(400);
    expect(errorOf(await jsonOf(invalidScope))["code"]).toBe("validation_error");

    const withoutKey = await postExport(
      server,
      { scope: "book", targetId: seeded.bookId, format: "markdown" },
      { omitKey: true },
    );
    expect(withoutKey.status).toBe(400);
    expect(errorOf(await jsonOf(withoutKey))["code"]).toBe("validation_error");

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expectNoTemporaryFiles();
  });

  it("access-лог пишет шаблон маршрута, но не название и не текст", async () => {
    const seeded = await seedBook(alice, "Секретное название", [
      { title: "Тайная глава", text: "Тайный текст." },
    ]);

    expect(
      (
        await postExport(server, {
          scope: "book",
          targetId: seeded.bookId,
          format: "markdown",
        })
      ).status,
    ).toBe(200);

    const exportLogs = server.logs.filter(
      (entry) => entry.fields["route"] === "/api/export",
    );
    expect(exportLogs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(server.logs);
    expect(serialized).not.toContain("Секретное название");
    expect(serialized).not.toContain("Тайная глава");
    expect(serialized).not.toContain("Тайный текст.");
    expect(serialized).not.toContain(seeded.bookId);
  });
});
