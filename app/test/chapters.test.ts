import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NotFoundError, ValidationError } from "../src/domain/errors.js";
import type { Author, Chapter } from "../src/domain/types.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

describe("ChapterService", () => {
  let app: TestApp;
  let author: Author;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 300_001);
  });

  afterEach(async () => {
    await app.close();
  });

  async function addChapter(title: string, bookId?: string): Promise<Chapter> {
    const result =
      bookId === undefined
        ? await app.chapters.addChapter(author.id, { title })
        : await app.chapters.addChapter(author.id, { title, bookId });
    if (result.kind !== "created") {
      throw new Error(`глава не создана: ${result.kind}`);
    }
    return result.chapter;
  }

  /** Текст главы пишет диктовка (T-006+); в тесте структуры — прямым UPDATE. */
  async function setText(chapterId: string, text: string): Promise<void> {
    await app.database.pool.query("update chapters set text = $1 where id = $2", [
      text,
      chapterId,
    ]);
  }

  it("добавляет главу в активную книгу, ставит её в конец и делает активной", async () => {
    const book = await app.books.createBook(author.id, "Книга");

    const chapter = await addChapter("  Глава 1  ");

    expect(chapter.title).toBe("Глава 1");
    expect(chapter.bookId).toBe(book.id);
    expect(chapter.position).toBe(0);
    expect(chapter.text).toBe("");

    const stored = await app.repositories.chapters.getActiveChapterId(author.id, book.id);
    expect(stored).toBe(chapter.id);
    expect((await app.chapters.getActiveChapter(author.id))?.id).toBe(chapter.id);
  });

  it("нумерует главы по порядку и отдаёт структуру с объёмом каждой и итогом", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const first = await addChapter("Первая");
    const second = await addChapter("Вторая");
    const third = await addChapter("Третья");

    expect([first.position, second.position, third.position]).toEqual([0, 1, 2]);
    await setText(first.id, "Первая глава книги");
    await setText(third.id, "Раз два три четыре");

    const structure = await app.chapters.getStructure(author.id);

    expect(structure?.book.id).toBe(book.id);
    expect(structure?.chapters.map((item) => item.title)).toEqual([
      "Первая",
      "Вторая",
      "Третья",
    ]);
    expect(structure?.chapters.map((item) => item.position)).toEqual([0, 1, 2]);
    expect(structure?.chapters.map((item) => item.wordCount)).toEqual([3, 0, 4]);
    expect(structure?.totalWords).toBe(7);
    expect(structure?.activeChapterId).toBe(third.id);
  });

  it("без активной книги возвращает явный результат, а не исключение", async () => {
    await expect(app.chapters.addChapter(author.id, { title: "Глава" })).resolves.toEqual({
      kind: "no-active-book",
    });

    const chapters = await app.repositories.chapters.listByBook(author.id, "00000000-0000-0000-0000-000000000000");
    expect(chapters).toEqual([]);
  });

  it("добавляет главу в указанную книгу и отклоняет чужую", async () => {
    const other = await createAuthor(app, 300_002, "other");
    const myBook = await app.books.createBook(author.id, "Моя");
    const otherBook = await app.books.createBook(other.id, "Чужая");

    const chapter = await addChapter("Глава", myBook.id);
    expect(chapter.bookId).toBe(myBook.id);
    // Указанная книга не делает её активной у владельца.
    expect((await app.books.getActiveBook(author.id))?.id).toBe(myBook.id);

    await expect(
      app.chapters.addChapter(author.id, { title: "Кража", bookId: otherBook.id }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      app.chapters.addChapter(author.id, {
        title: "Кража",
        bookId: "00000000-0000-0000-0000-000000000000",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("переименовывает главу и отклоняет пустое название", async () => {
    await app.books.createBook(author.id, "Книга");
    const chapter = await addChapter("Старое");

    const renamed = await app.chapters.renameChapter(author.id, chapter.id, "  Новое  ");
    expect(renamed.title).toBe("Новое");
    expect((await app.chapters.getActiveChapter(author.id))?.title).toBe("Новое");

    await expect(app.chapters.renameChapter(author.id, chapter.id, "   ")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      app.chapters.renameChapter(author.id, "00000000-0000-0000-0000-000000000000", "Новое"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("переставляет главы и нормализует позиции без дублей", async () => {
    await app.books.createBook(author.id, "Книга");
    const first = await addChapter("Первая");
    const second = await addChapter("Вторая");
    const third = await addChapter("Третья");

    let order = await app.chapters.moveChapter(author.id, third.id, "up");
    expect(order.map((item) => item.title)).toEqual(["Первая", "Третья", "Вторая"]);
    expect(order.map((item) => item.position)).toEqual([0, 1, 2]);

    order = await app.chapters.moveChapter(author.id, first.id, "down");
    expect(order.map((item) => item.title)).toEqual(["Третья", "Первая", "Вторая"]);
    expect(order.map((item) => item.position)).toEqual([0, 1, 2]);

    const positions = await app.database.pool.query<{ position: number; n: number }>(
      "select position, count(*)::int as n from chapters where book_id = $1 group by position order by position",
      [second.bookId],
    );
    expect(positions.rows.map((row) => row.position)).toEqual([0, 1, 2]);
    expect(positions.rows.every((row) => row.n === 1)).toBe(true);

    const restarted = app.restart();
    const structure = await restarted.chapters.getStructure(author.id);
    expect(structure?.chapters.map((item) => item.title)).toEqual([
      "Третья",
      "Первая",
      "Вторая",
    ]);
  });

  it("на границе списка перестановка ничего не меняет и не падает", async () => {
    await app.books.createBook(author.id, "Книга");
    const first = await addChapter("Первая");
    const second = await addChapter("Вторая");

    expect((await app.chapters.moveChapter(author.id, first.id, "up")).map((i) => i.title)).toEqual([
      "Первая",
      "Вторая",
    ]);
    expect(
      (await app.chapters.moveChapter(author.id, second.id, "down")).map((i) => i.title),
    ).toEqual(["Первая", "Вторая"]);
  });

  it("выбирает активную главу в book_settings и переживает перезапуск", async () => {
    const firstBook = await app.books.createBook(author.id, "Первая книга");
    const firstChapter = await addChapter("Глава первой");
    const secondBook = await app.books.createBook(author.id, "Вторая книга");
    const secondChapter = await addChapter("Глава второй");

    // Активная глава хранится по книге: у каждой книги свой выбор.
    expect((await app.chapters.getActiveChapter(author.id))?.id).toBe(secondChapter.id);

    await app.books.switchActiveBook(author.id, firstBook.id);
    expect((await app.chapters.getActiveChapter(author.id))?.id).toBe(firstChapter.id);

    await app.chapters.setActiveChapter(author.id, secondChapter.id);
    const settings = await app.database.pool.query<{ active_chapter_id: string | null }>(
      "select active_chapter_id from book_settings where book_id = $1",
      [secondBook.id],
    );
    expect(settings.rows[0]?.active_chapter_id).toBe(secondChapter.id);

    // Выбор главы не переключает активную книгу: это отдельная операция.
    await app.books.switchActiveBook(author.id, secondBook.id);
    const restarted = app.restart();
    expect((await restarted.chapters.getActiveChapter(author.id))?.id).toBe(secondChapter.id);
    const structure = await restarted.chapters.getStructure(author.id, secondBook.id);
    expect(structure?.activeChapterId).toBe(secondChapter.id);
  });

  it("удаление активной главы сбрасывает выбор без падения", async () => {
    await app.books.createBook(author.id, "Книга");
    const first = await addChapter("Первая");

    await app.chapters.deleteChapter(author.id, first.id);

    expect(await app.chapters.getActiveChapter(author.id)).toBeNull();
    const structure = await app.chapters.getStructure(author.id);
    expect(structure?.chapters).toEqual([]);
    expect(structure?.activeChapterId).toBeNull();
    expect(structure?.totalWords).toBe(0);
  });

  it("удаление активной книги убирает её главы и сбрасывает структуру", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await addChapter("Первая");
    await addChapter("Вторая");

    await app.books.deleteBook(author.id, book.id);

    expect(await app.chapters.getStructure(author.id)).toBeNull();
    await expect(app.chapters.getStructure(author.id, book.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await app.repositories.chapters.listByBook(author.id, book.id)).toEqual([]);
  });

  it("пустая книга отдаёт пустую структуру, а не ошибку", async () => {
    const book = await app.books.createBook(author.id, "Пустая");

    expect(await app.chapters.getStructure(author.id)).toEqual({
      book: expect.objectContaining({ id: book.id }),
      activeChapterId: null,
      chapters: [],
      totalWords: 0,
    });
    expect(await app.chapters.getActiveChapter(author.id)).toBeNull();
  });

  it("getChapterContext отдаёт главу с полным текстом, книгу и активную главу книги", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    const first = await addChapter("Первая");
    const second = await addChapter("Вторая");
    const text = "Первый абзац.\n\nВторой абзац.";
    await setText(first.id, text);
    await app.chapters.setActiveChapter(author.id, second.id);

    const context = await app.chapters.getChapterContext(author.id, first.id);

    expect(context.chapter.id).toBe(first.id);
    expect(context.chapter.title).toBe("Первая");
    expect(context.chapter.position).toBe(0);
    // Текст главы отдаётся как есть: экран «Глава» показывает его целиком.
    expect(context.chapter.text).toBe(text);
    expect(context.book.id).toBe(book.id);
    expect(context.book.title).toBe("Книга");
    // Активная глава — этой книги, а не прочитанная глава.
    expect(context.activeChapterId).toBe(second.id);
  });

  it("getChapterContext на чужую и несуществующую главу бросает NotFoundError", async () => {
    const other = await createAuthor(app, 300_003, "other");
    const otherBook = await app.books.createBook(other.id, "Чужая книга");
    const created = await app.chapters.addChapter(other.id, {
      title: "Чужая глава",
      bookId: otherBook.id,
    });
    if (created.kind !== "created") {
      throw new Error("глава не создана");
    }

    await expect(
      app.chapters.getChapterContext(author.id, created.chapter.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      app.chapters.getChapterContext(author.id, "00000000-0000-0000-0000-000000000000"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("изоляция: автор B не видит и не меняет книги и главы автора A", async () => {
    const other = await createAuthor(app, 300_009, "other");
    const book = await app.books.createBook(author.id, "Книга A");
    const chapter = await addChapter("Глава A");

    // Через сервисы B получает NotFound на прямые вызовы по UUID.
    await expect(app.chapters.getStructure(other.id, book.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.chapters.renameChapter(other.id, chapter.id, "Взлом")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.chapters.setActiveChapter(other.id, chapter.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.chapters.getChapterContext(other.id, chapter.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.chapters.deleteChapter(other.id, chapter.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.chapters.moveChapter(other.id, chapter.id, "up")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      app.chapters.addChapter(other.id, { title: "Кража", bookId: book.id }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(app.chapters.addChapter(other.id, { title: "Без книги" })).resolves.toEqual({
      kind: "no-active-book",
    });

    // Прямые вызовы репозитория по UUID тоже не находят чужое.
    expect(await app.repositories.chapters.findById(other.id, chapter.id)).toBeNull();
    expect(await app.repositories.chapters.listByBook(other.id, book.id)).toEqual([]);
    expect(await app.repositories.chapters.getActiveChapterId(other.id, book.id)).toBeNull();
    expect(await app.repositories.chapters.rename(other.id, chapter.id, "Взлом")).toBeNull();
    expect(
      await app.transactions.transaction((tx) =>
        app.repositories.chapters.delete(other.id, chapter.id, tx),
      ),
    ).toBe(false);
    expect(
      await app.repositories.chapters.setActiveChapterId(other.id, book.id, chapter.id),
    ).toBe(false);
    expect(
      await app.transactions.transaction((tx) =>
        app.repositories.chapters.reorder(other.id, book.id, [chapter.id], tx),
      ),
    ).toBeNull();

    // Данные владельца не изменились.
    const structure = await app.chapters.getStructure(author.id);
    expect(structure?.chapters.map((item) => item.title)).toEqual(["Глава A"]);
    expect(structure?.activeChapterId).toBe(chapter.id);
  });
});
