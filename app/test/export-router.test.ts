/**
 * Меню экспорта (T-014): `/export` → книга → вся книга/глава → Markdown/DOCX.
 *
 * Тесты проходят весь путь через роутер и настоящий `ExportService` поверх
 * `pg-mem`, временного каталога и фейкового `MessagingPort`: сети, токенов и
 * живого Postgres не нужно. Проверяются оба формата для книги и главы, отмена
 * на каждом шаге, изоляция по владельцу и подделанные callback-данные.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCX_MIME_TYPE } from "../src/adapters/export/docx.js";
import { MARKDOWN_MIME_TYPE } from "../src/adapters/export/markdown.js";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import {
  EXPORT_CANCEL,
  MENU_BOOKS,
  MENU_EXPORT,
  exportBookCallback,
  exportChapterCallback,
  exportChapterListCallback,
  exportFormatCallback,
  exportWholeBookCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  BOOK_NOT_FOUND,
  CHAPTER_NOT_FOUND,
  EXPORT_CANCELLED,
  EXPORT_CHOOSE_BOOK,
  exportChooseChapterText,
  exportChooseFormatText,
  exportChooseScopeText,
} from "../src/adapters/telegram/texts.js";
import type { Author, AuthorProfile, IncomingEvent } from "../src/domain/types.js";
import { createExportService } from "../src/services/export.js";
import { createRouter, type Router } from "../src/services/router.js";
import { createTestDictation } from "./helpers/dictation.js";
import { createFakeEditService } from "./helpers/edits.js";
import {
  createFakeMessagingPort,
  createSilentLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";
import { docxParagraphs, readZipText } from "./helpers/zip.js";

const FIXED_NOW = new Date("2026-02-14T23:30:00.000Z");
const DATE = "2026-02-14";
const CHAT_ID = 950_001;

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function textEvent(author: AuthorProfile, text: string): IncomingEvent {
  return { author, chatId: CHAT_ID, text, voice: null, callback: null };
}

function callbackEvent(
  author: AuthorProfile,
  data: string,
  callbackId = "export-callback",
): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: null,
    callback: { id: callbackId, data, messageId: 42 },
  };
}

function keyboardData(keyboard: FakeMessagingPort["sent"][number]["keyboard"]): string[] {
  return (keyboard ?? []).flat().map((button) => button.data);
}

function keyboardTitles(
  keyboard: FakeMessagingPort["sent"][number]["keyboard"],
): string[] {
  return (keyboard ?? []).flat().map((button) => button.text);
}

function decode(data: Uint8Array): string {
  return new TextDecoder("utf-8").decode(data);
}

describe("router: меню экспорта (T-014)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let directory: string;
  let router: Router;

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    directory = await mkdtemp(join(tmpdir(), "sofia-export-menu-"));
    router = createRouter({
      authors: app.authors,
      books: app.books,
      chapters: app.chapters,
      dictation: createTestDictation({
        app,
        messaging,
        logger: createSilentLogger(),
      }).service,
      edits: createFakeEditService(),
      exporter: createExportService({
        books: app.repositories.books,
        chapters: app.repositories.chapters,
        storage: createFileExportStorage(directory),
        messaging,
        logger: createSilentLogger(),
        now: () => FIXED_NOW,
      }),
      messaging,
      logger: createSilentLogger(),
    });
  });

  afterEach(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  interface SeededBook {
    bookId: string;
    chapterIds: string[];
  }

  /** Создаёт книгу с главами и текстами; активная книга при этом не важна. */
  async function seedBook(
    author: Author,
    title: string,
    chapters: readonly { title: string; text: string }[],
  ): Promise<SeededBook> {
    const book = await app.books.createBook(author.id, title);
    const chapterIds: string[] = [];
    for (const chapter of chapters) {
      const result = await app.chapters.addChapter(author.id, {
        title: chapter.title,
        bookId: book.id,
      });
      if (result.kind !== "created") {
        throw new Error(`глава не создана: ${result.kind}`);
      }
      await app.database.pool.query("update chapters set text = $1 where id = $2", [
        chapter.text,
        result.chapter.id,
      ]);
      chapterIds.push(result.chapter.id);
    }
    return { bookId: book.id, chapterIds };
  }

  async function clearActiveSelection(author: Author): Promise<void> {
    await app.database.pool.query(
      "update author_settings set active_book_id = null where author_id = $1",
      [author.id],
    );
  }

  async function chapterText(chapterId: string): Promise<string> {
    const rows = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return rows.rows[0]?.text ?? "";
  }

  async function openExportMenu(author: Author): Promise<void> {
    await router.handle(textEvent(profileOf(author), "/export"));
  }

  it("показывает только книги владельца и не требует активной книги", async () => {
    const author = await createAuthor(app, 950_100);
    const other = await createAuthor(app, 950_101);
    const first = await seedBook(author, "Моя книга", [
      { title: "Глава 1", text: "Текст." },
    ]);
    await seedBook(author, "Вторая книга", []);
    const foreign = await seedBook(other, "Чужая книга", [
      { title: "Секретная глава", text: "Чужой текст." },
    ]);
    // Активной книги и главы нет: меню строится по владельцу, а не по выбору.
    await clearActiveSelection(author);

    await openExportMenu(author);

    const message = messaging.lastMessage();
    expect(message?.text).toBe(EXPORT_CHOOSE_BOOK);
    const data = keyboardData(message?.keyboard);
    expect(data).toContain(exportBookCallback(first.bookId));
    expect(data).toContain(EXPORT_CANCEL);
    expect(data).not.toContain(exportBookCallback(foreign.bookId));
    const titles = keyboardTitles(message?.keyboard);
    expect(titles).toContain("Моя книга");
    expect(titles).toContain("Вторая книга");
    expect(titles).not.toContain("Чужая книга");
    // Кнопка главного меню открывает то же меню.
    await router.handle(callbackEvent(profileOf(author), MENU_EXPORT));
    expect(messaging.lastMessage()?.text).toBe(EXPORT_CHOOSE_BOOK);
  });

  it("без книг подсказывает создать первую и не показывает клавиатуру выбора", async () => {
    const author = await createAuthor(app, 950_102);

    await openExportMenu(author);

    const message = messaging.lastMessage();
    expect(message?.text).toContain("нет книг");
    expect(keyboardData(message?.keyboard)).not.toContain(EXPORT_CANCEL);
  });

  it("проводит всю книгу в Markdown: шаги меню и актуальный текст", async () => {
    const author = await createAuthor(app, 950_103);
    const seeded = await seedBook(author, "Моя книга", [
      { title: "Глава 1", text: "Первый текст." },
      { title: "Глава 2", text: "Черновой текст." },
    ]);

    // Активная книга — другая: экспорт не зависит от активного выбора.
    await seedBook(author, "Вторая книга", [{ title: "Другая", text: "Другое." }]);
    await clearActiveSelection(author);

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(seeded.bookId), "cb-book"),
    );
    expect(messaging.lastMessage()?.text).toBe(exportChooseScopeText("Моя книга"));
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toEqual(
      expect.arrayContaining([
        exportWholeBookCallback(seeded.bookId),
        exportChapterListCallback(seeded.bookId),
        EXPORT_CANCEL,
      ]),
    );

    await router.handle(
      callbackEvent(
        profileOf(author),
        exportWholeBookCallback(seeded.bookId),
        "cb-whole",
      ),
    );
    expect(messaging.lastMessage()?.text).toBe(
      exportChooseFormatText("Моя книга", "book"),
    );
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toEqual(
      expect.arrayContaining([
        exportFormatCallback("book", seeded.bookId, "markdown"),
        exportFormatCallback("book", seeded.bookId, "docx"),
        EXPORT_CANCEL,
      ]),
    );

    // Текст главы изменился после создания: экспорт берёт актуальное содержимое.
    const secondChapter = seeded.chapterIds[1];
    if (secondChapter === undefined) {
      throw new Error("тестовая глава не создана");
    }
    await app.database.pool.query("update chapters set text = $1 where id = $2", [
      "Исправленный текст.",
      secondChapter,
    ]);

    await router.handle(
      callbackEvent(
        profileOf(author),
        exportFormatCallback("book", seeded.bookId, "markdown"),
        "cb-format",
      ),
    );

    expect(messaging.documents).toHaveLength(1);
    const document = messaging.documents[0]?.document;
    expect(document?.filename).toBe(`moya-kniga-${DATE}.md`);
    expect(document?.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(decode(document?.data ?? new Uint8Array())).toBe(
      ["# Моя книга", "## Глава 1", "Первый текст.", "## Глава 2", "Исправленный текст."].join(
        "\n\n",
      ) + "\n",
    );
    // Временный файл удалён после отправки.
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("проводит всю книгу в DOCX и отправляет OOXML-архив", async () => {
    const author = await createAuthor(app, 950_104);
    const seeded = await seedBook(author, "Моя книга", [
      { title: "Глава 1", text: "Первый текст." },
      { title: "Глава 2", text: "Второй текст." },
    ]);

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(seeded.bookId), "cb-book"),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportWholeBookCallback(seeded.bookId),
        "cb-whole",
      ),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportFormatCallback("book", seeded.bookId, "docx"),
        "cb-docx",
      ),
    );

    expect(messaging.documents).toHaveLength(1);
    const document = messaging.documents[0]?.document;
    expect(document?.filename).toBe(`moya-kniga-${DATE}.docx`);
    expect(document?.mimeType).toBe(DOCX_MIME_TYPE);
    const paragraphs = docxParagraphs(
      readZipText(document?.data ?? new Uint8Array(), "word/document.xml"),
    );
    expect(paragraphs).toContainEqual({ style: "Heading1", text: "Моя книга" });
    expect(paragraphs).toContainEqual({ style: "Heading2", text: "Глава 1" });
    expect(paragraphs).toContainEqual({ style: "Heading2", text: "Глава 2" });
    expect(paragraphs.map((paragraph) => paragraph.text)).toEqual(
      expect.arrayContaining(["Первый текст.", "Второй текст."]),
    );
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("для главы показывает только главы выбранной книги и отправляет Markdown", async () => {
    const author = await createAuthor(app, 950_105);
    const target = await seedBook(author, "Книга", [
      { title: "Глава 1", text: "Текст первой." },
      { title: "Глава 2", text: "Текст второй." },
    ]);
    const otherBook = await seedBook(author, "Другая книга", [
      { title: "Чужая глава", text: "Чужой текст." },
    ]);

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(target.bookId), "cb-book"),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportChapterListCallback(target.bookId),
        "cb-chapters",
      ),
    );

    expect(messaging.lastMessage()?.text).toBe(exportChooseChapterText("Книга"));
    const data = keyboardData(messaging.lastMessage()?.keyboard);
    for (const chapterId of target.chapterIds) {
      expect(data).toContain(exportChapterCallback(chapterId));
    }
    const otherChapterId = otherBook.chapterIds[0];
    if (otherChapterId === undefined) {
      throw new Error("тестовая глава другой книги не создана");
    }
    expect(data).not.toContain(exportChapterCallback(otherChapterId));
    expect(data).toContain(EXPORT_CANCEL);

    const firstChapter = target.chapterIds[0];
    if (firstChapter === undefined) {
      throw new Error("тестовая глава не создана");
    }
    await router.handle(
      callbackEvent(profileOf(author), exportChapterCallback(firstChapter), "cb-chapter"),
    );
    expect(messaging.lastMessage()?.text).toBe(
      exportChooseFormatText("Глава 1", "chapter"),
    );
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toEqual(
      expect.arrayContaining([
        exportFormatCallback("chapter", firstChapter, "markdown"),
        exportFormatCallback("chapter", firstChapter, "docx"),
        EXPORT_CANCEL,
      ]),
    );

    await router.handle(
      callbackEvent(
        profileOf(author),
        exportFormatCallback("chapter", firstChapter, "markdown"),
        "cb-format",
      ),
    );

    expect(messaging.documents).toHaveLength(1);
    const document = messaging.documents[0]?.document;
    expect(document?.filename).toBe(`glava-1-${DATE}.md`);
    expect(document?.mimeType).toBe(MARKDOWN_MIME_TYPE);
    const markdown = decode(document?.data ?? new Uint8Array());
    expect(markdown).toBe("# Глава 1\n\nТекст первой.\n");
    // Другие главы книги в файл не попадают.
    expect(markdown).not.toContain("Текст второй.");
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("проводит одну главу в DOCX без остальных глав книги", async () => {
    const author = await createAuthor(app, 950_106);
    const seeded = await seedBook(author, "Книга", [
      { title: "Первая", text: "Текст первой." },
      { title: "Вторая", text: "Текст второй." },
    ]);
    const secondChapter = seeded.chapterIds[1];
    if (secondChapter === undefined) {
      throw new Error("тестовая глава не создана");
    }

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(seeded.bookId), "cb-book"),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportChapterListCallback(seeded.bookId),
        "cb-chapters",
      ),
    );
    await router.handle(
      callbackEvent(profileOf(author), exportChapterCallback(secondChapter), "cb-chapter"),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportFormatCallback("chapter", secondChapter, "docx"),
        "cb-docx",
      ),
    );

    expect(messaging.documents).toHaveLength(1);
    const document = messaging.documents[0]?.document;
    expect(document?.filename).toBe(`vtoraya-${DATE}.docx`);
    expect(document?.mimeType).toBe(DOCX_MIME_TYPE);
    const paragraphs = docxParagraphs(
      readZipText(document?.data ?? new Uint8Array(), "word/document.xml"),
    );
    expect(paragraphs).toContainEqual({ style: "Heading1", text: "Вторая" });
    expect(paragraphs.map((paragraph) => paragraph.text)).toContain("Текст второй.");
    expect(paragraphs.map((paragraph) => paragraph.text)).not.toContain("Текст первой.");
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("«Отмена» на любом шаге завершает сценарий без файла и без изменений", async () => {
    const author = await createAuthor(app, 950_107);
    const seeded = await seedBook(author, "Книга", [
      { title: "Глава", text: "Исходный текст." },
    ]);
    const chapterId = seeded.chapterIds[0];
    if (chapterId === undefined) {
      throw new Error("тестовая глава не создана");
    }

    // Шаг 1: отмена сразу после `/export`.
    await openExportMenu(author);
    await router.handle(callbackEvent(profileOf(author), EXPORT_CANCEL, "cb-cancel-1"));
    expect(messaging.lastMessage()?.text).toBe(EXPORT_CANCELLED);
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toContain(MENU_BOOKS);

    // Шаг 2: отмена на выборе «вся книга» или «глава».
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(seeded.bookId)),
    );
    await router.handle(callbackEvent(profileOf(author), EXPORT_CANCEL, "cb-cancel-2"));
    expect(messaging.lastMessage()?.text).toBe(EXPORT_CANCELLED);

    // Шаг 3: отмена на выборе формата.
    await router.handle(
      callbackEvent(profileOf(author), exportWholeBookCallback(seeded.bookId)),
    );
    await router.handle(callbackEvent(profileOf(author), EXPORT_CANCEL, "cb-cancel-3"));
    expect(messaging.lastMessage()?.text).toBe(EXPORT_CANCELLED);
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toContain(MENU_BOOKS);

    expect(messaging.answered.map((item) => item.callbackId)).toEqual(
      expect.arrayContaining(["cb-cancel-1", "cb-cancel-2", "cb-cancel-3"]),
    );
    // Отмена не отправляет файл и не меняет текст главы.
    expect(messaging.documents).toHaveLength(0);
    expect(await chapterText(chapterId)).toBe("Исходный текст.");
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("чужой и неизвестный id дают «не найдено» без раскрытия данных", async () => {
    const author = await createAuthor(app, 950_108);
    const other = await createAuthor(app, 950_109);
    const own = await seedBook(author, "Своя книга", [
      { title: "Своя глава", text: "Свой текст." },
    ]);
    const foreign = await seedBook(other, "Чужая книга", [
      { title: "Секретная глава", text: "Секретный текст." },
    ]);
    const foreignChapter = foreign.chapterIds[0];
    const ownChapter = own.chapterIds[0];
    if (foreignChapter === undefined || ownChapter === undefined) {
      throw new Error("тестовые главы не созданы");
    }
    const unknownId = randomUUID();

    const cases: { data: string; text: string }[] = [
      { data: exportBookCallback(foreign.bookId), text: BOOK_NOT_FOUND },
      { data: exportWholeBookCallback(foreign.bookId), text: BOOK_NOT_FOUND },
      { data: exportChapterListCallback(foreign.bookId), text: BOOK_NOT_FOUND },
      { data: exportChapterCallback(foreignChapter), text: CHAPTER_NOT_FOUND },
      {
        data: exportFormatCallback("book", foreign.bookId, "markdown"),
        text: BOOK_NOT_FOUND,
      },
      {
        data: exportFormatCallback("chapter", foreignChapter, "docx"),
        text: CHAPTER_NOT_FOUND,
      },
      { data: exportBookCallback(unknownId), text: BOOK_NOT_FOUND },
      { data: exportChapterListCallback(unknownId), text: BOOK_NOT_FOUND },
      { data: exportChapterCallback(unknownId), text: CHAPTER_NOT_FOUND },
      {
        data: exportFormatCallback("book", unknownId, "docx"),
        text: BOOK_NOT_FOUND,
      },
      {
        data: exportFormatCallback("chapter", unknownId, "markdown"),
        text: CHAPTER_NOT_FOUND,
      },
    ];

    for (const item of cases) {
      await router.handle(callbackEvent(profileOf(author), item.data, "cb-forged"));
      expect(messaging.lastMessage()?.text, item.data).toBe(item.text);
      expect(messaging.answered.at(-1)?.text, item.data).toBe(item.text);
      // В ответах нет названий и текста чужой книги/главы.
      for (const message of messaging.sent) {
        expect(message.text).not.toContain("Чужая книга");
        expect(message.text).not.toContain("Секретная глава");
        expect(message.text).not.toContain(foreign.bookId);
        expect(message.text).not.toContain(foreignChapter);
      }
    }

    // Подделанные callback ничего не отправили и не изменили данные.
    expect(messaging.documents).toHaveLength(0);
    expect(await chapterText(foreignChapter)).toBe("Секретный текст.");
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("пустая книга на шаге формата отвечает сообщением, без пустого файла", async () => {
    const author = await createAuthor(app, 950_110);
    const empty = await seedBook(author, "Пустая книга", []);

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(empty.bookId)),
    );
    await router.handle(
      callbackEvent(profileOf(author), exportWholeBookCallback(empty.bookId)),
    );
    await router.handle(
      callbackEvent(
        profileOf(author),
        exportFormatCallback("book", empty.bookId, "markdown"),
        "cb-empty",
      ),
    );

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.lastMessage()?.text).toContain("нет глав");
    expect(messaging.lastMessage()?.text).toContain("Пустая книга");
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("в книге без глав шаг выбора главы показывает отмену и сообщение", async () => {
    const author = await createAuthor(app, 950_111);
    const empty = await seedBook(author, "Пустая книга", []);

    await openExportMenu(author);
    await router.handle(
      callbackEvent(profileOf(author), exportBookCallback(empty.bookId)),
    );
    await router.handle(
      callbackEvent(profileOf(author), exportChapterListCallback(empty.bookId)),
    );

    expect(messaging.lastMessage()?.text).toContain("нет глав");
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toEqual([EXPORT_CANCEL]);
  });
});
