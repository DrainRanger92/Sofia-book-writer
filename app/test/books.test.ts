import { randomUUID } from "node:crypto";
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

  it("переименовывает книгу: обновляет title/updated_at, не трогая главы, активную книгу/главу и черновики", async () => {
    const first = await app.books.createBook(author.id, "Первая");
    const second = await app.books.createBook(author.id, "Вторая");
    const added = await app.chapters.addChapter(author.id, {
      title: "Глава",
      bookId: first.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    const chapter = added.chapter;
    await app.chapters.setActiveChapter(author.id, chapter.id);
    const draft = await app.repositories.dictationTexts.create(author.id, {
      rawText: "Текст черновика",
      targetBookId: first.id,
      targetChapterId: chapter.id,
      createdAt: new Date("2026-12-12T10:00:00.000Z"),
    });
    // Отодвигаем updated_at, чтобы увидеть фактическое обновление метки.
    await app.database.pool.query(
      "update books set updated_at = now() - interval '1 minute' where id = $1",
      [first.id],
    );
    const before = await app.repositories.books.findById(author.id, first.id);
    if (before === null) {
      throw new Error("книга не найдена");
    }

    const renamed = await app.books.renameBook(author.id, first.id, "  Новое\nназвание  ");

    expect(renamed.id).toBe(first.id);
    expect(renamed.title).toBe("Новое название");
    expect(renamed.createdAt).toEqual(first.createdAt);
    expect(renamed.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(
      (await app.books.listBooks(author.id)).books.map((book) => [
        book.id,
        book.title,
      ]),
    ).toEqual([
      [first.id, "Новое название"],
      [second.id, "Вторая"],
    ]);
    // Активная книга — вторая (её сделало активной создание) — не сменилась.
    expect((await app.books.getActiveBook(author.id))?.id).toBe(second.id);
    // Глава, активная глава книги и черновик не изменились.
    expect(
      await app.repositories.chapters.findById(author.id, chapter.id),
    ).toEqual(chapter);
    expect(
      await app.repositories.chapters.getActiveChapterId(author.id, first.id),
    ).toBe(chapter.id);
    expect(
      await app.repositories.dictationTexts.findById(author.id, draft.id),
    ).toEqual(draft);
  });

  it("повтор переименования с тем же названием идемпотентен", async () => {
    const book = await app.books.createBook(author.id, "Исходное");
    const first = await app.books.renameBook(author.id, book.id, "Новое");
    const repeated = await app.books.renameBook(author.id, book.id, "  Новое  ");

    expect(repeated.id).toBe(first.id);
    expect(repeated.title).toBe("Новое");
    const list = await app.books.listBooks(author.id);
    expect(list.books.map((item) => [item.id, item.title])).toEqual([
      [book.id, "Новое"],
    ]);
    expect(list.activeBookId).toBe(book.id);
    const rows = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from books where owner_id = $1",
      [author.id],
    );
    expect(rows.rows[0]?.n).toBe(1);
  });

  it("renameBook отклоняет пустое, пробельное и длинное название, не меняя книгу", async () => {
    const book = await app.books.createBook(author.id, "Исходное");
    for (const title of ["", "   ", " \n\t ", "x".repeat(201)]) {
      await expect(
        app.books.renameBook(author.id, book.id, title),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    const unchanged = await app.repositories.books.findById(author.id, book.id);
    expect(unchanged).toEqual(book);

    const long = await app.books.renameBook(author.id, book.id, "x".repeat(200));
    expect(long.title).toHaveLength(200);
  });

  it("renameBook изолирован по владельцу: чужая/несуществующая книга даёт NotFoundError", async () => {
    const other = await createAuthor(app, 200_003, "other");
    const book = await app.books.createBook(author.id, "Книга A");
    const otherBook = await app.books.createBook(other.id, "Книга B");
    const beforeA = await app.repositories.books.findById(author.id, book.id);
    const beforeB = await app.repositories.books.findById(other.id, otherBook.id);

    await expect(
      app.books.renameBook(other.id, book.id, "Чужое название"),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      app.books.renameBook(other.id, randomUUID(), "Нет книги"),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Прямой вызов репозитория тоже не находит чужую/несуществующую книгу.
    expect(
      await app.repositories.books.updateTitle(other.id, book.id, "Чужое"),
    ).toBeNull();
    expect(
      await app.repositories.books.updateTitle(other.id, randomUUID(), "Нет"),
    ).toBeNull();

    expect(await app.repositories.books.findById(author.id, book.id)).toEqual(beforeA);
    expect(await app.repositories.books.findById(other.id, otherBook.id)).toEqual(
      beforeB,
    );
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
