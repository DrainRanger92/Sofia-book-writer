/**
 * Часовая очистка аудио по TTL (T-018): временный каталог, фейковые часы и
 * pg-mem. Сеть, токены и живой Postgres не нужны.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileAudioStorage } from "../src/adapters/audio/store.js";
import { audioExpiresAt, type AudioFile } from "../src/domain/audio.js";
import type { AudioStoragePort } from "../src/ports/audio.js";
import type { ApiRequestRepository } from "../src/ports/repositories.js";
import {
  createRetentionService,
  RETENTION_INTERVAL_MS,
  startRetentionScheduler,
  type RetentionService,
} from "../src/services/retention.js";
import {
  createCapturingLogger,
  type CapturingLogger,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const AUDIO_TTL_HOURS = 24;

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

interface TrackingStorage {
  port: AudioStoragePort;
  removed: string[];
}

/** Обёртка хранилища: считает удаления и может «сломаться» на одном пути. */
function createTrackingStorage(
  inner: AudioStoragePort,
  failPath?: string,
): TrackingStorage {
  const removed: string[] = [];
  return {
    removed,
    port: {
      save: (input) => inner.save(input),
      async remove(path) {
        removed.push(path);
        if (path === failPath) {
          throw new Error("удаление запрещено тестом");
        }
        await inner.remove(path);
      },
    },
  };
}

