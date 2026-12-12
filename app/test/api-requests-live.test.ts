import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import { closePool, createPool } from "../src/db/pool.js";
import { runMigrations } from "../src/db/migrator.js";
import { createRepositories, type Repositories } from "../src/db/repositories/index.js";
import { apiRequestExpiresAt } from "../src/domain/idempotency.js";
import { createIdempotencyService } from "../src/services/idempotency.js";
import type { Author } from "../src/domain/types.js";

const LIVE_DATABASE_URL = process.env["TEST_DATABASE_URL"];

/**
 * Opt-in проверка настоящей гонки резервирования: без `TEST_DATABASE_URL`
 * блок пропускается, поэтому `npm test` не требует базы и сети. `pg-mem` не
 * воспроизводит одновременные вставки, а здесь два параллельных `reserve`
 * должны создать ровно одно резервирование.
 */
const describeLive = LIVE_DATABASE_URL === undefined ? describe.skip : describe;

interface LiveEnvironment {
  pool: Pool;
  repositories: Repositories;
  author: Author;
  close(): Promise<void>;
}

async function openLiveEnvironment(url: string): Promise<LiveEnvironment> {
  const ssl = loadConfig({ DATABASE_SSL: process.env["DATABASE_SSL"] }).databaseSsl;
  const pool = createPool({ url, ssl });
  await runMigrations(pool);
  const repositories = createRepositories(pool);
  const author = await repositories.authors.ensureByTelegramId({
    telegramId: Date.now(),
    username: "live_idempotency",
    firstName: "Тест",
  });
  return { pool, repositories, author, close: () => closePool(pool) };
}

describeLive("идемпотентность на живом Postgres (opt-in TEST_DATABASE_URL)", () => {
  it(
    "два параллельных reserve оставляют одно резервирование, повтор получает ответ",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const requestId = randomUUID();
        const route = `/api/books-live-${randomUUID()}`;
        const at = new Date();
        const input = {
          requestId,
          route,
          createdAt: at,
          expiresAt: apiRequestExpiresAt(at),
        };

        const results = await Promise.all([
          live.repositories.apiRequests.reserve(live.author.id, input),
          live.repositories.apiRequests.reserve(live.author.id, input),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);

        const service = createIdempotencyService({
          repository: live.repositories.apiRequests,
        });
        const second = await service.begin(live.author.id, requestId, route);
        expect(second.kind).toBe("busy");
        if (second.kind !== "busy") {
          throw new Error("параллельный дубль не получил busy");
        }

        const reserved = await live.repositories.apiRequests.find(live.author.id, requestId);
        if (reserved === null) {
          throw new Error("резервирование не найдено");
        }
        await service.complete({
          authorId: live.author.id,
          requestId,
          route,
          reservedAt: reserved.createdAt,
          status: 201,
          response: { id: "live-book" },
        });
        expect(await service.begin(live.author.id, requestId, route)).toEqual({
          kind: "replay",
          status: 201,
          response: { id: "live-book" },
        });

        await live.pool.query(
          "delete from api_requests where author_id = $1 and request_id = $2",
          [live.author.id, requestId],
        );
      } finally {
        await live.close();
      }
    },
    120_000,
  );
});
