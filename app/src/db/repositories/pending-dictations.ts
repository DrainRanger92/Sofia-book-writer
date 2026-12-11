/**
 * Отложенные расшифровки в Postgres (`pending_dictations`).
 *
 * Владелец всегда передаётся первым аргументом: чужая запись не читается и не
 * помечается применённой. `created_at`/`expires_at` считает сервис по
 * `PENDING_TTL_MINUTES`, а не `now()` базы, поэтому TTL проверяется фейковыми
 * часами в тестах. `consume` — атомарный `update ... where consumed_at is null
 * and expires_at > $3`: два нажатия кнопки не применят текст дважды.
 * `release` снимает только что поставленную отметку, если запись в главу не
 * удалась; `appendText` дописывает вторую диктовку к ожидающей; `deleteExpired`
 * закрывает просроченный текст после единственного уведомления.
 */
import { randomUUID } from "node:crypto";
import type { PendingDictation } from "../../domain/dictation.js";
import type { PendingDictationRepository } from "../../ports/repositories.js";
import { toDate, type Queryable } from "../query.js";

type PendingRow = {
  id: string;
  author_id: string;
  text: string;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

const PENDING_COLUMNS =
  "id, author_id, text, created_at, expires_at, consumed_at";

function toPending(row: PendingRow): PendingDictation {
  return {
    id: row.id,
    authorId: row.author_id,
    text: row.text,
    createdAt: toDate(row.created_at),
    expiresAt: toDate(row.expires_at),
    consumedAt: row.consumed_at === null ? null : toDate(row.consumed_at),
  };
}

export function createPendingDictationRepository(
  db: Queryable,
): PendingDictationRepository {
  return {
    async create(ownerId, input) {
      const result = await db.query<PendingRow>(
        `insert into pending_dictations (id, author_id, text, created_at, expires_at)
         values ($1, $2, $3, $4, $5)
         returning ${PENDING_COLUMNS}`,
        [randomUUID(), ownerId, input.text, input.createdAt, input.expiresAt],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("отложенная расшифровка не сохранена: пустой результат insert");
      }
      return toPending(row);
    },

    async findLatestUnconsumed(ownerId) {
      const result = await db.query<PendingRow>(
        `select ${PENDING_COLUMNS}
         from pending_dictations
         where author_id = $1 and consumed_at is null
         order by created_at desc, id desc
         limit 1`,
        [ownerId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toPending(row);
    },

    async consume(ownerId, pendingId, consumedAt) {
      const result = await db.query<{ id: string }>(
        `update pending_dictations
         set consumed_at = $3
         where id = $1 and author_id = $2
           and consumed_at is null and expires_at > $3
         returning id`,
        [pendingId, ownerId, consumedAt],
      );
      return result.rows.length > 0;
    },

    async appendText(ownerId, pendingId, text, expiresAt) {
      const result = await db.query<PendingRow>(
        `update pending_dictations
         set text = $3, expires_at = $4
         where id = $1 and author_id = $2 and consumed_at is null
         returning ${PENDING_COLUMNS}`,
        [pendingId, ownerId, text, expiresAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toPending(row);
    },

    async release(ownerId, pendingId, consumedAt) {
      const result = await db.query<{ id: string }>(
        `update pending_dictations
         set consumed_at = null
         where id = $1 and author_id = $2 and consumed_at = $3
         returning id`,
        [pendingId, ownerId, consumedAt],
      );
      return result.rows.length > 0;
    },

    async deleteExpired(ownerId, now) {
      const result = await db.query<{ id: string }>(
        `delete from pending_dictations
         where author_id = $1 and consumed_at is null and expires_at <= $2
         returning id`,
        [ownerId, now],
      );
      return result.rows.length;
    },
  };
}
