/**
 * Уникальные позиции глав и атомарные create+activate (T-033).
 *
 * Проверяется без сети и живого Postgres, на `pg-mem`:
 * 1. параллельные `addChapter` не дают двух глав с одной позицией и оставляют
 *    `0…N-1`; занятую позицию сервис повторяет в новой транзакции;
 * 2. `reorder`/`moveChapter` (в том числе обмен соседних глав и граница списка)
 *    проходит с уникальным индексом `(book_id, position)`: запись двухфазная;
 * 3. `createBook` и `addChapter` пишут обе строки через один `SqlExecutor`
 *    внутри одной транзакции, а ошибка второй записи не маскируется;
 * 4. чужая книга/глава не меняет позиции и не выполняет `update`.
 *
 * Ограничение `pg-mem` (`select ... for update` не блокирует, `rollback` не
 * откатывает изменения) зафиксировано в комментариях: здесь доказываются
 * последовательность запросов, повтор при `23505` и отсутствие дублей, а
 * настоящую блокировку и откат проверяет opt-in
 * `test/chapter-positions-live.test.ts` под `TEST_DATABASE_URL`.
 */
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { QueryRow } from "../src/db/query.js";
import { createRepositories } from "../src/db/repositories/index.js";
import {
  createTransactionRunner,
  type TransactionalDatabase,
} from "../src/db/transaction.js";
import type { Author, Chapter } from "../src/domain/types.js";
import {
  ChapterPositionTakenError,
  type BookRepository,
  type ChapterRepository,
} from "../src/ports/repositories.js";
import type { SqlExecutor, TransactionRunner } from "../src/ports/transaction.js";
import { createBookService, type BookService } from "../src/services/books.js";
import {
  createChapterService,
  type ChapterService,
} from "../src/services/chapters.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

interface Recorded {
  /** Пул (`pool`) или соединение транзакции (`transaction`). */
  source: "pool" | "transaction";
  /** Номер соединения: у одной транзакции он один на все запросы. */
  client: number;
  text: string;
}

interface RecordingServices {
  repositories: ReturnType<typeof createRepositories>;
  transactions: TransactionRunner;
  statements: Recorded[];
}

/**
 * Обёртка пула, которая записывает каждый SQL и различает пул и соединение
 * транзакции. Так тест доказывает, что вторая запись идёт тем же `SqlExecutor`,
 * что и первая, а не отдельным запросом пула.
 */
function createRecordingServices(pool: Pool): RecordingServices {
  const statements: Recorded[] = [];
  let clients = 0;
  const database: TransactionalDatabase = {
    async query<Row extends QueryRow = QueryRow>(
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Row[] }> {
      statements.push({ source: "pool", client: 0, text });
      return pool.query<Row>(text, values);
    },
    async connect() {
      const client = await pool.connect();
      const id = (clients += 1);
      return {
        async query<Row extends QueryRow = QueryRow>(
          text: string,
          values?: unknown[],
        ): Promise<{ rows: Row[] }> {
          statements.push({ source: "transaction", client: id, text });
          return client.query<Row>(text, values);
        },
        release() {
          client.release();
        },
      };
    },
  };
  return {
    repositories: createRepositories(database),
    transactions: createTransactionRunner(database),
    statements,
  };
}

const BOOK_INSERT = "insert into books";
const ACTIVE_BOOK_UPSERT = "insert into author_settings";
const CHAPTER_INSERT = "insert into chapters";
const ACTIVE_CHAPTER_UPSERT = "insert into book_settings";
const BOOK_LOCK = "for update";
const MAX_POSITION = "coalesce(max(position), -1)";
const POSITION_UPDATE = "update chapters set position";

function textsOf(statements: Recorded[]): string[] {
  return statements.map((statement) => statement.text);
}

/** Только запросы соединения транзакции: записи операции должны жить в них. */
function transactionTexts(statements: Recorded[]): string[] {
  return statements
    .filter((statement) => statement.source === "transaction")
    .map((statement) => statement.text);
}

