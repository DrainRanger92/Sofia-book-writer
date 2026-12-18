/**
 * Не подтверждённые голосовые тексты и черновики в Postgres (`dictation_texts`).
 *
 * Владелец всегда передаётся первым аргументом: чужая запись не читается и не
 * изменяется. Условные `update ... where` — основа конкурентности: `queued ->
 * running` захватывает задачу форматирования ровно один раз, `confirmed_at is
 * null` — ровно один захват подтверждения, а финальные записи воркера идут
 * только по активной строке, поэтому поздний ответ LLM не перезаписывает
 * удалённый или подтверждённый текст. TTL/`expires_at` у таблицы нет.
 */
import { randomUUID } from "node:crypto";
import type {
  DictationFormatStatus,
  DictationText,
  DictationTextState,
  DictationTextVariant,
} from "../../domain/dictation-texts.js";
import type {
  DictationTextQueueRepository,
  DictationTextRepository,
} from "../../ports/repositories.js";
import type { SqlExecutor } from "../../ports/transaction.js";
import { toDate, toInteger, type Queryable } from "../query.js";

type DictationTextRow = {
  id: string;
  owner_id: string;
  target_book_id: string | null;
  target_chapter_id: string | null;
  title: string | null;
  raw_text: string;
  formatted_text: string | null;
  state: string;
  format_status: string;
  format_attempts: number | string;
  format_requested_at: Date | string | null;
  format_started_at: Date | string | null;
  format_finished_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  confirmed_at: Date | string | null;
  confirmed_chapter_id: string | null;
  confirmed_variant: string | null;
  confirmed_added_words: number | string | null;
  deleted_at: Date | string | null;
};

const DICTATION_TEXT_COLUMNS =
  "id, owner_id, target_book_id, target_chapter_id, title, raw_text, formatted_text, " +
  "state, format_status, format_attempts, format_requested_at, format_started_at, " +
  "format_finished_at, created_at, updated_at, confirmed_at, confirmed_chapter_id, " +
  "confirmed_variant, confirmed_added_words, deleted_at";

const STATES: readonly DictationTextState[] = ["unconfirmed", "draft"];
const FORMAT_STATUSES: readonly DictationFormatStatus[] = [
  "idle",
  "queued",
  "running",
  "ready",
  "failed",
];
const VARIANTS: readonly DictationTextVariant[] = ["raw", "formatted"];

function parseValue<T extends string>(
  value: string,
  allowed: readonly T[],
  field: string,
): T {
  const parsed = allowed.find((candidate) => candidate === value);
  if (parsed === undefined) {
    throw new Error(`неизвестное значение ${field} в хранилище`);
  }
  return parsed;
}

function toNullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value);
}

function toNullableInteger(value: number | string | null): number | null {
  return value === null ? null : toInteger(value);
}

function toDictationText(row: DictationTextRow): DictationText {
  return {
    id: row.id,
    ownerId: row.owner_id,
    targetBookId: row.target_book_id,
    targetChapterId: row.target_chapter_id,
    title: row.title,
    rawText: row.raw_text,
    formattedText: row.formatted_text,
    state: parseValue(row.state, STATES, "state"),
    formatStatus: parseValue(
      row.format_status,
      FORMAT_STATUSES,
      "format_status",
    ),
    formatAttempts: toInteger(row.format_attempts),
    formatRequestedAt: toNullableDate(row.format_requested_at),
    formatStartedAt: toNullableDate(row.format_started_at),
    formatFinishedAt: toNullableDate(row.format_finished_at),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    confirmedAt: toNullableDate(row.confirmed_at),
    confirmedChapterId: row.confirmed_chapter_id,
    confirmedVariant:
      row.confirmed_variant === null
        ? null
        : parseValue(row.confirmed_variant, VARIANTS, "confirmed_variant"),
    confirmedAddedWords: toNullableInteger(row.confirmed_added_words),
    deletedAt: toNullableDate(row.deleted_at),
  };
}

