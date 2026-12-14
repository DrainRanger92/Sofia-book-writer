import { randomUUID } from "node:crypto";
import { appendFragment } from "../../domain/dictation.js";
import { ChapterBusyError } from "../../domain/errors.js";
import type { Chapter } from "../../domain/types.js";
import {
  ChapterPositionTakenError,
  type ChapterRepository,
} from "../../ports/repositories.js";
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

/**
 * Сколько раз дописывание перечитывает главу, если её текст изменился между
 * чтением и записью. Конкурентные подтверждение/отмена правки и соседняя
 * диктовка укладываются в один-два прохода; ограничение не даёт бесконечно
 * крутиться, если главу пишут непрерывно.
 */
const APPEND_MAX_ATTEMPTS = 5;

/** Главы книги видны только через её владельца: join по `books.owner_id`. */
const CHAPTERS_OF_OWNER = `from chapters c
  join books b on b.id = c.book_id
  where c.book_id = $1 and b.owner_id = $2`;

/**
 * Сдвиг позиций перед присвоением итоговых значений: `0…n-1` уводятся в
 * отрицательные `-1…-n`, поэтому уникальный индекс `(book_id, position)` не
 * видит промежуточного совпадения с ещё не переписанной строкой. Соответствие
 * «старая позиция → новая» инъективно, а позиции в схеме всегда неотрицательны
 * (`0…N-1` держат `create`/`reorder`/`delete`), поэтому коллизий нет.
 */
const PARK_OFFSET_SQL = "position = -position - 1";

/**
 * Узнаём занятую позицию по SQLSTATE `23505`. У `chapters` уникальны только
 * первичный ключ (случайный UUID) и `(book_id, position)`, поэтому конфликт
 * вставки — это занятая позиция, а не что-то ещё.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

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
 * Позиции — целые 0…n-1 и уникальны в книге (уникальный индекс
 * `chapters_book_position_uidx`, миграция 004). `create`, `reorder` и `delete`
 * меняют позиции только под блокировкой строки книги (`select ... for update`),
 * поэтому два параллельных запроса выполняются по очереди: добавление не
 * получает одну позицию, а перестановка видит актуальный порядок. Перестановка
 * двухфазная: сначала позиции уводятся в отрицательные, затем выдаются итоговые
 * `0…n-1`, иначе уникальный индекс падал бы на промежуточном совпадении.
 */