describe("позиции глав: уникальность и непрерывность", () => {
  let app: TestApp;
  let author: Author;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 910_001);
  });

  afterEach(async () => {
    await app.close();
  });

  async function addChapter(
    service: ChapterService,
    ownerId: string,
    title: string,
    bookId: string,
  ): Promise<Chapter> {
    const result = await service.addChapter(ownerId, { title, bookId });
    if (result.kind !== "created") {
      throw new Error(`глава не создана: ${result.kind}`);
    }
    return result.chapter;
  }

  async function storedPositions(bookId: string): Promise<number[]> {
    const rows = await app.database.pool.query<{ position: number }>(
      "select position from chapters where book_id = $1 order by position",
      [bookId],
    );
    return rows.rows.map((row) => row.position);
  }

  async function storedUpdatedAts(bookId: string): Promise<number[]> {
    const rows = await app.database.pool.query<{ updated_at: Date | string }>(
      "select updated_at from chapters where book_id = $1 order by position",
      [bookId],
    );
    return rows.rows.map((row) => new Date(row.updated_at).getTime());
  }

  it("параллельные создания глав дают уникальные и непрерывные позиции 0…N-1", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const titles = ["Первая", "Вторая", "Третья", "Четвёртая"];

    // Гонка настоящая: все четыре запроса стартуют до первого commit. На
    // pg-mem `for update` не блокирует, поэтому позицию занимает соседний
    // insert, и сервис повторяет операцию в новой транзакции (`23505`).
    const results = await Promise.all(
      titles.map((title) => app.chapters.addChapter(author.id, { title, bookId: book.id })),
    );

    expect(results.map((result) => result.kind)).toEqual(titles.map(() => "created"));
    expect(await storedPositions(book.id)).toEqual([0, 1, 2, 3]);

    const structure = await app.chapters.getStructure(author.id, book.id);
    expect(structure?.chapters.map((item) => item.title).sort()).toEqual([...titles].sort());
    // Активная глава — одна из созданных: вторая запись тоже прошла.
    expect(structure?.activeChapterId).toEqual(expect.any(String));
  });

  it("занятая позиция повторяется в новой транзакции, а не отдаётся ошибкой базы", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await addChapter(app.chapters, author.id, "Первая", book.id);

    let transactions = 0;
    let attempts = 0;
    const transactionsWithCounter: TransactionRunner = {
      transaction: (work) => {
        transactions += 1;
        return app.transactions.transaction(work);
      },
    };
    // Первая попытка «проигрывает» гонку за позицию, вторая идёт по-настоящему:
    // сервис обязан повторить операцию в новой транзакции, а не показать автору
    // ошибку уникального индекса.
    const contendedChapters: ChapterRepository = {
      ...app.repositories.chapters,
      async create(ownerId, bookId, input, executor: SqlExecutor) {
        attempts += 1;
        if (attempts === 1) {
          throw new ChapterPositionTakenError();
        }
        return app.repositories.chapters.create(ownerId, bookId, input, executor);
      },
    };
    const service = createChapterService({
      books: app.repositories.books,
      chapters: contendedChapters,
      transactions: transactionsWithCounter,
    });

    const chapter = await addChapter(service, author.id, "Вторая", book.id);

    expect(attempts).toBe(2);
    expect(transactions).toBe(2);
    expect(chapter.position).toBe(1);
    expect(await storedPositions(book.id)).toEqual([0, 1]);
  });

  it("обмен соседних глав и перестановка на границе не падают с уникальным индексом", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const first = await addChapter(app.chapters, author.id, "Первая", book.id);
    const second = await addChapter(app.chapters, author.id, "Вторая", book.id);
    const third = await addChapter(app.chapters, author.id, "Третья", book.id);

    // Обмен соседних глав: позиции 1 и 2 меняются местами. Без двухфазной
    // записи уникальный индекс упал бы на промежуточном совпадении.
    const swapped = await app.chapters.moveChapter(author.id, third.id, "up");
    expect(swapped.map((item) => item.title)).toEqual(["Первая", "Третья", "Вторая"]);
    expect(await storedPositions(book.id)).toEqual([0, 1, 2]);

    // Граница списка — no-op без исключения.
    expect(
      (await app.chapters.moveChapter(author.id, first.id, "up")).map((item) => item.title),
    ).toEqual(["Первая", "Третья", "Вторая"]);
    expect(
      (await app.chapters.moveChapter(author.id, second.id, "down")).map((item) => item.title),
    ).toEqual(["Первая", "Третья", "Вторая"]);
    expect(await storedPositions(book.id)).toEqual([0, 1, 2]);
  });

  it("удаление середины перенумеровывает главы, и следующее добавление не оставляет пропуск", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await addChapter(app.chapters, author.id, "Первая", book.id);
    const second = await addChapter(app.chapters, author.id, "Вторая", book.id);
    await addChapter(app.chapters, author.id, "Третья", book.id);

    await app.chapters.deleteChapter(author.id, second.id);
    expect(await storedPositions(book.id)).toEqual([0, 1]);

    const added = await addChapter(app.chapters, author.id, "Четвёртая", book.id);
    expect(added.position).toBe(2);
    expect(await storedPositions(book.id)).toEqual([0, 1, 2]);
  });

  it("перестановка и удаление не меняют updated_at: содержимое глав прежнее", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await addChapter(app.chapters, author.id, "Первая", book.id);
    const second = await addChapter(app.chapters, author.id, "Вторая", book.id);
    const third = await addChapter(app.chapters, author.id, "Третья", book.id);
    const old = new Date("2026-01-01T00:00:00.000Z");
    await app.database.pool.query(
      "update chapters set updated_at = $1 where book_id = $2",
      [old, book.id],
    );

    await app.chapters.moveChapter(author.id, third.id, "up");
    // Перестановка меняет только расположение: `updated_at` не двигается ни у
    // перемещённой, ни у соседних глав.
    expect(await storedUpdatedAts(book.id)).toEqual([
      old.getTime(),
      old.getTime(),
      old.getTime(),
    ]);

    await app.chapters.deleteChapter(author.id, second.id);
    expect(await storedUpdatedAts(book.id)).toEqual([old.getTime(), old.getTime()]);
    expect(
      (await app.chapters.getStructure(author.id, book.id))?.chapters.map(
        (item) => item.title,
      ),
    ).toEqual(["Первая", "Третья"]);
  });

  it("moveChapter берёт блокировку книги один раз, а не повторно в reorder", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await addChapter(app.chapters, author.id, "Первая", book.id);
    const second = await addChapter(app.chapters, author.id, "Вторая", book.id);
    const recorded = createRecordingServices(app.database.pool);
    const chapters = createChapterService({
      books: recorded.repositories.books,
      chapters: recorded.repositories.chapters,
      transactions: recorded.transactions,
    });

    await chapters.moveChapter(author.id, second.id, "up");

    // `moveChapter` уже держит блокировку строки книги, поэтому `reorder`
    // получает `bookLocked: true` и не делает второй `select ... for update`.
    const bookLocks = recorded.statements.filter(
      (item) => item.text.includes(BOOK_LOCK) && item.text.includes("from books"),
    );
    expect(bookLocks).toHaveLength(1);
  });

  it("чужая книга и чужая глава не меняют позиции и не выполняют update", async () => {
    const other = await createAuthor(app, 910_002, "other");
    const book = await app.books.createBook(author.id, "Книга A");
    await addChapter(app.chapters, author.id, "Первая", book.id);
    await addChapter(app.chapters, author.id, "Вторая", book.id);
    const foreignBook = await app.books.createBook(other.id, "Книга B");
    const foreignChapter = await addChapter(app.chapters, other.id, "Чужая", foreignBook.id);

    const recorded = createRecordingServices(app.database.pool);
    const chapters = createChapterService({
      books: recorded.repositories.books,
      chapters: recorded.repositories.chapters,
      transactions: recorded.transactions,
    });

    await expect(chapters.moveChapter(author.id, foreignChapter.id, "up")).rejects.toThrow();
    // Тот же порядок в книге A, но от имени чужого автора: репозиторий не
    // находит книгу по `owner_id` и не выполняет ни одного update.
    const ownerOrder = (
      await recorded.repositories.chapters.listByBook(author.id, book.id)
    ).map((item) => item.id);
    expect(
      await recorded.transactions.transaction((tx) =>
        recorded.repositories.chapters.reorder(other.id, book.id, ownerOrder, tx),
      ),
    ).toBeNull();

    expect(textsOf(recorded.statements).filter((text) => text.includes(POSITION_UPDATE))).toEqual(
      [],
    );
    expect(await storedPositions(book.id)).toEqual([0, 1]);
    expect(await storedPositions(foreignBook.id)).toEqual([0]);
  });
});