export function createDictationTextRepository(
  db: Queryable,
): DictationTextRepository {
  const executorOf = (executor?: SqlExecutor): SqlExecutor => executor ?? db;

  return {
    async create(ownerId, input) {
      const now = input.createdAt ?? new Date();
      const result = await db.query<DictationTextRow>(
        `insert into dictation_texts
           (id, owner_id, target_book_id, target_chapter_id, title, raw_text,
            created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $7)
         returning ${DICTATION_TEXT_COLUMNS}`,
        [
          randomUUID(),
          ownerId,
          input.targetBookId,
          input.targetChapterId,
          input.title ?? null,
          input.rawText,
          now,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("текст диктовки не сохранён: пустой результат insert");
      }
      return toDictationText(row);
    },

    async listActive(ownerId) {
      const result = await db.query<DictationTextRow>(
        `select ${DICTATION_TEXT_COLUMNS}
         from dictation_texts
         where owner_id = $1 and deleted_at is null and confirmed_at is null
         order by created_at desc, id desc`,
        [ownerId],
      );
      return result.rows.map((row) => toDictationText(row));
    },

    async findById(ownerId, textId) {
      const result = await db.query<DictationTextRow>(
        `select ${DICTATION_TEXT_COLUMNS}
         from dictation_texts
         where id = $1 and owner_id = $2`,
        [textId, ownerId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async renameTitle(ownerId, textId, title, updatedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set title = $3, updated_at = $4
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, title, updatedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async searchActive(ownerId, query) {
      const pattern = `%${query.toLowerCase()}%`;
      const result = await db.query<DictationTextRow>(
        `select ${DICTATION_TEXT_COLUMNS}
         from dictation_texts
         where owner_id = $1
           and deleted_at is null and confirmed_at is null
           and (lower(coalesce(title, '')) like $2
             or lower(raw_text) like $2)
         order by created_at desc, id desc`,
        [ownerId, pattern],
      );
      return result.rows.map((row) => toDictationText(row));
    },

    async markDraft(ownerId, textId, updatedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set state = 'draft', updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, updatedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async requestFormat(ownerId, textId, requestedAt) {
      const updated = await db.query<DictationTextRow>(
        `update dictation_texts
         set format_status = 'queued',
             format_requested_at = $3,
             format_started_at = null,
             format_finished_at = null,
             updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status in ('idle', 'failed', 'ready')
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, requestedAt],
      );
      const row = updated.rows[0];
      if (row !== undefined) {
        return toDictationText(row);
      }
      // Повтор для уже поставленной или выполняемой задачи не создаёт дубль.
      const current = await db.query<DictationTextRow>(
        `select ${DICTATION_TEXT_COLUMNS}
         from dictation_texts
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status in ('queued', 'running')`,
        [textId, ownerId],
      );
      const existing = current.rows[0];
      return existing === undefined ? null : toDictationText(existing);
    },

    async claimFormatTask(ownerId, textId, startedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set format_status = 'running',
             format_attempts = format_attempts + 1,
             format_started_at = $3,
             format_finished_at = null,
             updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status = 'queued'
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, startedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async finishFormatReady(ownerId, textId, formattedText, finishedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set formatted_text = $3,
             format_status = 'ready',
             format_finished_at = $4,
             updated_at = $4
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status = 'running'
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, formattedText, finishedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async finishFormatFailed(ownerId, textId, finishedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set format_status = 'failed',
             format_finished_at = $3,
             updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status = 'running'
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, finishedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async requeueFormatTask(ownerId, textId, updatedAt) {
      const result = await db.query<DictationTextRow>(
        `update dictation_texts
         set format_status = 'queued',
             format_started_at = null,
             format_finished_at = null,
             updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
           and format_status = 'running'
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, updatedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async claimConfirmation(ownerId, textId, claimedAt, executor) {
      const result = await executorOf(executor).query<DictationTextRow>(
        `update dictation_texts
         set confirmed_at = $3, updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
         returning ${DICTATION_TEXT_COLUMNS}`,
        [textId, ownerId, claimedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async releaseConfirmation(ownerId, textId, claimedAt, releasedAt) {
      const result = await db.query<{ id: string }>(
        `update dictation_texts
         set confirmed_at = null, updated_at = $4
         where id = $1 and owner_id = $2
           and confirmed_at = $3
           and confirmed_chapter_id is null
           and deleted_at is null
         returning id`,
        [textId, ownerId, claimedAt, releasedAt],
      );
      return result.rows.length > 0;
    },

    async completeConfirmation(ownerId, textId, claimedAt, input, executor) {
      const result = await executorOf(executor).query<DictationTextRow>(
        `update dictation_texts
         set confirmed_at = $4,
             confirmed_chapter_id = $5,
             confirmed_variant = $6,
             confirmed_added_words = $7,
             raw_text = '',
             formatted_text = null,
             updated_at = $4
         where id = $1 and owner_id = $2
           and confirmed_at = $3
           and confirmed_chapter_id is null
           and deleted_at is null
         returning ${DICTATION_TEXT_COLUMNS}`,
        [
          textId,
          ownerId,
          claimedAt,
          input.confirmedAt,
          input.chapterId,
          input.variant,
          input.addedWords,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : toDictationText(row);
    },

    async softDelete(ownerId, textId, deletedAt) {
      const updated = await db.query<{ id: string }>(
        `update dictation_texts
         set deleted_at = $3, raw_text = '', formatted_text = null,
             updated_at = $3
         where id = $1 and owner_id = $2
           and deleted_at is null and confirmed_at is null
         returning id`,
        [textId, ownerId, deletedAt],
      );
      if (updated.rows.length > 0) {
        return true;
      }
      // Повторное удаление своей записи безопасно; чужая/несуществующая — false.
      const alreadyDeleted = await db.query<{ id: string }>(
        `select id from dictation_texts
         where id = $1 and owner_id = $2 and deleted_at is not null`,
        [textId, ownerId],
      );
      return alreadyDeleted.rows.length > 0;
    },
  };
}

export function createDictationTextQueueRepository(
  db: Queryable,
): DictationTextQueueRepository {
  return {
    async listQueued(limit = 1) {
      const result = await db.query<DictationTextRow>(
        `select ${DICTATION_TEXT_COLUMNS}
         from dictation_texts
         where deleted_at is null and confirmed_at is null
           and format_status = 'queued'
         order by format_requested_at asc, created_at asc, id asc
         limit $1`,
        [limit],
      );
      return result.rows.map((row) => toDictationText(row));
    },

    async requeueRunning(now, staleBefore) {
      const result =
        staleBefore === undefined
          ? await db.query<{ id: string }>(
              `update dictation_texts
               set format_status = 'queued',
                   format_started_at = null,
                   format_finished_at = null,
                   updated_at = $1
               where deleted_at is null and confirmed_at is null
                 and format_status = 'running'
               returning id`,
              [now],
            )
          : await db.query<{ id: string }>(
              `update dictation_texts
               set format_status = 'queued',
                   format_started_at = null,
                   format_finished_at = null,
                   updated_at = $1
               where deleted_at is null and confirmed_at is null
                 and format_status = 'running'
                 and format_started_at <= $2
               returning id`,
              [now, staleBefore],
            );
      return result.rows.length;
    },
  };
}
