import { randomUUID } from "node:crypto";
import type { Author } from "../../domain/types.js";
import type { AuthorRepository } from "../../ports/repositories.js";
import { toDate, toTelegramId, type Queryable } from "../query.js";

type AuthorRow = {
  id: string;
  telegram_id: string | number;
  username: string | null;
  first_name: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const AUTHOR_COLUMNS = "id, telegram_id, username, first_name, created_at, updated_at";

function toAuthor(row: AuthorRow): Author {
  return {
    id: row.id,
    telegramId: toTelegramId(row.telegram_id),
    username: row.username,
    firstName: row.first_name,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * Автор в Postgres. `telegram_id` уникален, поэтому upsert идемпотентен:
 * повторный `/start` того же пользователя не создаёт второго автора, а только
 * обновляет профиль. Отсутствующие в обновлении `username`/имя не затирают
 * ранее сохранённые значения (`coalesce`).
 */
export function createAuthorRepository(db: Queryable): AuthorRepository {
  async function findByTelegramId(telegramId: number): Promise<Author | null> {
    const result = await db.query<AuthorRow>(
      `select ${AUTHOR_COLUMNS} from authors where telegram_id = $1`,
      [telegramId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toAuthor(row);
  }

  return {
    async ensureByTelegramId(profile) {
      const result = await db.query<AuthorRow>(
        `insert into authors (id, telegram_id, username, first_name)
         values ($1, $2, $3, $4)
         on conflict (telegram_id) do update set
           username = coalesce(excluded.username, authors.username),
           first_name = coalesce(excluded.first_name, authors.first_name),
           updated_at = now()
         returning ${AUTHOR_COLUMNS}`,
        [randomUUID(), profile.telegramId, profile.username, profile.firstName],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("автор не сохранён: пустой результат insert");
      }
      return toAuthor(row);
    },
    findByTelegramId,
  };
}