describe("очистка аудио по TTL (T-018)", () => {
  let app: TestApp;
  let directory: string;
  let current: Date;
  let logger: CapturingLogger;
  let storage: AudioStoragePort;

  /** Фейковые часы: истёкшими считаются записи с `expires_at <= current`. */
  const clock = (): Date => current;

  /** Сохраняет файл и регистрирует его с TTL 24 ч от `hoursAgo` назад. */
  async function addAudio(
    authorId: string,
    marker: string,
    hoursAgo: number,
  ): Promise<AudioFile> {
    const createdAt = new Date(current.getTime() - hoursAgo * 60 * 60 * 1000);
    const stored = await storage.save({
      data: new TextEncoder().encode(marker),
      extension: "ogg",
    });
    return app.repositories.audioFiles.create(authorId, {
      telegramFileId: "voice-1",
      path: stored.path,
      mimeType: "audio/ogg",
      durationSec: 60,
      sizeBytes: stored.sizeBytes,
      createdAt,
      expiresAt: audioExpiresAt(createdAt, AUDIO_TTL_HOURS),
    });
  }

  async function deletedAtOf(audioFileId: string): Promise<Date | null> {
    const result = await app.database.pool.query<{
      deleted_at: Date | string | null;
    }>("select deleted_at from audio_files where id = $1", [audioFileId]);
    const value = result.rows[0]?.deleted_at ?? null;
    if (value === null) {
      return null;
    }
    return value instanceof Date ? value : new Date(value);
  }

  async function addApiRequest(authorId: string, expiresAt: Date): Promise<string> {
    const requestId = randomUUID();
    await app.repositories.apiRequests.reserve(authorId, {
      requestId,
      route: "/api/books",
      createdAt: current,
      expiresAt,
    });
    return requestId;
  }

  function retentionService(
    targetStorage: AudioStoragePort = storage,
    apiRequests: ApiRequestRepository = app.repositories.apiRequests,
  ): RetentionService {
    return createRetentionService({
      retention: app.repositories.retention,
      storage: targetStorage,
      apiRequests,
      apiRequestRetention: app.repositories.apiRequestRetention,
      logger,
      now: clock,
    });
  }

  beforeEach(async () => {
    current = new Date("2026-12-11T12:00:00.000Z");
    app = await createTestApp();
    directory = await mkdtemp(join(tmpdir(), "sofia-retention-"));
    logger = createCapturingLogger();
    storage = createFileAudioStorage(directory);
  });

  afterEach(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("удаляет истёкшие файлы, помечает deleted_at и не трогает актуальные", async () => {
    const author = await createAuthor(app, 930_001);
    const expired = await addAudio(author.id, "EXPIRED-AUDIO", 25);
    const actual = await addAudio(author.id, "ACTUAL-AUDIO", 1);

    const result = await retentionService().cleanup();

    expect(result).toEqual({ deleted: 1, failed: 0 });
    expect(await fileExists(expired.path)).toBe(false);
    expect(await deletedAtOf(expired.id)).not.toBeNull();
    expect(await fileExists(actual.path)).toBe(true);
    expect(await deletedAtOf(actual.id)).toBeNull();

    // В логах только число удалённых файлов и статус, без содержимого аудио.
    const summary = logger.entries.filter(
      (entry) => entry.message === "очистка аудио завершена",
    );
    expect(summary.at(-1)?.fields).toEqual({ status: "ok", deleted: 1 });
    expect(JSON.stringify(logger.entries)).not.toContain("EXPIRED-AUDIO");
  });

  it("повторный запуск не падает и не удаляет файл второй раз", async () => {
    const author = await createAuthor(app, 930_002);
    const expired = await addAudio(author.id, "EXPIRED-AUDIO", 25);

    const service = retentionService();
    expect(await service.cleanup()).toEqual({ deleted: 1, failed: 0 });
    const markedAt = await deletedAtOf(expired.id);
    expect(markedAt).not.toBeNull();

    expect(await service.cleanup()).toEqual({ deleted: 0, failed: 0 });
    expect(await deletedAtOf(expired.id)).toEqual(markedAt);
    expect(await fileExists(expired.path)).toBe(false);
  });

  it("запись с уже проставленным deleted_at не обрабатывается повторно", async () => {
    const author = await createAuthor(app, 930_003);
    const expired = await addAudio(author.id, "DELETED-AUDIO", 25);
    const markedAt = new Date(current.getTime() - 60_000);
    await app.database.pool.query(
      "update audio_files set deleted_at = $2 where id = $1",
      [expired.id, markedAt],
    );
    const tracking = createTrackingStorage(storage);

    const result = await retentionService(tracking.port).cleanup();

    expect(result).toEqual({ deleted: 0, failed: 0 });
    expect(tracking.removed).toEqual([]);
    expect(await deletedAtOf(expired.id)).toEqual(markedAt);
    expect(await fileExists(expired.path)).toBe(true);
  });

  it("ошибка удаления одного файла логируется и не мешает остальным", async () => {
    const author = await createAuthor(app, 930_004);
    const broken = await addAudio(author.id, "BROKEN-AUDIO", 30);
    const healthy = await addAudio(author.id, "HEALTHY-AUDIO", 28);
    const tracking = createTrackingStorage(storage, broken.path);

    const result = await retentionService(tracking.port).cleanup();

    expect(result).toEqual({ deleted: 1, failed: 1 });
    expect(tracking.removed).toHaveLength(2);
    expect(await fileExists(broken.path)).toBe(true);
    expect(await deletedAtOf(broken.id)).toBeNull();
    expect(await fileExists(healthy.path)).toBe(false);
    expect(await deletedAtOf(healthy.id)).not.toBeNull();

    const failures = logger.entries.filter(
      (entry) => entry.fields.status === "delete-failed",
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]?.fields).toMatchObject({ status: "delete-failed" });
    expect(JSON.stringify(logger.entries)).not.toContain("BROKEN-AUDIO");

    // Неудалённая запись осталась неотмеченной и добирается следующим проходом.
    expect(await retentionService().cleanup()).toEqual({ deleted: 1, failed: 0 });
    expect(await fileExists(broken.path)).toBe(false);
    expect(await deletedAtOf(broken.id)).not.toBeNull();
  });

  it("удаляет истёкшие ключи идемпотентности, повторный запуск безопасен", async () => {
    const author = await createAuthor(app, 930_005);
    const expiredKey = await addApiRequest(
      author.id,
      new Date(current.getTime() - 60_000),
    );
    const actualKey = await addApiRequest(
      author.id,
      new Date(current.getTime() + 60 * 60 * 1000),
    );

    // Аудио нет: счётчики аудио остаются нулевыми, ключи чистятся отдельно.
    expect(await retentionService().cleanup()).toEqual({ deleted: 0, failed: 0 });
    expect(await app.repositories.apiRequests.find(author.id, expiredKey)).toBeNull();
    expect(await app.repositories.apiRequests.find(author.id, actualKey)).not.toBeNull();

    const summary = logger.entries.filter(
      (entry) => entry.message === "очистка ключей идемпотентности завершена",
    );
    expect(summary.at(-1)?.fields).toEqual({ status: "ok", deleted: 1 });
    expect(JSON.stringify(logger.entries)).not.toContain(expiredKey);

    // Повторный проход не находит истёкших записей и не падает.
    expect(await retentionService().cleanup()).toEqual({ deleted: 0, failed: 0 });
    expect(await app.repositories.apiRequests.find(author.id, actualKey)).not.toBeNull();
  });

  it("не удаляет dictation_texts и не затрагивает pending, фрагменты и метрики", async () => {
    const author = await createAuthor(app, 930_007);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, { title: "Глава" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    const longAgo = new Date(current.getTime() - 365 * 24 * 60 * 60 * 1000);

    await addAudio(author.id, "EXPIRED-AUDIO", 30);
    const expiredKey = await addApiRequest(
      author.id,
      new Date(current.getTime() - 60_000),
    );
    const text = await app.repositories.dictationTexts.create(author.id, {
      rawText: "бессрочный черновик",
      targetBookId: book.id,
      targetChapterId: added.chapter.id,
      createdAt: longAgo,
    });
    await app.repositories.dictationTexts.requestFormat(author.id, text.id, longAgo);
    const pendingId = randomUUID();
    await app.database.pool.query(
      `insert into pending_dictations (id, author_id, text, expires_at)
       values ($1, $2, $3, $4)`,
      [pendingId, author.id, "просроченный pending", new Date(current.getTime() - 60_000)],
    );
    const fragmentId = randomUUID();
    await app.database.pool.query(
      "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'voice', $3)",
      [fragmentId, added.chapter.id, "старый фрагмент"],
    );
    const runId = randomUUID();
    await app.database.pool.query(
      "insert into dictation_runs (id, author_id, total_ms, status) values ($1, $2, 10, 'ok')",
      [runId, author.id],
    );

    expect(await retentionService().cleanup()).toEqual({ deleted: 1, failed: 0 });

    // Очистка api_requests и TTL аудио сработали, но dictation_texts осталась.
    expect(await app.repositories.apiRequests.find(author.id, expiredKey)).toBeNull();
    const stored = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(stored).toMatchObject({
      id: text.id,
      rawText: "бессрочный черновик",
      state: "unconfirmed",
      formatStatus: "queued",
      formatRequestedAt: longAgo,
      deletedAt: null,
    });
    await expect(app.repositories.dictationTexts.listActive(author.id)).resolves.toEqual([
      stored,
    ]);

    // Прежние таблицы retention-очистка не трогает.
    for (const [table, id] of [
      ["pending_dictations", pendingId],
      ["fragments", fragmentId],
      ["dictation_runs", runId],
    ] as const) {
      const result = await app.database.pool.query<{ n: number }>(
        `select count(*)::int as n from ${table} where id = $1`,
        [id],
      );
      expect(result.rows[0]?.n, table).toBe(1);
    }
    expect(JSON.stringify(logger.entries)).not.toContain("бессрочный черновик");
  });

  it("ошибка удаления одного ключа не останавливает остальные и не логирует ключ", async () => {
    const author = await createAuthor(app, 930_006);
    const brokenKey = await addApiRequest(
      author.id,
      new Date(current.getTime() - 120_000),
    );
    const healthyKey = await addApiRequest(
      author.id,
      new Date(current.getTime() - 60_000),
    );

    const failing: ApiRequestRepository = {
      ...app.repositories.apiRequests,
      async deleteExpired(authorId, requestId, now) {
        if (requestId === brokenKey) {
          throw new Error("сбой удаления в тесте");
        }
        return app.repositories.apiRequests.deleteExpired(authorId, requestId, now);
      },
    };

    expect(await retentionService(storage, failing).cleanup()).toEqual({
      deleted: 0,
      failed: 0,
    });
    expect(await app.repositories.apiRequests.find(author.id, brokenKey)).not.toBeNull();
    expect(await app.repositories.apiRequests.find(author.id, healthyKey)).toBeNull();

    const failures = logger.entries.filter(
      (entry) => entry.fields.status === "delete-failed",
    );
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(logger.entries)).not.toContain(brokenKey);
    expect(JSON.stringify(logger.entries)).not.toContain(healthyKey);

    // Следующий проход с рабочим репозиторием добирает неудалённую запись.
    expect(await retentionService().cleanup()).toEqual({ deleted: 0, failed: 0 });
    expect(await app.repositories.apiRequests.find(author.id, brokenKey)).toBeNull();
  });
});

describe("планировщик очистки аудио", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("запускает очистку при старте и раз в час, stop снимает таймер", async () => {
    vi.useFakeTimers();
    const cleanup = vi.fn(async () => ({ deleted: 0, failed: 0 }));
    const logger = createCapturingLogger();

    const scheduler = startRetentionScheduler({
      retention: { cleanup },
      logger,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS - 1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);

    scheduler.stop();
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS * 3);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it("ошибка прохода логируется и не останавливает таймер", async () => {
    vi.useFakeTimers();
    const cleanup = vi.fn(async () => {
      throw new Error("база недоступна");
    });
    const logger = createCapturingLogger();

    const scheduler = startRetentionScheduler({
      retention: { cleanup },
      logger,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(
      logger.entries.some((entry) => entry.fields.status === "failed"),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(cleanup).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});
