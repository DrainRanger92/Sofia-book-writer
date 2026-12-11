import { randomUUID } from "node:crypto";
import type { AudioFile } from "../../domain/audio.js";
import type {
  AudioFileRepository,
  RetentionRepository,
} from "../../ports/repositories.js";
import { toDate, toInteger, type Queryable } from "../query.js";

type AudioFileRow = {
  id: string;
  author_id: string;
  telegram_file_id: string | null;
  path: string;
  mime_type: string | null;
  duration_sec: number | string;
  size_bytes: number | string | null;
  created_at: Date | string;
  expires_at: Date | string;
  deleted_at: Date | string | null;
};

const AUDIO_COLUMNS =
  "id, author_id, telegram_file_id, path, mime_type, duration_sec, size_bytes, created_at, expires_at, deleted_at";

function nullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value);
}

function nullableInteger(value: number | string | null): number | null {
  return value === null ? null : toInteger(value);
}

function toAudioFile(row: AudioFileRow): AudioFile {
  return {
    id: row.id,
    authorId: row.author_id,
    telegramFileId: row.telegram_file_id,
    path: row.path,
    mimeType: row.mime_type,
    durationSec: toInteger(row.duration_sec),
    sizeBytes: nullableInteger(row.size_bytes),
    createdAt: toDate(row.created_at),
    expiresAt: toDate(row.expires_at),
    deletedAt: nullableDate(row.deleted_at),
  };
}

/**
 * Аудио в Postgres. `created_at`/`expires_at` передаёт сервис: TTL считается
 * от получения файла, а не от `now()` базы, чтобы поведение было проверяемо
 * фейковыми часами. Время получения и истечения — недоверенные только для
 * приложения: их выставляет сервис, а не автор.
 */
export function createAudioFileRepository(db: Queryable): AudioFileRepository {
  return {
    async create(ownerId, input) {
      const result = await db.query<AudioFileRow>(
        `insert into audio_files
           (id, author_id, telegram_file_id, path, mime_type, duration_sec, size_bytes, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning ${AUDIO_COLUMNS}`,
        [
          randomUUID(),
          ownerId,
          input.telegramFileId,
          input.path,
          input.mimeType,
          input.durationSec,
          input.sizeBytes,
          input.createdAt,
          input.expiresAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("аудио не сохранено: пустой результат insert");
      }
      return toAudioFile(row);
    },

    async findById(ownerId, audioFileId) {
      const result = await db.query<AudioFileRow>(
        `select ${AUDIO_COLUMNS} from audio_files where author_id = $1 and id = $2`,
        [ownerId, audioFileId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toAudioFile(row);
    },
  };
}

/**
 * Системная часть работы с `audio_files`: выборка истёкших записей и отметка
 * `deleted_at`. Отдельный интерфейс, потому что очистка не действует от имени
 * автора и не должна получать `ownerId` (см. `ports/repositories.ts`).
 */
export function createRetentionRepository(db: Queryable): RetentionRepository {
  return {
    async listExpired(now) {
      const result = await db.query<AudioFileRow>(
        `select ${AUDIO_COLUMNS} from audio_files
          where deleted_at is null and expires_at <= $1
          order by expires_at asc`,
        [now],
      );
      return result.rows.map(toAudioFile);
    },

    async markDeleted(audioFileId, deletedAt) {
      const result = await db.query<{ id: string }>(
        `update audio_files
            set deleted_at = $2
          where id = $1 and deleted_at is null
          returning id`,
        [audioFileId, deletedAt],
      );
      return result.rows.length > 0;
    },
  };
}
