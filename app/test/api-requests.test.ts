/**
 * Ключи идемпотентности: репозиторий и сервис на `pg-mem`.
 *
 * Проверяются повтор, `busy`, освобождение после ошибки, перехват зависшего
 * резервирования, TTL, очистка и изоляция по владельцу. Настоящие гонки и
 * блокировки `pg-mem` не воспроизводит — для них есть opt-in тест
 * `test/api-requests-live.test.ts` с `TEST_DATABASE_URL`.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  apiRequestExpiresAt,
} from "../src/domain/idempotency.js";
import { createIdempotencyService, type IdempotencyService } from "../src/services/idempotency.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";
import type { Author } from "../src/domain/types.js";

const ROUTE = "/api/books";
const OTHER_ROUTE = "/api/dictation/text";

describe("api_requests: репозиторий и ключи идемпотентности", () => {
  let app: TestApp;
  let author: Author;
  let other: Author;
  let current: Date;
  let service: IdempotencyService;

  const clock = (): Date => current;
  const advance = (ms: number): void => {
    current = new Date(current.getTime() + ms);
  };

  beforeEach(async () => {
    current = new Date("2026-12-12T10:00:00.000Z");
    app = await createTestApp();
    author = await createAuthor(app, 910_001);
    other = await createAuthor(app, 910_002, "other");
    service = createIdempotencyService({
      repository: app.repositories.apiRequests,
      now: clock,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("резервирует ключ один раз и читает готовый ответ только у владельца", async () => {
    const requestId = randomUUID();
    const at = clock();
    const input = {
      requestId,
      route: ROUTE,
      createdAt: at,
      expiresAt: apiRequestExpiresAt(at),
    };

    expect(await app.repositories.apiRequests.reserve(author.id, input)).toBe(true);
    expect(await app.repositories.apiRequests.reserve(author.id, input)).toBe(false);

    const record = await app.repositories.apiRequests.find(author.id, requestId);
    expect(record).toMatchObject({
      authorId: author.id,
      requestId,
      route: ROUTE,
      status: 0,
      response: null,
    });
    // Чужой автор тот же requestId не видит и зарезервировать может независимо.
    expect(await app.repositories.apiRequests.find(other.id, requestId)).toBeNull();
    expect(await app.repositories.apiRequests.reserve(other.id, input)).toBe(true);
  });

  it("завершённый повтор возвращает сохранённый ответ и не меняет данные", async () => {
    const requestId = randomUUID();

    expect(await service.begin(author.id, requestId, ROUTE)).toEqual({
      kind: "execute",
      reservedAt: current,
    });
    expect(
      await service.complete({
        authorId: author.id,
        requestId,
        route: ROUTE,
        reservedAt: current,
        status: 201,
        response: { id: "book-1", title: "Книга" },
      }),
    ).toBe(true);

    const replay = await service.begin(author.id, requestId, ROUTE);
    expect(replay).toEqual({
      kind: "replay",
      status: 201,
      response: { id: "book-1", title: "Книга" },
    });

    // Повтор не меняет ни статус, ни время истечения.
    const record = await app.repositories.apiRequests.find(author.id, requestId);
    expect(record?.status).toBe(201);
    expect(record?.expiresAt).toEqual(apiRequestExpiresAt(current));
  });

  it("свежий параллельный дубль получает busy, а старше 120 с — перехватывается", async () => {
    const requestId = randomUUID();
    expect((await service.begin(author.id, requestId, ROUTE)).kind).toBe("execute");

    // Ровно 120 с — ещё не «зависло»: защищаем живую операцию.
    advance(IDEMPOTENCY_STALE_MS);
    expect(await service.begin(author.id, requestId, ROUTE)).toEqual({ kind: "busy" });

    // Старше 120 с процесс считается упавшим: повтор получает право выполнить.
    advance(1);
    const takeover = await service.begin(author.id, requestId, ROUTE);
    expect(takeover.kind).toBe("execute");
    if (takeover.kind !== "execute") {
      throw new Error("резервирование не перехвачено");
    }
    expect(takeover.reservedAt).toEqual(current);

    // Старое резервирование больше не может завершить или освободить ключ.
    expect(
      await service.complete({
        authorId: author.id,
        requestId,
        route: ROUTE,
        reservedAt: new Date(current.getTime() - IDEMPOTENCY_STALE_MS - 1),
        status: 200,
        response: { stale: true },
      }),
    ).toBe(false);

    expect(
      await service.complete({
        authorId: author.id,
        requestId,
        route: ROUTE,
        reservedAt: takeover.reservedAt,
        status: 201,
        response: { id: "book-2" },
      }),
    ).toBe(true);
    expect(await service.begin(author.id, requestId, ROUTE)).toEqual({
      kind: "replay",
      status: 201,
      response: { id: "book-2" },
    });
  });

  it("ошибка освобождает ключ, чтобы отправку можно было повторить", async () => {
    const requestId = randomUUID();
    const begun = await service.begin(author.id, requestId, ROUTE);
    expect(begun.kind).toBe("execute");
    if (begun.kind !== "execute") {
      throw new Error("резервирование не создано");
    }

    expect(
      await service.release({
        authorId: author.id,
        requestId,
        reservedAt: begun.reservedAt,
      }),
    ).toBe(true);
    expect(await app.repositories.apiRequests.find(author.id, requestId)).toBeNull();
    expect(await service.begin(author.id, requestId, ROUTE)).toEqual({
      kind: "execute",
      reservedAt: current,
    });
  });

  it("повтор ключа с другим маршрутом — конфликт без выполнения", async () => {
    const requestId = randomUUID();
    const begun = await service.begin(author.id, requestId, ROUTE);
    if (begun.kind !== "execute") {
      throw new Error("резервирование не создано");
    }
    await service.complete({
      authorId: author.id,
      requestId,
      route: ROUTE,
      reservedAt: begun.reservedAt,
      status: 201,
      response: { id: "book-1" },
    });

    expect(await service.begin(author.id, requestId, OTHER_ROUTE)).toEqual({
      kind: "conflict",
    });
    expect(await service.begin(author.id, requestId, ROUTE)).toEqual({
      kind: "replay",
      status: 201,
      response: { id: "book-1" },
    });
  });

  it("TTL 24 часа: истёкший ключ можно использовать снова, в том числе на другом маршруте", async () => {
    const requestId = randomUUID();
    const begun = await service.begin(author.id, requestId, ROUTE);
    if (begun.kind !== "execute") {
      throw new Error("резервирование не создано");
    }
    await service.complete({
      authorId: author.id,
      requestId,
      route: ROUTE,
      reservedAt: begun.reservedAt,
      status: 201,
      response: { id: "book-1" },
    });

    advance(IDEMPOTENCY_TTL_MS + 1);

    const reused = await service.begin(author.id, requestId, OTHER_ROUTE);
    expect(reused.kind).toBe("execute");
    if (reused.kind !== "execute") {
      throw new Error("истёкший ключ не освобождён");
    }
    expect(
      await service.complete({
        authorId: author.id,
        requestId,
        route: OTHER_ROUTE,
        reservedAt: reused.reservedAt,
        status: 200,
        response: { ok: true },
      }),
    ).toBe(true);
  });

  it("в сохраняемый ответ не попадают initData, токены и аудио", async () => {
    const requestId = randomUUID();
    const begun = await service.begin(author.id, requestId, ROUTE);
    if (begun.kind !== "execute") {
      throw new Error("резервирование не создано");
    }

    await service.complete({
      authorId: author.id,
      requestId,
      route: ROUTE,
      reservedAt: begun.reservedAt,
      status: 200,
      response: {
        text: "Текст главы",
        initData: "auth_date=1&hash=forged",
        init_data: "auth_date=1",
        token: "test-token",
        audio: Buffer.from("AUDIO-BYTES"),
        nested: { accessToken: "x", ok: 1 },
      },
    });

    const record = await app.repositories.apiRequests.find(author.id, requestId);
    expect(record?.response).toEqual({ text: "Текст главы", nested: { ok: 1 } });
    expect(JSON.stringify(record?.response)).not.toContain("AUDIO-BYTES");
  });

  it("очистка удаляет только истёкшие записи и безопасна при повторе", async () => {
    const expiredId = randomUUID();
    const freshId = randomUUID();
    const at = clock();

    await app.repositories.apiRequests.reserve(author.id, {
      requestId: expiredId,
      route: ROUTE,
      createdAt: new Date(at.getTime() - IDEMPOTENCY_TTL_MS - 1_000),
      expiresAt: new Date(at.getTime() - 1_000),
    });
    await app.repositories.apiRequests.reserve(author.id, {
      requestId: freshId,
      route: ROUTE,
      createdAt: at,
      expiresAt: apiRequestExpiresAt(at),
    });

    const expired = await app.repositories.apiRequestRetention.listExpired(at);
    expect(expired.map((record) => record.requestId)).toEqual([expiredId]);

    expect(
      await app.repositories.apiRequests.deleteExpired(author.id, expiredId, at),
    ).toBe(true);
    // Повторный запуск очистки не находит и не падает.
    expect(
      await app.repositories.apiRequests.deleteExpired(author.id, expiredId, at),
    ).toBe(false);
    // Чужая запись с тем же request_id не удаляется.
    const otherId = randomUUID();
    await app.repositories.apiRequests.reserve(other.id, {
      requestId: otherId,
      route: ROUTE,
      createdAt: new Date(at.getTime() - IDEMPOTENCY_TTL_MS - 1_000),
      expiresAt: new Date(at.getTime() - 1_000),
    });
    expect(
      await app.repositories.apiRequests.deleteExpired(author.id, otherId, at),
    ).toBe(false);

    expect(await app.repositories.apiRequests.find(author.id, freshId)).not.toBeNull();
  });

  it("в контракте нет чтения по одному requestId без владельца", () => {
    const repository = app.repositories.apiRequests as unknown as Record<string, unknown>;
    for (const forbidden of ["findByRequestId", "getByRequestId", "findById"]) {
      expect(repository[forbidden]).toBeUndefined();
    }
  });
});
