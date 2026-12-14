import { chmod, mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MARKDOWN_MIME_TYPE,
  markdownFileName,
  renderBookMarkdown,
  renderChapterMarkdown,
  sanitizeHeading,
  transliterateToSlug,
  type RenderableChapter,
} from "../src/adapters/export/markdown.js";
import {
  createFileExportStorage,
  EXPORT_DIR_MODE,
  EXPORT_FILE_MODE,
  type ExportStorageFs,
} from "../src/adapters/export/store.js";
import { NotFoundError, ValidationError } from "../src/domain/errors.js";
import { summarizeExport } from "../src/domain/export.js";
import type { ExportFormat } from "../src/adapters/export/renderers.js";
import type { Author, Book, Chapter } from "../src/domain/types.js";
import { createExportService, type ExportService } from "../src/services/export.js";
import {
  createFakeMessagingPort,
  createSilentLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const FIXED_NOW = new Date("2026-02-14T23:30:00.000Z");
const DATE = "2026-02-14";
const CHAT_ID = 777;

function decode(data: Uint8Array): string {
  return new TextDecoder("utf-8").decode(data);
}

function chapterInput(title: string, position: number, text: string): RenderableChapter {
  return { title, position, text };
}

describe("Markdown-рендерер экспорта", () => {
  it("собирает книгу из заголовков и текста в порядке position", () => {
    const markdown = renderBookMarkdown("Моя книга", [
      chapterInput("Вторая", 1, "Второй текст."),
      chapterInput("Первая", 0, "Первый текст."),
    ]);

    expect(markdown).toBe(
      [
        "# Моя книга",
        "## Первая",
        "Первый текст.",
        "## Вторая",
        "Второй текст.",
      ].join("\n\n") + "\n",
    );
  });

  it("экспортирует одну главу заголовком верхнего уровня", () => {
    expect(renderChapterMarkdown(chapterInput("Глава 1", 0, "Вступление."))).toBe(
      "# Глава 1\n\nВступление.\n",
    );
    expect(renderChapterMarkdown(chapterInput("Пустая", 0, ""))).toBe("# Пустая\n");
  });

  it("чистит переводы строк в заголовках, чтобы не ломать структуру", () => {
    expect(sanitizeHeading("  Глава\nвторая  ")).toBe("Глава вторая");
    expect(sanitizeHeading("Книга\r\n# подделка")).toBe("Книга # подделка");
    expect(sanitizeHeading("\n\t ")).toBe("Без названия");

    const markdown = renderBookMarkdown("Книга\n# подделка", [
      chapterInput("Глава\r\n## подделка", 0, "Текст."),
    ]);
    expect(markdown).toBe("# Книга # подделка\n\n## Глава ## подделка\n\nТекст.\n");
    expect(markdown.split("\n").filter((line) => line.startsWith("## "))).toEqual([
      "## Глава ## подделка",
    ]);
  });

  it("делает слаг и имя файла по слагу с датой", () => {
    expect(transliterateToSlug("Моя книга: черновик")).toBe("moya-kniga-chernovik");
    expect(transliterateToSlug("  ")).toBe("");
    expect(markdownFileName("Моя книга", FIXED_NOW, "book")).toBe(
      `moya-kniga-${DATE}.md`,
    );
    expect(markdownFileName("Глава 1", FIXED_NOW, "chapter")).toBe(`glava-1-${DATE}.md`);
    expect(markdownFileName("!!!", FIXED_NOW, "book")).toBe(`book-${DATE}.md`);
  });
});

describe("хранилище временных файлов экспорта", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "sofia-export-store-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("пишет файл 0600 в каталог 0700 и повторно удаляет без ошибки", async () => {
    await chmod(directory, 0o755);
    const storage = createFileExportStorage(directory);

    const stored = await storage.save({
      data: new TextEncoder().encode("# Книга\n"),
      extension: "md",
    });

    expect((await stat(directory)).mode & 0o777).toBe(EXPORT_DIR_MODE);
    expect((await stat(stored.path)).mode & 0o777).toBe(EXPORT_FILE_MODE);
    expect(stored.path.endsWith(".md")).toBe(true);
    await storage.remove(stored.path);
    await expect(readdir(directory)).resolves.toEqual([]);
    // Повторное удаление — не ошибка: очистка должна быть идемпотентной.
    await expect(storage.remove(stored.path)).resolves.toBeUndefined();
  });

  it("при сбое chmod удаляет уже созданный файл, а не оставляет мусор", async () => {
    const fsOps: ExportStorageFs = {
      mkdir,
      writeFile,
      unlink,
      chmod: async (path, mode) => {
        if (String(path).endsWith(".md")) {
          throw new Error("chmod failed");
        }
        await chmod(path, mode);
      },
    };

    await expect(
      createFileExportStorage(directory, fsOps).save({
        data: new TextEncoder().encode("# Книга\n"),
        extension: "md",
      }),
    ).rejects.toThrow("chmod failed");
    await expect(readdir(directory)).resolves.toEqual([]);
  });
});

