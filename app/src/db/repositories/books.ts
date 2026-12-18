import { randomUUID } from "node:crypto";
import type { Book } from "../../domain/types.js";
import type { BookRepository } from "../../ports/repositories.js";
import type { SqlExecutor } from "../../ports/transaction.js";
import { toDate, type Queryable } from "../query.js";

type BookRow = {
  id: string;
  owner_id: string;
  title: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type ActiveBookRow = {
  active_book_id: string | null;
};

const BOOK_COLUMNS = "id, owner_id, title, created_at, updated_at";

function toBook(row: BookRow): Book {
  return {
    id: row.id,
    ownerId: row.owner_id,
    title: row.title,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * Книги в Postgres. Все запросы фильтруют по `owner_id`, включая чтение по
 * UUID: книги без владельца репозиторий не умеет даже найти.
 *
 * Активная книга хранится не флагом, а строкой `author_settings`, поэтому
 * переживает перезапуск процесса, а `on delete set null` сбрасывает выбор при
 * удалении книги.
 */
export function createBookRepository(db: Queryable): BookRepository {
  async function findById(
    ownerId: string,
    bookId: string,
    executor: SqlExecutor = db,
  ): Promise<Book | null> {
    const result = await executor.query<BookRow>(
      `select ${BOOK_COLUMNS} from books where id = $1 and owner_id = $2`,
      [bookId, ownerId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toBook(row);
  }

  return {
    async create(ownerId, input, executor = db) {
      const result = await executor.query<BookRow>(
        `insert into books (id, owner_id, title)
         values ($1, $2, $3)
         returning ${BOOK_COLUMNS}`,
        [randomUUID(), ownerId, input.title],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("книга не сохранена: пустой результат insert");
      }
      return toBook(row);
    },

    async list(ownerId) {
      const result = await db.query<BookRow>(
        `select ${BOOK_COLUMNS} from books where owner_id = $1
         order by created_at asc, id asc`,
        [ownerId],
      );
      return result.rows.map(toBook);
    },

    findById,

    async updateTitle(ownerId, bookId, title) {
      const result = await db.query<BookRow>(
        `update books
         set title = $1, updated_at = now()
         where id = $2 and owner_id = $3
         returning ${BOOK_COLUMNS}`,
        [title, bookId, ownerId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toBook(row);
    },

    async delete(ownerId, bookId) {
      const result = await db.query<{ id: string }>(
        "delete from books where id = $1 and owner_id = $2 returning id",
        [bookId, ownerId],
      );
      return result.rows.length > 0;
    },

    async getActiveBookId(ownerId) {
      const result = await db.query<ActiveBookRow>(
        "select active_book_id from author_settings where author_id = $1",
        [ownerId],
      );
      return result.rows[0]?.active_book_id ?? null;
    },

    async setActiveBookId(ownerId, bookId, executor = db) {
      if (bookId !== null) {
        const book = await findById(ownerId, bookId, executor);
        if (book === null) {
          return false;
        }
      }
      await executor.query(
        `insert into author_settings (author_id, active_book_id)
         values ($1, $2)
         on conflict (author_id) do update set active_book_id = excluded.active_book_id`,
        [ownerId, bookId],
      );
      return true;
    },
  };
}
