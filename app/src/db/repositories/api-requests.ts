/**
 * Ключи идемпотентности HTTP API в Postgres (`api_requests`).
 *
 * Владелец всегда передаётся первым аргументом: одинаковый `requestId` у двух
 * авторов — две независимые строки, а чужой ключ не читается и не освобождается.
 * `reserve` использует условную вставку `where not exists` и ловит гонку по
 * первичному ключу: в Postgres параллельный дубль получит `23505`, в `pg-mem`
 * второй `insert ... select` просто вернёт ноль строк. `created_at` в
 * `complete`/`release` — защита от старого процесса после перехвата зависшей
 * строки. Время передаёт сервис, а не `now()` базы: TTL и 120-секундный порог
 * проверяются фейковыми часами.
 */
import { toDate, toInteger, type Queryable } from "../query.js";
import type {
  ApiRequestRecord,
  ApiRequestRepository,
  ApiRequestRetentionRepository,
  NewApiRequest,
} from "../../ports/repositories.js";

type ApiRequestRow = {
  author_id: string;
  request_id: string;
  route: string;
  status: number | string;
  response: unknown;
  created_at: Date | string;
  expires_at: Date | string;
};

const API_REQUEST_COLUMNS =
  "author_id, request_id, route, status, response, created_at, expires_at";

function toApiRequest(row: ApiRequestRow): ApiRequestRecord {
  return {
    authorId: row.author_id,
    requestId: row.request_id,
    route: row.route,
    status: toInteger(row.status),
    response: toIdempotencyResponse(row.response),
    createdAt: toDate(row.created_at),
    expiresAt: toDate(row.expires_at),
  };
}

/** `pg-mem` может вернуть `jsonb` строкой; наружу всегда объект или `null`. */
function toIdempotencyResponse(value: unknown): unknown {
  if (typeof value !== "string") {
    return value ?? null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

export function createApiRequestRepository(db: Queryable): ApiRequestRepository {
  return {
    async reserve(authorId, input: NewApiRequest) {
      try {
        const result = await db.query<{ author_id: string }>(
          `insert into api_requests
             (author_id, request_id, route, status, response, created_at, expires_at)
           select $1::uuid, $2::uuid, $3::text, 0, null, $4::timestamptz, $5::timestamptz
           where not exists (
             select 1 from api_requests
             where author_id = $1::uuid and request_id = $2::uuid
           )
           returning author_id`,
          [authorId, input.requestId, input.route, input.createdAt, input.expiresAt],
        );
        return result.rows.length > 0;
      } catch (error) {
        // Параллельный дубль успел вставить строку между проверкой и insert.
        if (isUniqueViolation(error)) {
          return false;
        }
        throw error;
      }
    },

    async find(authorId, requestId) {
      const result = await db.query<ApiRequestRow>(
        `select ${API_REQUEST_COLUMNS}
         from api_requests
         where author_id = $1 and request_id = $2`,
        [authorId, requestId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toApiRequest(row);
    },

    async complete(authorId, requestId, route, reservedAt, status, response, expiresAt) {
      const result = await db.query<{ author_id: string }>(
        `update api_requests
         set status = $5, response = $6, expires_at = $7
         where author_id = $1 and request_id = $2 and route = $3
           and created_at = $4 and status = 0
         returning author_id`,
        [authorId, requestId, route, reservedAt, status, response, expiresAt],
      );
      return result.rows.length > 0;
    },

    async release(authorId, requestId, reservedAt) {
      const result = await db.query<{ author_id: string }>(
        `delete from api_requests
         where author_id = $1 and request_id = $2
           and created_at = $3 and status = 0
         returning author_id`,
        [authorId, requestId, reservedAt],
      );
      return result.rows.length > 0;
    },

    async takeOverStale(authorId, requestId, route, createdAt, expiresAt, staleBefore) {
      const result = await db.query<{ author_id: string }>(
        `update api_requests
         set route = $3, status = 0, response = null,
             created_at = $4, expires_at = $5
         where author_id = $1 and request_id = $2 and route = $3
           and status = 0 and created_at <= $6
         returning author_id`,
        [authorId, requestId, route, createdAt, expiresAt, staleBefore],
      );
      return result.rows.length > 0;
    },

    async takeOverExpired(authorId, requestId, route, createdAt, expiresAt, expiredBefore) {
      const result = await db.query<{ author_id: string }>(
        `update api_requests
         set route = $3, status = 0, response = null,
             created_at = $4, expires_at = $5
         where author_id = $1 and request_id = $2 and expires_at <= $6
         returning author_id`,
        [authorId, requestId, route, createdAt, expiresAt, expiredBefore],
      );
      return result.rows.length > 0;
    },

    async deleteExpired(authorId, requestId, now) {
      const result = await db.query<{ author_id: string }>(
        `delete from api_requests
         where author_id = $1 and request_id = $2 and expires_at <= $3
         returning author_id`,
        [authorId, requestId, now],
      );
      return result.rows.length > 0;
    },
  };
}

export function createApiRequestRetentionRepository(
  db: Queryable,
): ApiRequestRetentionRepository {
  return {
    async listExpired(now, limit = 100) {
      const result = await db.query<ApiRequestRow>(
        `select ${API_REQUEST_COLUMNS}
         from api_requests
         where expires_at <= $1
         order by expires_at asc, request_id asc
         limit $2`,
        [now, limit],
      );
      return result.rows.map((row) => toApiRequest(row));
    },
  };
}