describe("ExportService (T-012)", () => {
  let app: TestApp;
  let author: Author;
  let messaging: FakeMessagingPort;
  let directory: string;
  let service: ExportService;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 600_001);
    messaging = createFakeMessagingPort();
    directory = await mkdtemp(join(tmpdir(), "sofia-export-"));
    service = createExportService({
      books: app.repositories.books,
      chapters: app.repositories.chapters,
      storage: createFileExportStorage(directory),
      messaging,
      logger: createSilentLogger(),
      now: () => FIXED_NOW,
    });
  });

  afterEach(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function createBookWithChapters(
    title: string,
    items: readonly { title: string; text: string }[],
  ): Promise<{ book: Book; chapters: Chapter[] }> {
    const book = await app.books.createBook(author.id, title);
    const chapters: Chapter[] = [];
    for (const item of items) {
      const result = await app.chapters.addChapter(author.id, {
        title: item.title,
        bookId: book.id,
      });
      if (result.kind !== "created") {
        throw new Error(`глава не создана: ${result.kind}`);
      }
      await app.database.pool.query("update chapters set text = $1 where id = $2", [
        item.text,
        result.chapter.id,
      ]);
      chapters.push({ ...result.chapter, text: item.text });
    }
    return { book, chapters };
  }

  it("отдаёт всю книгу, отправляет UTF-8 документ и очищает временный каталог", async () => {
    const { book, chapters } = await createBookWithChapters("Моя книга", [
      { title: "Глава 1", text: "Первый текст." },
      { title: "Глава 2", text: "Второй текст." },
      { title: "Глава 3", text: "Третий текст." },
    ]);
    // Порядок в БД переставлен: экспорт обязан читать position, а не порядок создания.
    const [first, second, third] = chapters;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("тестовые главы не созданы");
    }
    // Позиции переписываются через репозиторий: прямой update по одной строке
    // упирался бы в уникальный индекс `(book_id, position)` (T-033).
    const reordered = await app.transactions.transaction((tx) =>
      app.repositories.chapters.reorder(
        author.id,
        book.id,
        [third.id, first.id, second.id],
        tx,
      ),
    );
    expect(reordered?.map((chapter) => chapter.id)).toEqual([third.id, first.id, second.id]);

    // Пока идёт отправка, временный файл существует ровно один — и это UUID.md,
    // а не публичное имя документа.
    const tempEntriesDuringSend: string[][] = [];
    const send = messaging.sendDocument.bind(messaging);
    messaging.sendDocument = async (chatId, document) => {
      tempEntriesDuringSend.push(await readdir(directory));
      await send(chatId, document);
    };

    const result = await service.exportBook(author.id, CHAT_ID, book.id);

    const expected = [
      "# Моя книга",
      "## Глава 3",
      "Третий текст.",
      "## Глава 1",
      "Первый текст.",
      "## Глава 2",
      "Второй текст.",
    ].join("\n\n") + "\n";
    expect(result).toEqual({
      kind: "sent",
      format: "markdown",
      filename: `moya-kniga-${DATE}.md`,
      mimeType: MARKDOWN_MIME_TYPE,
      data: new TextEncoder().encode(expected),
    });

    expect(messaging.documents).toHaveLength(1);
    const sent = messaging.documents[0];
    expect(sent?.chatId).toBe(CHAT_ID);
    expect(sent?.document.filename).toBe(`moya-kniga-${DATE}.md`);
    expect(sent?.document.mimeType).toBe(MARKDOWN_MIME_TYPE);
    // Ровно тот же UTF-8, что и рендер: кириллица не искажается.
    expect(decode(sent?.document.data ?? new Uint8Array())).toBe(expected);

    expect(tempEntriesDuringSend).toHaveLength(1);
    expect(tempEntriesDuringSend[0]).toHaveLength(1);
    expect(tempEntriesDuringSend[0]?.[0]).toMatch(/^[0-9a-f-]{36}\.md$/);
    // После отправки в каталоге не остаётся мусора.
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("экспортирует одну главу без остальных глав книги", async () => {
    const { chapters } = await createBookWithChapters("Книга", [
      { title: "Глава 1", text: "Вступление." },
      { title: "Глава 2", text: "Продолжение." },
    ]);
    const target = chapters[1];
    if (target === undefined) {
      throw new Error("тестовая глава не создана");
    }

    const result = await service.exportChapter(author.id, CHAT_ID, target.id);

    expect(result).toEqual({
      kind: "sent",
      format: "markdown",
      filename: `glava-2-${DATE}.md`,
      mimeType: MARKDOWN_MIME_TYPE,
      data: new TextEncoder().encode("# Глава 2\n\nПродолжение.\n"),
    });
    const sent = messaging.documents[0];
    expect(sent?.document.filename).toBe(`glava-2-${DATE}.md`);
    expect(decode(sent?.document.data ?? new Uint8Array())).toBe(
      "# Глава 2\n\nПродолжение.\n",
    );
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("удаляет временный файл, если отправка не удалась", async () => {
    const { book } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Текст." },
    ]);
    messaging.sendDocument = async () => {
      throw new Error("Telegram недоступен");
    };

    await expect(service.exportBook(author.id, CHAT_ID, book.id)).rejects.toThrow(
      "Telegram недоступен",
    );

    expect(messaging.documents).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("пустую книгу отдаёт сообщением, без пустого файла и без сообщения в чат", async () => {
    const book = await app.books.createBook(author.id, "Пустая книга");

    const result = await service.exportBook(author.id, CHAT_ID, book.id);

    expect(result).toEqual({
      kind: "empty-book",
      bookTitle: "Пустая книга",
      message: expect.stringContaining("нет глав"),
    });
    // Сервис не пишет в чат: сообщение покажет вызывающая сторона (бот или TMA).
    expect(messaging.sent).toHaveLength(0);
    expect(messaging.documents).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("не отдаёт книгу или главу другого автора", async () => {
    const other = await createAuthor(app, 600_002);
    const { book, chapters } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Секретный текст." },
    ]);
    const chapter = chapters[0];
    if (chapter === undefined) {
      throw new Error("тестовая глава не создана");
    }

    await expect(service.exportBook(other.id, CHAT_ID, book.id)).rejects.toMatchObject({
      resource: "book",
    });
    await expect(
      service.exportChapter(other.id, CHAT_ID, chapter.id),
    ).rejects.toMatchObject({ resource: "chapter" });
    await expect(
      service.exportBook(author.id, CHAT_ID, "00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("неизвестный формат из callback не доходит до реестра рендереров", async () => {
    const { book } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Текст." },
    ]);

    // Формат приходит из недоверенного callback (T-014): неизвестное значение —
    // ошибка валидации, а не undefined-рендерер и невнятный TypeError.
    await expect(
      service.exportBook(author.id, CHAT_ID, book.id, "pdf" as ExportFormat),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("неизвестный формат пустой книги — ValidationError, а не empty-book", async () => {
    const book = await app.books.createBook(author.id, "Пустая книга");

    // Формат проверяется до ветки «нет глав»: контракт сервиса не зависит от
    // содержимого книги, иначе ошибка запроса маскировалась бы пустым ответом.
    await expect(
      service.exportBook(author.id, CHAT_ID, book.id, "pdf" as ExportFormat),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("summary для HTTP не содержит байтов файла", async () => {
    const { book } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Текст." },
    ]);

    const result = await service.exportBook(author.id, CHAT_ID, book.id);
    const summary = summarizeExport(result);

    // HTTP-слой получает только имя, формат и MIME: содержимое остаётся в сервисе.
    expect(summary).toEqual({
      kind: "sent",
      format: "markdown",
      filename: `kniga-${DATE}.md`,
      mimeType: MARKDOWN_MIME_TYPE,
    });
    expect(summary).not.toHaveProperty("data");
  });
});