export function createChapterRepository(db: Queryable): ChapterRepository {
  async function listByBook(
    ownerId: string,
    bookId: string,
    executor: SqlExecutor = db,
  ): Promise<Chapter[]> {
    const result = await executor.query<ChapterRow>(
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

  async function bookIsOwned(
    ownerId: string,
    bookId: string,
    executor: SqlExecutor = db,
  ): Promise<boolean> {
    const result = await executor.query<{ one: number }>(
      "select 1 as one from books where id = $1 and owner_id = $2",
      [bookId, ownerId],
    );
    return result.rows.length > 0;
  }

  /**
   * Блокировка строки книги на время транзакции: все операции с позициями одной
   * книги выстраиваются в очередь. `for update` работает в Postgres; `pg-mem`
   * принимает SQL, но реальную блокировку не держит (там сериализацию доказывает
   * повтор при `23505`, а не этот запрос).
   */
  async function lockBook(
    ownerId: string,
    bookId: string,
    executor: SqlExecutor,
  ): Promise<boolean> {
    const result = await executor.query<{ one: number }>(
      "select 1 as one from books where id = $1 and owner_id = $2 for update",
      [bookId, ownerId],
    );
    return result.rows.length > 0;
  }

  /**
   * Первая фаза перестановки: уводит позиции книги в отрицательные значения.
   * `updated_at` здесь и во второй фазе не меняется: перестановка не меняет
   * содержимое главы, а `updated_at` означает именно «изменилось содержимое».
   *
   * Долг MVP: это O(N) отдельных `update` под блокировкой книги; на больших
   * книгах лучше один `update ... from (values ...)` или `case`, иначе
   * перестановка делает N round-trip в удерживаемой транзакции.
   */
  async function parkPositions(bookId: string, executor: SqlExecutor): Promise<void> {
    await executor.query(
      `update chapters set ${PARK_OFFSET_SQL}
       where book_id = $1`,
      [bookId],
    );
  }

  /** Вторая фаза: выдаёт итоговые позиции `0…n-1` в заданном порядке. */
  async function assignPositions(
    bookId: string,
    orderedChapterIds: readonly string[],
    executor: SqlExecutor,
  ): Promise<void> {
    for (const [position, chapterId] of orderedChapterIds.entries()) {
      await executor.query(
        `update chapters set position = $1
         where id = $2 and book_id = $3`,
        [position, chapterId, bookId],
      );
    }
  }

  return {
    async create(ownerId, bookId, input, executor) {
      if (!(await lockBook(ownerId, bookId, executor))) {
        return null;
      }
      const max = await executor.query<MaxPositionRow>(
        `select coalesce(max(position), -1)::int as max_position
         from chapters where book_id = $1`,
        [bookId],
      );
      const position = toInteger(max.rows[0]?.max_position ?? -1) + 1;
      let result: { rows: ChapterRow[] };
      try {
        result = await executor.query<ChapterRow>(
          `insert into chapters (id, book_id, title, position, text)
           values ($1, $2, $3, $4, $5)
           returning id, book_id, title, position, text, created_at, updated_at`,
          [randomUUID(), bookId, input.title, position, input.text ?? ""],
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          // Блокировки не хватило (pg-mem): позицию занял параллельный insert.
          // Сервис повторит операцию в новой транзакции и пересчитает позицию.
          throw new ChapterPositionTakenError();
        }
        throw error;
      }
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("глава не сохранена: пустой результат insert");
      }
      return toChapter(row);
    },

    lockBook,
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
      for (let attempt = 1; attempt <= APPEND_MAX_ATTEMPTS; attempt += 1) {
        // Владелец проверяется до записи: чужой или удалённый id не меняет
        // данные. Чтение повторяется на каждом проходе — текст, прочитанный до
        // ожидания блокировки, для записи не используется.
        const chapter = await findById(ownerId, chapterId);
        if (chapter === null) {
          return null;
        }
        const nextText = appendFragment(chapter.text, addition);
        if (nextText === chapter.text) {
          // Пустой или пробельный фрагмент ничего не меняет. Не делаем update,
          // чтобы `updated_at` не означал «содержимое изменилось», когда его нет.
          return chapter;
        }
        // Compare-and-set: `text = $4` проверяет актуальность прочитанного
        // текста прямо в update. Если между чтением и записью главу изменили
        // (подтверждение/отмена правки или другая диктовка), строка не
        // обновится, и цикл перечитает главу, дописав фрагмент к новому тексту.
        const result = await db.query<ChapterRow>(
          `update chapters
           set text = $1, updated_at = now()
           where id = $2 and book_id = $3 and text = $4
           returning id, book_id, title, position, text, created_at, updated_at`,
          [nextText, chapter.id, chapter.bookId, chapter.text],
        );
        const row = result.rows[0];
        if (row !== undefined) {
          return toChapter(row);
        }
      }
      // Не молчим «не найдено»: глава существует, но её текст меняется так
      // часто, что фрагмент не удалось дописать. Доменная ошибка видна
      // вызывающему коду: диктовка сохраняет фрагмент в `pending_dictations`, а
      // HTTP-слой отвечает `409 chapter_busy`; текст главы не перезаписан
      // устаревшим значением.
      throw new ChapterBusyError();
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

    async reorder(ownerId, bookId, orderedChapterIds, executor, options = {}) {
      // `moveChapter` уже держит блокировку книги в этой же транзакции: второй
      // `select ... for update` там был бы лишним запросом на каждую
      // перестановку. Вызывающий подтверждает блокировку флагом `bookLocked`.
      if (options.bookLocked !== true && !(await lockBook(ownerId, bookId, executor))) {
        return null;
      }
      // Порядок читается уже под блокировкой: параллельное создание не проскочит
      // между проверкой набора id и записью позиций.
      const current = await listByBook(ownerId, bookId, executor);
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

      // Две фазы: без «парковки» обмен соседних глав упирался бы в уникальный
      // индекс `(book_id, position)` на промежуточном совпадении.
      if (current.length > 0) {
        await parkPositions(bookId, executor);
        await assignPositions(bookId, orderedChapterIds, executor);
      }
      return listByBook(ownerId, bookId, executor);
    },

    async delete(ownerId, chapterId, executor) {
      const chapter = await findById(ownerId, chapterId, executor);
      if (chapter === null) {
        return false;
      }
      if (!(await lockBook(ownerId, chapter.bookId, executor))) {
        return false;
      }
      const result = await executor.query<{ id: string }>(
        "delete from chapters where id = $1 and book_id = $2 returning id",
        [chapter.id, chapter.bookId],
      );
      if (result.rows.length === 0) {
        return false;
      }
      // Позиции оставшихся глав снова `0…n-1`: иначе добавление считало бы
      // max + 1 и оставляло пропуск в нумерации.
      const remaining = await listByBook(ownerId, chapter.bookId, executor);
      if (remaining.length > 0) {
        await parkPositions(chapter.bookId, executor);
        await assignPositions(
          chapter.bookId,
          remaining.map((item) => item.id),
          executor,
        );
      }
      return true;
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

    async setActiveChapterId(ownerId, bookId, chapterId, executor = db) {
      if (!(await bookIsOwned(ownerId, bookId, executor))) {
        return false;
      }
      if (chapterId !== null) {
        // Та же транзакция: глава, созданная в ней, уже видна.
        const chapter = await findById(ownerId, chapterId, executor);
        if (chapter === null || chapter.bookId !== bookId) {
          return false;
        }
      }
      await executor.query(
        `insert into book_settings (book_id, active_chapter_id)
         values ($1, $2)
         on conflict (book_id) do update set active_chapter_id = excluded.active_chapter_id`,
        [bookId, chapterId],
      );
      return true;
    },
  };
}
