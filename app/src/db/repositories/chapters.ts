import { randomUUID } from "node:crypto";
import { appendFragment } from "../../domain/dictation.js";
import type { Chapter } from "../../domain/types.js";
import type { ChapterRepository } from "../../ports/repositories.js";
import type { SqlExecutor } from "../../ports/transaction.js";
import { toDate, toInteger, type Queryable } from "../query.js";

type ChapterRow = {
  id: string;
  book_id: string;
  title: string;
  position: number | string;
  text: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type ActiveChapterRow = {
  active_chapter_id: string | null;
};

type MaxPositionRow = {
  max_position: number | string;
};

const CHAPTER_COLUMNS =
  "c.id, c.book_id, c.title, c.position, c.text, c.created_at, c.updated_at";

/** Главы книги видны только через её владельца: join по `books.owner_id`. */
const CHAPTERS_OF_OWNER = `from chapters c
  join books b on b.id = c.book_id
  where c.book_id = $1 and b.owner_id = $2`;

function toChapter(row: ChapterRow): Chapter {
  return {
    id: row.id,
    bookId: row.book_id,
    title: row.title,
    position: toInteger(row.position),
    text: row.text,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * Главы в Postgres. Владелец всегда передаётся первым аргументом, а чтение по
 * UUID идёт через join с `books`: без совпадения `owner_id` строка не находится.
 *
 * Позиции — целые 0…n-1. Добавление ставит главу в конец, перестановка
 * переписывает позиции всего списка, поэтому дубли и пропуски не накапливаются.
 * Операции рассчитаны на один процесс бота (MVP): конкурентная перестановка
 * двух авторов не пересекается, потому что книги принадлежат разным владельцам.
 */
export function createChapterRepository(db: Queryable): ChapterRepository {
  async function listByBook(ownerId: string, bookId: string): Promise<Chapter[]> {
    const result = await db.query<ChapterRow>(
      `select ${CHAPTER_COLUMNS} ${CHAPTERS_OF_OWNER}
       order by c.position asc, c.id asc`,
      [bookId, ownerId],
    );
    return result.rows.map(toChapter);
  }

  async function findById(
    ownerId: string,
    chapterId: string,
    executor: SqlExecutor = db,
  ): Promise<Chapter | null> {
    const result = await executor.query<ChapterRow>(
      `select ${CHAPTER_COLUMNS}
       from chapters c join books b on b.id = c.book_id
       where c.id = $1 and b.owner_id = $2`,
      [chapterId, ownerId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toChapter(row);
  }

  async function bookIsOwned(ownerId: string, bookId: string): Promise<boolean> {
    const result = await db.query<{ one: number }>(
      "select 1 as one from books where id = $1 and owner_id = $2",
      [bookId, ownerId],
    );
    return result.rows.length > 0;
  }

  return {
    async create(ownerId, bookId, input) {
      if (!(await bookIsOwned(ownerId, bookId))) {
        return null;
      }
      const max = await db.query<MaxPositionRow>(
        `select coalesce(max(position), -1)::int as max_position
         from chapters where book_id = $1`,
        [bookId],
      );
      const position = toInteger(max.rows[0]?.max_position ?? -1) + 1;
      const result = await db.query<ChapterRow>(
        `insert into chapters (id, book_id, title, position, text)
         values ($1, $2, $3, $4, $5)
         returning id, book_id, title, position, text, created_at, updated_at`,
        [randomUUID(), bookId, input.title, position, input.text ?? ""],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("глава не сохранена: пустой результат insert");
      }
      return toChapter(row);
    },

    listByBook,
    findById,

    async rename(ownerId, chapterId, title) {
      const chapter = await findById(ownerId, chapterId);
      if (chapter === null) {
        return null;
      }
      const result = await db.query<ChapterRow>(
        `update chapters
         set title = $1, updated_at = now()
         where id = $2 and book_id = $3
         returning id, book_id, title, position, text, created_at, updated_at`,
        [title, chapter.id, chapter.bookId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async appendText(ownerId, chapterId, addition) {
      // Сначала читаем главу с проверкой владельца: чужой id не меняет данные.
      const chapter = await findById(ownerId, chapterId);
      if (chapter === null) {
        return null;
      }
      const result = await db.query<ChapterRow>(
        `update chapters
         set text = $1, updated_at = now()
         where id = $2 and book_id = $3
         returning id, book_id, title, position, text, created_at, updated_at`,
        [appendFragment(chapter.text, addition), chapter.id, chapter.bookId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async replaceTextIfCurrent(ownerId, chapterId, expectedText, nextText, executor) {
      // Владелец проверяется до изменения: чужой id не переписывает текст.
      const chapter = await findById(ownerId, chapterId, executor);
      if (chapter === null || chapter.text !== expectedText) {
        return null;
      }
      // `text = $4` — вторая проверка версии прямо в update: если между чтением
      // и записью текст успел измениться, строка не обновится и автор не
      // потеряет новую диктовку или правку.
      const result = await executor.query<ChapterRow>(
        `update chapters
         set text = $1, updated_at = now()
         where id = $2 and book_id = $3 and text = $4
         returning id, book_id, title, position, text, created_at, updated_at`,
        [nextText, chapter.id, chapter.bookId, expectedText],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async lockActiveChapter(ownerId, executor) {
      // Блокируем именно активную главу автора: `select ... for update` держит
      // строку до commit/rollback, поэтому подтверждение и отмена правки,
      // нажатые одновременно, выполняются по очереди и видят свежий статус.
      const result = await executor.query<ChapterRow>(
        `select ${CHAPTER_COLUMNS}
         from chapters c
         join books b on b.id = c.book_id
         where c.id = (
           select bs.active_chapter_id
           from book_settings bs
           join author_settings ast on ast.active_book_id = bs.book_id
           where ast.author_id = $1
         )
         and b.owner_id = $1
         for update`,
        [ownerId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toChapter(row);
    },

    async reorder(ownerId, bookId, orderedChapterIds) {
      const current = await listByBook(ownerId, bookId);
      if (current.length !== orderedChapterIds.length) {
        return null;
      }
      const known = new Set(current.map((chapter) => chapter.id));
      const seen = new Set<string>();
      for (const chapterId of orderedChapterIds) {
        if (!known.has(chapterId) || seen.has(chapterId)) {
          return null;
        }
        seen.add(chapterId);
      }

      for (const [position, chapterId] of orderedChapterIds.entries()) {
        await db.query(
          `update chapters set position = $1, updated_at = now()
           where id = $2 and book_id = $3`,
          [position, chapterId, bookId],
        );
      }
      return listByBook(ownerId, bookId);
    },

    async delete(ownerId, chapterId) {
      const chapter = await findById(ownerId, chapterId);
      if (chapter === null) {
        return false;
      }
      const result = await db.query<{ id: string }>(
        "delete from chapters where id = $1 and book_id = $2 returning id",
        [chapter.id, chapter.bookId],
      );
      return result.rows.length > 0;
    },

    async getActiveChapterId(ownerId, bookId) {
      const result = await db.query<ActiveChapterRow>(
        `select s.active_chapter_id
         from book_settings s
         join books b on b.id = s.book_id
         where s.book_id = $1 and b.owner_id = $2`,
        [bookId, ownerId],
      );
      return result.rows[0]?.active_chapter_id ?? null;
    },

    async setActiveChapterId(ownerId, bookId, chapterId) {
      if (!(await bookIsOwned(ownerId, bookId))) {
        return false;
      }
      if (chapterId !== null) {
        const chapter = await findById(ownerId, chapterId);
        if (chapter === null || chapter.bookId !== bookId) {
          return false;
        }
      }
      await db.query(
        `insert into book_settings (book_id, active_chapter_id)
         values ($1, $2)
         on conflict (book_id) do update set active_chapter_id = excluded.active_chapter_id`,
        [bookId, chapterId],
      );
      return true;
    },
  };
}
