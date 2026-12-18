/**
 * HTTP-механизм идемпотентности (T-002): настоящий сервер на loopback,
 * `pg-mem`, фейковая `initData` и подменённая таблица маршрутов. Сеть наружу,
 * токены и `.env` не нужны.
 *
 * Проверяются обязательность `Idempotency-Key`, повтор, параллельный дубль,
 * конфликт маршрутов, освобождение после ошибки провайдера, перехват зависшего
 * резервирования, TTL, изоляция авторов и отсутствие ключа/текста в логах.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EDIT_PARAGRAPH_INDEX_MESSAGE,
  EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
  EDIT_SCOPE_VIOLATION_MESSAGE,
} from "../src/api/contracts.js";
import { splitParagraphs } from "../src/domain/edit-plan.js";
import { TranscriptionError } from "../src/domain/errors.js";
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
} from "../src/domain/idempotency.js";
import {
  IDEMPOTENT_ROUTES,
  requiresIdempotencyKey,
  type IdempotentRoute,
} from "../src/http/api/idempotency.js";
import type { ApiHandler, ApiRoute } from "../src/http/api/router.js";
import { createDictationTextService } from "../src/services/dictation-texts.js";
import { createFakeLlm } from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import { TEST_PUBLIC_URL, TEST_TELEGRAM_ID, buildSignedInitData } from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import { createSilentLogger } from "./helpers/messaging.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

interface IdempotencyTestContext {
  app: TestApp;
  server: TestServer | undefined;
  current: Date;
}

/**
 * Детерминированные UUID для теста области правки: у всех есть сегмент `-1`
 * (`-1…` в последней группе), поэтому широкая проверка на подстроку `"-1"`
 * падала бы всегда, а проверка именно отрицательного `paragraphIndex` — нет.
 */
const deterministicUuid = vi.hoisted(() => ({
  enabled: false,
  next: 0,
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: (): ReturnType<typeof actual.randomUUID> => {
      if (!deterministicUuid.enabled) {
        return actual.randomUUID();
      }
      deterministicUuid.next += 1;
      const suffix = deterministicUuid.next.toString(16).padStart(11, "0");
      return `00000000-0000-4000-8000-1${suffix}` as ReturnType<
        typeof actual.randomUUID
      >;
    },
  };
});

/** Отрицательный индекс абзаца как значение JSON, а не случайная подстрока. */
const NEGATIVE_PARAGRAPH_INDEX = /"paragraphIndex"\s*:\s*-\d+\b/;

function expectNoNegativeParagraphIndex(serialized: string): void {
  expect(serialized).not.toMatch(NEGATIVE_PARAGRAPH_INDEX);
}

function routesOf(handler: ApiHandler): ApiRoute[] {
  return IDEMPOTENT_ROUTES.map((route: IdempotentRoute) => ({
    method: route.method,
    pattern: route.pattern,
    handler,
  }));
}

/** Заменяет параметр шаблона на валидный UUID, чтобы путь совпал с роутом. */
function concretePath(pattern: string): string {
  return pattern.replace(/:[A-Za-z]+/g, randomUUID());
}

function contextFor(app: TestApp, current: Date): IdempotencyTestContext {
  return { app, server: undefined, current };
}

async function startServer(
  context: IdempotencyTestContext,
  handler: ApiHandler,
): Promise<void> {
  context.server = await startTestServer({
    app: context.app,
    config: testConfig(),
    now: () => context.current.getTime(),
    routes: routesOf(handler),
  });
}

function authHeaders(userId: number, current: Date): Record<string, string> {
  return {
    "x-telegram-init-data": buildSignedInitData({
      authDate: Math.floor(current.getTime() / 1000),
      userId,
      firstName: "София",
      username: "sofia",
    }),
  };
}

interface PostOptions {
  key?: string;
  userId?: number;
}

function post(
  context: IdempotencyTestContext,
  path: string,
  options: PostOptions = {},
): Promise<Response> {
  if (context.server === undefined) {
    throw new Error("тестовый сервер не запущен");
  }
  const headers: Record<string, string> = {
    ...authHeaders(options.userId ?? TEST_TELEGRAM_ID, context.current),
    origin: TEST_PUBLIC_URL,
  };
  if (options.key !== undefined) {
    headers["idempotency-key"] = options.key;
  }
  return fetch(`${context.server.baseUrl}${path}`, { method: "POST", headers });
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function errorCodeOf(body: Record<string, unknown>): unknown {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)["code"]
    : undefined;
}

