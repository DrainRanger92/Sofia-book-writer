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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { TEST_PUBLIC_URL, TEST_TELEGRAM_ID, buildSignedInitData } from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

interface IdempotencyTestContext {
  app: TestApp;
  server: TestServer | undefined;
  current: Date;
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
