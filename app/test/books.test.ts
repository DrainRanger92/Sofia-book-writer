import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NotFoundError, ValidationError } from "../src/domain/errors.js";
import type { Author } from "../src/domain/types.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

describe("BookService", () => {
  let app: TestApp;
  let author: Author;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 200_001);
  });

  afterEach(async () => {
    await app.close();
  });

  it("создаёт книгу, обрезает название и делает её активной", async () => {
    const book = await app.books.createBook(author.id, "  Моя книга  ");

    expect(book.title).toBe("Моя книга");
    expect(book.ownerId).toBe(author.id);

    const list = await app.books.listBooks(author.id);
    expect(list.books.map((item) => item.id)).toEqual([book.id]);
    expect(list.activeBookId).toBe(book.id);

    const active = await app.books.getActiveBook(author.id);
    expect(active?.id).toBe(book.id);
  });

  it("возвращает книги автора в порядке создания", async () => {
    const first = await app.books.createBook(author.id, "Первая");
    // В pg-mem `now()` имеет точность до миллисекунд: разносим время создания,
    // чтобы порядок в списке проверялся детерминированно, как в Postgres.
    await app.database.pool.query(
      "update books set created_at = now() - interval '1 minute' where id = $1",
      [first.id],
    );
    const second = await app.books.createBook(author.id, "Вторая");

    const list = await app.books.listBooks(author.id);
    expect(list.books.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(list.activeBookId).toBe(second.id);
  });

  it("переключает активную книгу", async () => {
    const first = await app.books.createBook(author.id, "Первая");
    await app.books.createBook(author.id, "Вторая");

    const switched = await app.books.switchActiveBook(author.id, first.id);

    expect(switched.id).toBe(first.id);
    expect((await app.books.getActiveBook(author.id))?.id).toBe(first.id);
    expect((await app.books.listBooks(author.id)).activeBookId).toBe(first.id);
  });

  it("сохраняет активную книгу в author_settings и переживает перезапуск", async () => {
    const first = await app.books.createBook(author.id, "Первая");
    await app.books.createBook(author.id, "Вторая");
    await app.books.switchActiveBook(author.id, first.id);

    const settings = await app.database.pool.query<{ active_book_id: string | null }>(
      "select active_book_id from author_settings where author_id = $1",
      [author.id],
    );
    expect(settings.rows[0]?.active_book_id).toBe(first.id);

    const restarted = app.restart();
    expect((await restarted.books.getActiveBook(author.id))?.id).toBe(first.id);
    expect((await restarted.books.listBooks(author.id)).activeBookId).toBe(first.id);
  });

  it("пустые состояния возвращает явно: нет книг и нет активной книги", async () => {
    expect(await app.books.listBooks(author.id)).toEqual({ books: [], activeBookId: null });
    expect(await app.books.getActiveBook(author.id)).toBeNull();
    expect(await app.chapters.getStructure(author.id)).toBeNull();
  });

  it("удаление активной книги сбрасывает выбор без падения", async () => {
    const book = await app.books.createBook(author.id, "Книга");
    await app.chapters.addChapter(author.id, { title: "Глава" });

    await app.books.deleteBook(author.id, book.id);

    expect(await app.books.getActiveBook(author.id)).toBeNull();
    expect(await app.books.listBooks(author.id)).toEqual({ books: [], activeBookId: null });
    expect(await app.chapters.getActiveChapter(author.id)).toBeNull();
    expect(await app.chapters.getStructure(author.id)).toBeNull();
  });

  it("изоляция: автор B не может переключить, удалить или прочитать книгу A", async () => {
    const other = await createAuthor(app, 200_002, "other");
    const book = await app.books.createBook(author.id, "Книга A");

    await expect(app.books.switchActiveBook(other.id, book.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(app.books.deleteBook(other.id, book.id)).rejects.toBeInstanceOf(NotFoundError);

    expect(await app.books.listBooks(other.id)).toEqual({ books: [], activeBookId: null });
    expect(await app.books.getActiveBook(other.id)).toBeNull();

    // Прямой вызов репозитория по UUID тоже не находит чужую книгу.
    expect(await app.repositories.books.findById(other.id, book.id)).toBeNull();
    expect(await app.repositories.books.delete(other.id, book.id)).toBe(false);
    expect(await app.repositories.books.setActiveBookId(other.id, book.id)).toBe(false);

    // Данные владельца не изменились.
    expect((await app.books.getActiveBook(author.id))?.id).toBe(book.id);
    expect(await app.books.listBooks(author.id)).toMatchObject({ activeBookId: book.id });
  });

  it("отклоняет пустое и слишком длинное название", async () => {
    for (const title of ["", "   ", "x".repeat(201)]) {
      await expect(app.books.createBook(author.id, title)).rejects.toBeInstanceOf(ValidationError);
    }
    expect((await app.books.listBooks(author.id)).books).toEqual([]);

    const book = await app.books.createBook(author.id, "x".repeat(200));
    expect(book.title).toHaveLength(200);
  });
});