describe("атомарные create+activate", () => {
  let app: TestApp;
  let author: Author;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 920_001);
  });

  afterEach(async () => {
    await app.close();
  });

  it("createBook пишет книгу и активную книгу одним SqlExecutor и коммитит", async () => {
    const recorded = createRecordingServices(app.database.pool);
    const books = createBookService({
      books: recorded.repositories.books,
      transactions: recorded.transactions,
    });

    const book = await books.createBook(author.id, "Новая книга");

    // Все запросы операции — на соединении транзакции, и оно одно: книга и
    // активная книга не могут разъехаться по разным соединениям.
    expect(recorded.statements.length).toBeGreaterThan(0);
    expect(recorded.statements.every((item) => item.source === "transaction")).toBe(true);
    expect(new Set(recorded.statements.map((item) => item.client)).size).toBe(1);
    const texts = textsOf(recorded.statements);
    expect(texts[0]).toBe("begin");
    expect(texts.at(-1)).toBe("commit");
    expect(texts.some((text) => text.includes(BOOK_INSERT))).toBe(true);
    expect(texts.some((text) => text.includes(ACTIVE_BOOK_UPSERT))).toBe(true);
    expect(texts.indexOf(texts.find((text) => text.includes(BOOK_INSERT)) ?? "")).toBeLessThan(
      texts.indexOf(texts.find((text) => text.includes(ACTIVE_BOOK_UPSERT)) ?? ""),
    );

    expect((await books.getActiveBook(author.id))?.id).toBe(book.id);
  });

  it("createBook: сбой второй записи не маскируется и откатывает транзакцию", async () => {
    const recorded = createRecordingServices(app.database.pool);
    const failing: BookRepository = {
      ...recorded.repositories.books,
      async setActiveBookId() {
        throw new Error("сбой второй записи");
      },
    };
    const books = createBookService({
      books: failing,
      transactions: recorded.transactions,
    });

    await expect(books.createBook(author.id, "Книга")).rejects.toThrow("сбой второй записи");

    const texts = textsOf(recorded.statements);
    expect(texts[0]).toBe("begin");
    // Книга писалась в той же транзакции, которую теперь откатывают.
    expect(texts.some((text) => text.includes(BOOK_INSERT))).toBe(true);
    expect(texts).toContain("rollback");
    expect(texts).not.toContain("commit");
    // pg-mem не откатывает изменения (`rollback` там не настоящий), поэтому
    // отсутствие книги после сбоя доказывает opt-in live-тест; здесь доказано,
    // что обе записи шли одной транзакцией и ошибка дошла до вызывающего.
  });

  it("addChapter пишет главу и активную главу одним SqlExecutor и коммитит", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const recorded = createRecordingServices(app.database.pool);
    const chapters = createChapterService({
      books: recorded.repositories.books,
      chapters: recorded.repositories.chapters,
      transactions: recorded.transactions,
    });

    const result = await chapters.addChapter(author.id, { title: "Глава", bookId: book.id });
    expect(result.kind).toBe("created");

    // Чтение книги перед транзакцией допустимо, а обе записи — только внутри
    // одного соединения транзакции.
    const writes = recorded.statements.filter(
      (item) =>
        item.text.includes(CHAPTER_INSERT) || item.text.includes(ACTIVE_CHAPTER_UPSERT),
    );
    expect(writes.length).toBe(2);
    expect(writes.every((item) => item.source === "transaction")).toBe(true);
    expect(new Set(writes.map((item) => item.client)).size).toBe(1);
    const texts = transactionTexts(recorded.statements);
    expect(texts[0]).toBe("begin");
    expect(texts.at(-1)).toBe("commit");
    // Позиция считается под блокировкой строки книги: `for update` идёт раньше
    // `max(position)`. Настоящую блокировку доказывает live-тест.
    const lockIndex = texts.findIndex((text) => text.includes(BOOK_LOCK));
    const maxIndex = texts.findIndex((text) => text.includes(MAX_POSITION));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(maxIndex).toBeGreaterThan(lockIndex);
    expect(
      (await recorded.repositories.chapters.getActiveChapterId(author.id, book.id)),
    ).toEqual(expect.any(String));
  });

  it("addChapter: сбой записи активной главы не маскируется и откатывает транзакцию", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const recorded = createRecordingServices(app.database.pool);
    const failing: ChapterRepository = {
      ...recorded.repositories.chapters,
      async setActiveChapterId() {
        throw new Error("сбой второй записи");
      },
    };
    const chapters = createChapterService({
      books: recorded.repositories.books,
      chapters: failing,
      transactions: recorded.transactions,
    });

    await expect(
      chapters.addChapter(author.id, { title: "Глава", bookId: book.id }),
    ).rejects.toThrow("сбой второй записи");

    const texts = textsOf(recorded.statements);
    expect(
      recorded.statements
        .filter((item) => item.text.includes(CHAPTER_INSERT))
        .every((item) => item.source === "transaction"),
    ).toBe(true);
    expect(texts.some((text) => text.includes(CHAPTER_INSERT))).toBe(true);
    expect(texts).toContain("begin");
    expect(texts).toContain("rollback");
    expect(texts).not.toContain("commit");
    // Как и для книг: реальный откат строки проверяется opt-in live-тестом,
    // потому что `pg-mem` не откатывает изменения.
  });
});