async function countRows(app: TestApp, table: string): Promise<number> {
  const result = await app.database.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table}`,
  );
  return result.rows[0]?.n ?? 0;
}

describe("HTTP: Idempotency-Key", () => {
  let app: TestApp;
  let current: Date;
  let context: IdempotencyTestContext;

  beforeEach(async () => {
    current = new Date("2026-12-12T10:00:00.000Z");
    deterministicUuid.enabled = false;
    deterministicUuid.next = 0;
    app = await createTestApp();
    context = contextFor(app, current);
  });

  afterEach(async () => {
    await context.server?.close();
    await app.close();
  });

  it("список обязательных маршрутов соответствует контракту", () => {
    expect(IDEMPOTENT_ROUTES.map((route) => `${route.method} ${route.pattern}`)).toEqual([
      "POST /api/books",
      "POST /api/books/:bookId/chapters",
      "POST /api/dictation/text",
      "POST /api/dictation/audio",
      "POST /api/dictation/texts/:textId/format",
      "POST /api/dictation/texts/:textId/draft",
      "POST /api/dictation/texts/:textId/confirm",
      "POST /api/edits/text",
      "POST /api/edits/audio",
      "POST /api/export",
    ]);
  });

  it("DELETE книг и глав не требует Idempotency-Key и не входит в IDEMPOTENT_ROUTES", async () => {
    expect(IDEMPOTENT_ROUTES.filter((route) => route.method === "DELETE")).toEqual([]);
    expect(requiresIdempotencyKey("DELETE", "/api/books/:bookId")).toBe(false);
    expect(requiresIdempotencyKey("DELETE", "/api/chapters/:chapterId")).toBe(false);

    // Настоящие маршруты без ключа доходят до обработчика: это 404, а не 400.
    context.server = await startTestServer({
      app,
      config: testConfig(),
      now: () => context.current.getTime(),
    });
    const headers = {
      ...authHeaders(TEST_TELEGRAM_ID, context.current),
      origin: TEST_PUBLIC_URL,
    };
    const bookDelete = await fetch(
      `${context.server.baseUrl}/api/books/${randomUUID()}`,
      { method: "DELETE", headers },
    );
    const chapterDelete = await fetch(
      `${context.server.baseUrl}/api/chapters/${randomUUID()}`,
      { method: "DELETE", headers },
    );

    expect(bookDelete.status).toBe(404);
    expect(chapterDelete.status).toBe(404);
    expect(errorCodeOf(await jsonOf(bookDelete))).toBe("not_found");
    expect(errorCodeOf(await jsonOf(chapterDelete))).toBe("not_found");
    expect(await countRows(app, "api_requests")).toBe(0);
  });

  it("PATCH /api/books/:bookId не требует Idempotency-Key и не входит в IDEMPOTENT_ROUTES", async () => {
    expect(requiresIdempotencyKey("PATCH", "/api/books/:bookId")).toBe(false);
    expect(
      IDEMPOTENT_ROUTES.some((route) => route.method === "PATCH"),
    ).toBe(false);

    const author = await app.authors.ensureAuthor({
      telegramId: TEST_TELEGRAM_ID,
      username: "sofia",
      firstName: "София",
    });
    const book = await app.books.createBook(author.id, "КНИГА-ДО");
    context.server = await startTestServer({
      app,
      config: testConfig(),
      now: () => context.current.getTime(),
    });
    const path = `${context.server.baseUrl}/api/books/${book.id}`;
    const headers = {
      ...authHeaders(TEST_TELEGRAM_ID, context.current),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
    };
    const rename = (title: string): Promise<Response> =>
      fetch(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title }),
      });

    const first = await rename("КНИГА-ПОСЛЕ");
    expect(first.status).toBe(200);
    const firstBody = await jsonOf(first);
    const repeated = await rename("КНИГА-ПОСЛЕ");
    expect(repeated.status).toBe(200);
    expect(await jsonOf(repeated)).toEqual(firstBody);
    expect((await app.books.getActiveBook(author.id))?.title).toBe("КНИГА-ПОСЛЕ");
    expect(await countRows(app, "api_requests")).toBe(0);
  });

  it("PATCH и GET текстов не требуют Idempotency-Key и не входят в IDEMPOTENT_ROUTES", async () => {
    expect(requiresIdempotencyKey("PATCH", "/api/dictation/texts/:textId")).toBe(
      false,
    );
    expect(requiresIdempotencyKey("GET", "/api/dictation/texts")).toBe(false);
    expect(
      IDEMPOTENT_ROUTES.some((route) => route.method === "PATCH"),
    ).toBe(false);

    const texts = createDictationTextService({
      texts: app.repositories.dictationTexts,
      chapters: app.chapters,
      logger: createSilentLogger(),
      now: () => context.current,
    });
    const author = await app.authors.ensureAuthor({
      telegramId: TEST_TELEGRAM_ID,
      username: "sofia",
      firstName: "София",
    });
    const created = await texts.createFromAsr(
      author.id,
      "Текст для проверки отсутствия ключа.",
    );
    context.server = await startTestServer({
      app,
      config: testConfig(),
      now: () => context.current.getTime(),
      dictationTexts: texts,
    });
    const jsonHeaders = {
      ...authHeaders(TEST_TELEGRAM_ID, context.current),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
    };
    const path = `${context.server.baseUrl}/api/dictation/texts/${created.id}`;

    const first = await fetch(path, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Название без ключа" }),
    });
    expect(first.status).toBe(200);
    const firstBody = await jsonOf(first);
    const repeated = await fetch(path, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Название без ключа" }),
    });
    expect(repeated.status).toBe(200);
    expect(await jsonOf(repeated)).toEqual(firstBody);

    const search = await fetch(
      `${context.server.baseUrl}/api/dictation/texts?q=${encodeURIComponent("название")}`,
      {
        headers: {
          ...authHeaders(TEST_TELEGRAM_ID, context.current),
          origin: TEST_PUBLIC_URL,
        },
      },
    );
    expect(search.status).toBe(200);
    const list = await jsonOf(search);
    const items = list["items"] as { id: string; title: string | null }[];
    expect(items).toEqual([
      expect.objectContaining({ id: created.id, title: "Название без ключа" }),
    ]);
    expect(await countRows(app, "api_requests")).toBe(0);
  });

  it("обязателен для всех создающих маршрутов: без ключа 400 и никаких изменений", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 201, body: { created: true } };
    });

    for (const route of IDEMPOTENT_ROUTES) {
      const response = await post(context, concretePath(route.pattern));
      expect(response.status, `${route.method} ${route.pattern}`).toBe(400);
      expect(errorCodeOf(await jsonOf(response))).toBe("validation_error");
    }

    // Ни обработчики, ни резервирования, ни автор не появились.
    expect(calls).toBe(0);
    expect(await countRows(app, "api_requests")).toBe(0);
    expect(await countRows(app, "authors")).toBe(0);
  });

  it("невалидный UUID даёт 400 validation_error без side-effect", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 201, body: { created: true } };
    });

    for (const key of ["not-a-uuid", "123", randomUUID().replace(/-/g, ""), ""]) {
      const response = await post(context, "/api/books", { key });
      expect(response.status, key).toBe(400);
      expect(errorCodeOf(await jsonOf(response))).toBe("validation_error");
    }

    expect(calls).toBe(0);
    expect(await countRows(app, "api_requests")).toBe(0);
    expect(await countRows(app, "authors")).toBe(0);
  });

  it("завершённый дубль получает сохранённый ответ и не выполняет операцию второй раз", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 201, body: { id: "book-1", title: "Книга" } };
    });

    const key = randomUUID();
    const first = await post(context, "/api/books", { key });
    const second = await post(context, "/api/books", { key });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const body = await jsonOf(second);
    expect(body).toEqual({ id: "book-1", title: "Книга" });
    expect(calls).toBe(1);

    const stored = await app.database.pool.query<{ status: number; response: unknown }>(
      "select status, response from api_requests",
    );
    expect(stored.rows).toHaveLength(1);
    expect(Number(stored.rows[0]?.status)).toBe(201);
    expect(stored.rows[0]?.response).toEqual({ id: "book-1", title: "Книга" });
  });

  it("параллельный дубль получает 409 busy и не выполняет операцию второй раз", async () => {
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let calls = 0;

    await startServer(context, async () => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        await gate;
      }
      return { status: 201, body: { call: calls } };
    });

    const key = randomUUID();
    const firstPromise = post(context, "/api/books", { key });
    await started;

    let firstResponse: Response | undefined;
    try {
      const second = await post(context, "/api/books", { key });
      expect(second.status).toBe(409);
      expect(errorCodeOf(await jsonOf(second))).toBe("busy");
    } finally {
      releaseFirst();
      firstResponse = await firstPromise.catch(() => undefined);
    }

    expect(firstResponse?.status).toBe(201);
    expect(calls).toBe(1);
  });

  it("повтор ключа с другим маршрутом даёт 409 и не выполняет операцию", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 201, body: { ok: true } };
    });

    const key = randomUUID();
    expect((await post(context, "/api/books", { key })).status).toBe(201);

    const foreignRoute = await post(context, "/api/dictation/text", { key });
    expect(foreignRoute.status).toBe(409);
    expect(errorCodeOf(await jsonOf(foreignRoute))).toBe("idempotency_conflict");
    expect(calls).toBe(1);
  });

  it("ошибка провайдера освобождает ключ, и повтор с тем же ключом проходит", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      if (calls === 1) {
        throw new TranscriptionError("providers-unavailable");
      }
      return { status: 200, body: { ok: true } };
    });

    const key = randomUUID();
    const failed = await post(context, "/api/books", { key });
    expect(failed.status).toBe(502);
    expect(errorCodeOf(await jsonOf(failed))).toBe("asr_failed");
    expect(await countRows(app, "api_requests")).toBe(0);

    const retried = await post(context, "/api/books", { key });
    expect(retried.status).toBe(200);
    expect(await jsonOf(retried)).toEqual({ ok: true });
    expect(calls).toBe(2);

    const stored = await app.database.pool.query<{ status: number }>(
      "select status from api_requests",
    );
    expect(Number(stored.rows[0]?.status)).toBe(200);
  });

  it("ошибочный ответ обработчика не кэшируется и ключ освобождается", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return {
        status: 400,
        body: { error: { code: "validation_error", message: "Некорректный запрос." } },
      };
    });

    const key = randomUUID();
    expect((await post(context, "/api/books", { key })).status).toBe(400);
    expect(await countRows(app, "api_requests")).toBe(0);

    expect((await post(context, "/api/books", { key })).status).toBe(400);
    expect(calls).toBe(2);
  });

  it("зависшее резервирование старше 120 с перехватывается повторным запросом", async () => {
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let calls = 0;

    await startServer(context, async () => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        await gate;
      }
      return { status: 201, body: { call: calls } };
    });

    const key = randomUUID();
    const firstPromise = post(context, "/api/books", { key });
    await started;

    try {
      current = new Date(current.getTime() + IDEMPOTENCY_STALE_MS + 1);
      context.current = current;
      const takeover = await post(context, "/api/books", { key });
      expect(takeover.status).toBe(201);
      expect(await jsonOf(takeover)).toEqual({ call: 2 });
      expect(calls).toBe(2);
    } finally {
      // Старый процесс завершился позже и не перезаписывает сохранённый ответ.
      releaseFirst();
      await firstPromise.catch(() => undefined);
    }

    const stored = await app.database.pool.query<{ status: number; response: unknown }>(
      "select status, response from api_requests",
    );
    expect(Number(stored.rows[0]?.status)).toBe(201);
    expect(stored.rows[0]?.response).toEqual({ call: 2 });
  });

  it("после TTL 24 часа ключ можно использовать снова", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 200, body: { call: calls } };
    });

    const key = randomUUID();
    expect(await jsonOf(await post(context, "/api/books", { key }))).toEqual({ call: 1 });

    current = new Date(current.getTime() + IDEMPOTENCY_TTL_MS + 1);
    context.current = current;
    const reused = await post(context, "/api/books", { key });
    expect(reused.status).toBe(200);
    expect(await jsonOf(reused)).toEqual({ call: 2 });
    expect(calls).toBe(2);
  });

  it("ключ одного автора не блокирует ключ другого", async () => {
    let calls = 0;
    await startServer(context, async () => {
      calls += 1;
      return { status: 201, body: { owner: "own" } };
    });

    const key = randomUUID();
    const first = await post(context, "/api/books", { key, userId: 920_001 });
    const second = await post(context, "/api/books", { key, userId: 920_002 });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(calls).toBe(2);

    const rows = await app.database.pool.query<{ author_id: string }>(
      "select author_id from api_requests",
    );
    expect(rows.rows).toHaveLength(2);
    expect(new Set(rows.rows.map((row) => row.author_id)).size).toBe(2);
  });

  it("проверка отрицательного индекса ловит paragraphIndex -1 и не реагирует на -1 в UUID и датах", () => {
    const safe = JSON.stringify({
      logs: [{ route: "/api/edits/text", durationMs: 12.1 }],
      response: {
        editId: "00000000-0000-4000-8000-100000000000",
        createdAt: "2026-12-12T10:00:00.000Z",
      },
    });
    expect(safe).toMatch(/-1/);
    expect(() => expectNoNegativeParagraphIndex(safe)).not.toThrow();

    const inLogs = JSON.stringify({ logs: [{ paragraphIndex: -1 }], response: {} });
    expect(() => expectNoNegativeParagraphIndex(inLogs)).toThrow();

    const inResponse = JSON.stringify({
      logs: [],
      response: { editId: "00000000-0000-4000-8000-100000000000", paragraphIndex: -1 },
    });
    expect(() => expectNoNegativeParagraphIndex(inResponse)).toThrow();
  });

  it("область правки: ошибки 400/422 освобождают ключ, повтор и replay сохраняют ответ", async () => {
    deterministicUuid.enabled = true;
    deterministicUuid.next = 0;
    const author = await app.authors.ensureAuthor({
      telegramId: TEST_TELEGRAM_ID,
      username: "sofia",
      firstName: "София",
    });
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, {
      title: "Глава первая",
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    const chapterText = "Первый абзац.\n\nВторой абзац.";
    for (const paragraph of splitParagraphs(chapterText)) {
      await app.chapters.appendToChapter(author.id, added.chapter.id, paragraph);
    }
    const instruction = "сократи абзац";
    let mode: "valid" | "violate" = "valid";
    let llmCalls = 0;
    const llm = createFakeLlm(
      async (raw) => raw,
      async (input) => {
        llmCalls += 1;
        if (mode === "violate") {
          return {
            summary: "Меняет первый абзац.",
            operations: [
              { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый." },
            ],
            previewText: "",
            baseHash: "",
          };
        }
        return {
          summary: "Сокращает абзац.",
          operations: [
            {
              type: "shorten_paragraph",
              paragraphIndex: input.paragraphIndex ?? 0,
              text: "Коротко.",
            },
          ],
          previewText: "",
          baseHash: "",
        };
      },
    );
    const edits = createTestEditService({
      app,
      logger: createSilentLogger(),
      llm,
      now: () => context.current,
    }).service;
    context.server = await startTestServer({
      app,
      edits,
      config: testConfig(),
      now: () => context.current.getTime(),
    });
    const server = context.server;
    const jsonHeaders = (key: string): Record<string, string> => ({
      ...authHeaders(TEST_TELEGRAM_ID, context.current),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
      "idempotency-key": key,
    });
    const proposeText = (
      key: string,
      body: unknown,
    ): Promise<Response> =>
      fetch(`${server.baseUrl}/api/edits/text`, {
        method: "POST",
        headers: jsonHeaders(key),
        body: JSON.stringify(body),
      });
    const rows = async (table: string): Promise<number> => countRows(app, table);
    const chapterTextNow = async (): Promise<string> => {
      const result = await app.database.pool.query<{ text: string }>(
        "select text from chapters where id = $1",
        [added.chapter.id],
      );
      return result.rows[0]?.text ?? "";
    };

    // Невалидный индекс: 400 validation_error, ключ свободен для следующей попытки.
    const key = randomUUID();
    const invalidIndex = await proposeText(key, {
      instruction,
      paragraphIndex: -1,
    });
    expect(invalidIndex.status).toBe(400);
    await expect(invalidIndex.json()).resolves.toEqual({
      error: { code: "validation_error", message: EDIT_PARAGRAPH_INDEX_MESSAGE },
    });
    expect(await rows("api_requests")).toBe(0);

    const valid = await proposeText(key, { instruction, paragraphIndex: 0 });
    expect(valid.status).toBe(201);
    const validBody = await jsonOf(valid);
    // Детерминированный editId содержит `-1`: старая проверка `forbidden`
    // по подстроке ловила бы его всегда, а не только невалидный индекс.
    expect(String(validBody["editId"])).toMatch(
      /^00000000-0000-4000-8000-1[0-9a-f]{11}$/,
    );
    expect(await rows("api_requests")).toBe(1);
    expect(await rows("edits")).toBe(1);

    // Повтор того же ключа возвращает сохранённый ответ и не зовёт LLM снова.
    const replay = await proposeText(key, { instruction, paragraphIndex: 0 });
    expect(replay.status).toBe(201);
    expect(await jsonOf(replay)).toEqual(validBody);
    expect(await rows("edits")).toBe(1);
    expect(llmCalls).toBe(1);

    // Несуществующий абзац: 400 invalid_paragraph без правки, ключ освобождён.
    const missingKey = randomUUID();
    const missing = await proposeText(missingKey, {
      instruction,
      paragraphIndex: 5,
    });
    expect(missing.status).toBe(400);
    await expect(missing.json()).resolves.toEqual({
      error: {
        code: "invalid_paragraph",
        message: EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
      },
    });
    expect(await rows("api_requests")).toBe(1);
    expect(await rows("edits")).toBe(1);
    expect(await chapterTextNow()).toBe(chapterText);

    const retriedMissing = await proposeText(missingKey, {
      instruction,
      paragraphIndex: 1,
    });
    expect(retriedMissing.status).toBe(201);
    expect(await rows("api_requests")).toBe(2);
    expect(await rows("edits")).toBe(2);

    // План вне выбранного абзаца: 422 scope_violation, правка не сохранена.
    mode = "violate";
    const scopeKey = randomUUID();
    const scope = await proposeText(scopeKey, {
      instruction,
      paragraphIndex: 1,
    });
    expect(scope.status).toBe(422);
    await expect(scope.json()).resolves.toEqual({
      error: { code: "scope_violation", message: EDIT_SCOPE_VIOLATION_MESSAGE },
    });
    expect(await rows("api_requests")).toBe(2);
    expect(await rows("edits")).toBe(2);
    expect(await chapterTextNow()).toBe(chapterText);

    // Ключ освобождён: повтор с тем же ключом строит валидную правку в абзаце.
    mode = "valid";
    const retriedScope = await proposeText(scopeKey, {
      instruction,
      paragraphIndex: 1,
    });
    expect(retriedScope.status).toBe(201);
    expect(await rows("api_requests")).toBe(3);
    expect(await rows("edits")).toBe(3);
    expect(llmCalls).toBe(4);

    // Невалидный заголовок голосовой правки: 400 до тела и без резервирования.
    const audioKey = randomUUID();
    const badHeader = await fetch(`${server.baseUrl}/api/edits/audio`, {
      method: "POST",
      headers: {
        ...authHeaders(TEST_TELEGRAM_ID, context.current),
        origin: TEST_PUBLIC_URL,
        "content-type": "audio/webm",
        "x-audio-duration-sec": "10",
        "x-edit-paragraph-index": "abc",
        "idempotency-key": audioKey,
      },
      body: new Uint8Array(8).fill(1),
    });
    expect(badHeader.status).toBe(400);
    await expect(badHeader.json()).resolves.toEqual({
      error: { code: "validation_error", message: EDIT_PARAGRAPH_INDEX_MESSAGE },
    });
    expect(await rows("api_requests")).toBe(3);
    expect(await rows("edits")).toBe(3);

    const stored = await app.database.pool.query<{ response: unknown }>(
      "select response from api_requests where request_id = $1",
      [key],
    );
    expect(stored.rows[0]?.response).toEqual(validBody);
    const serialized = JSON.stringify([...server.logs, stored.rows[0]?.response]);
    expect(serialized).toContain(String(validBody["editId"]));
    expect(serialized).toContain("-1");
    for (const forbidden of [
      instruction,
      chapterText,
      author.id,
      author.telegramId,
      "ownerId",
      key,
    ]) {
      expect(serialized, String(forbidden)).not.toContain(String(forbidden));
    }
    expectNoNegativeParagraphIndex(serialized);
  });

  it("в сохранённом ответе нет initData, токенов и аудио, логи без ключа и текста", async () => {
    const key = randomUUID();
    const manuscript = "СЕКРЕТНЫЙ-ТЕКСТ-РУКОПИСИ";
    await startServer(context, async () => ({
      status: 200,
      body: {
        text: manuscript,
        initData: "auth_date=1&hash=forged",
        token: "secret-token-value",
        audio: Buffer.from("AUDIO-BYTES"),
      },
    }));

    const first = await post(context, "/api/books", { key });
    expect(first.status).toBe(200);

    const stored = await app.database.pool.query<{ response: unknown }>(
      "select response from api_requests",
    );
    expect(stored.rows[0]?.response).toEqual({ text: manuscript });

    const replay = await post(context, "/api/books", { key });
    expect(await jsonOf(replay)).toEqual({ text: manuscript });

    const logs = JSON.stringify(context.server?.logs ?? []);
    for (const forbidden of [key, manuscript, "secret-token-value", "AUDIO-BYTES", "initData"]) {
      expect(logs, forbidden).not.toContain(forbidden);
    }
  });
});
