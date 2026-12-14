import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DOCX_EXTENSION,
  DOCX_MIME_TYPE,
  docxFileName,
  renderBookDocx,
  renderChapterDocx,
} from "../src/adapters/export/docx.js";
import { EXPORT_RENDERERS, isExportFormat } from "../src/adapters/export/renderers.js";
import { MARKDOWN_MIME_TYPE } from "../src/adapters/export/markdown.js";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import { NotFoundError } from "../src/domain/errors.js";
import type { Author, Book, Chapter } from "../src/domain/types.js";
import { createExportService, type ExportService } from "../src/services/export.js";
import {
  createFakeMessagingPort,
  createSilentLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";
import {
  assertWellFormedXml,
  docxParagraphs,
  readZipEntries,
  readZipText,
} from "./helpers/zip.js";

const FIXED_NOW = new Date("2026-02-14T23:30:00.000Z");
const DATE = "2026-02-14";
const CHAT_ID = 777;
const MAIN_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

/** Обязательные части OOXML-контейнера из критериев T-013. */
const REQUIRED_PARTS = ["[Content_Types].xml", "_rels/.rels", "word/document.xml"];

function chapterInput(title: string, position: number, text: string) {
  return { title, position, text };
}

function part(entries: Map<string, Uint8Array>, name: string): string {
  const data = entries.get(name);
  if (data === undefined) {
    throw new Error(`в DOCX нет части «${name}»`);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

describe("DOCX-рендерер (T-013)", () => {
  it("собирает OOXML-контейнер с обязательными частями и well-formed XML", async () => {
    const data = await renderBookDocx("Моя книга", [
      chapterInput("Глава 1", 0, "Первый текст."),
    ]);
    const entries = readZipEntries(data);

    for (const name of REQUIRED_PARTS) {
      expect(entries.has(name), `обязательная часть ${name}`).toBe(true);
    }
    for (const [name, bytes] of entries) {
      if (name.endsWith(".xml") || name.endsWith(".rels")) {
        assertWellFormedXml(new TextDecoder("utf-8", { fatal: true }).decode(bytes), name);
      }
    }

    expect(part(entries, "[Content_Types].xml")).toContain(MAIN_CONTENT_TYPE);
    const relationships = part(entries, "_rels/.rels");
    expect(relationships).toContain('Target="word/document.xml"');
    expect(relationships).toContain(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    );
  });

  it("ставит заголовки и абзацы в порядке position и сохраняет кириллицу", async () => {
    const data = await renderBookDocx("Моя книга", [
      chapterInput("Вторая глава", 1, "Второй текст. Ёжик идёт."),
      chapterInput("Первая глава", 0, "Первый абзац.\n\nВторой абзац."),
    ]);

    const paragraphs = docxParagraphs(readZipText(data, "word/document.xml"));

    expect(paragraphs).toEqual([
      { style: "Heading1", text: "Моя книга" },
      { style: "Heading2", text: "Первая глава" },
      { style: null, text: "Первый абзац." },
      { style: null, text: "Второй абзац." },
      { style: "Heading2", text: "Вторая глава" },
      { style: null, text: "Второй текст. Ёжик идёт." },
    ]);
  });

  it("экспортирует одну главу заголовком первого уровня без других глав", async () => {
    const data = await renderChapterDocx(
      chapterInput("Глава 1", 0, "Вступление с кириллицей: «София»."),
    );

    expect(docxParagraphs(readZipText(data, "word/document.xml"))).toEqual([
      { style: "Heading1", text: "Глава 1" },
      { style: null, text: "Вступление с кириллицей: «София»." },
    ]);
    expect(docxParagraphs(readZipText(data, "word/document.xml"))).not.toContainEqual(
      expect.objectContaining({ style: "Heading2" }),
    );
  });

  it("не создаёт поддельный заголовок из перевода строки в названии", async () => {
    const data = await renderBookDocx("Книга\n# подделка", [
      chapterInput("Глава\r\n## подделка", 0, "Текст."),
    ]);
    const paragraphs = docxParagraphs(readZipText(data, "word/document.xml"));

    expect(paragraphs).toEqual([
      { style: "Heading1", text: "Книга # подделка" },
      { style: "Heading2", text: "Глава ## подделка" },
      { style: null, text: "Текст." },
    ]);
  });

  it("даёт пустой главе только заголовок и имя файла .docx", async () => {
    const data = await renderChapterDocx(chapterInput("Пустая", 0, ""));
    expect(docxParagraphs(readZipText(data, "word/document.xml"))).toEqual([
      { style: "Heading1", text: "Пустая" },
    ]);

    expect(docxFileName("Моя книга", FIXED_NOW, "book")).toBe(
      `moya-kniga-${DATE}.${DOCX_EXTENSION}`,
    );
    expect(docxFileName("Глава 1", FIXED_NOW, "chapter")).toBe(`glava-1-${DATE}.docx`);
    expect(docxFileName("!!!", FIXED_NOW, "book")).toBe(`book-${DATE}.docx`);
  });

  it("проверка well-formed XML отвергает повреждённый XML", () => {
    expect(() => assertWellFormedXml("<a><b></a>")).toThrow(/закрыт/);
    expect(() => assertWellFormedXml("<a>")).toThrow(/не закрыты/);
    expect(() => assertWellFormedXml("<a/><b/>")).toThrow(/один корневой/);
    expect(() => assertWellFormedXml("<a attr=no-quotes/>")).toThrow();
  });

  it("регистрирует DOCX и Markdown как форматы с разными MIME/расширениями", () => {
    expect(EXPORT_RENDERERS.docx.mimeType).toBe(DOCX_MIME_TYPE);
    expect(EXPORT_RENDERERS.docx.extension).toBe(DOCX_EXTENSION);
    expect(EXPORT_RENDERERS.markdown.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(EXPORT_RENDERERS.markdown.extension).toBe("md");
    expect(isExportFormat("docx")).toBe(true);
    expect(isExportFormat("markdown")).toBe(true);
    expect(isExportFormat("pdf")).toBe(false);
  });
});

describe("ExportService: DOCX (T-013)", () => {
  let app: TestApp;
  let author: Author;
  let messaging: FakeMessagingPort;
  let directory: string;
  let service: ExportService;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 601_001);
    messaging = createFakeMessagingPort();
    directory = await mkdtemp(join(tmpdir(), "sofia-export-docx-"));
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

  it("отдаёт всю книгу в DOCX, отправляет архив с MIME .docx и очищает каталог", async () => {
    const { book, chapters } = await createBookWithChapters("Моя книга", [
      { title: "Глава 1", text: "Первый текст." },
      { title: "Глава 2", text: "Второй текст." },
      { title: "Глава 3", text: "Третий текст." },
    ]);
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

    const tempEntriesDuringSend: string[][] = [];
    const send = messaging.sendDocument.bind(messaging);
    messaging.sendDocument = async (chatId, document) => {
      tempEntriesDuringSend.push(await readdir(directory));
      await send(chatId, document);
    };

    const result = await service.exportBook(author.id, CHAT_ID, book.id, "docx");
    if (result.kind !== "sent") {
      throw new Error(`ожидался отправленный файл, получено ${result.kind}`);
    }

    expect(result).toMatchObject({
      kind: "sent",
      format: "docx",
      filename: `moya-kniga-${DATE}.docx`,
      mimeType: DOCX_MIME_TYPE,
    });
    const sent = messaging.documents[0];
    expect(sent?.chatId).toBe(CHAT_ID);
    expect(sent?.document.filename).toBe(`moya-kniga-${DATE}.docx`);
    expect(sent?.document.mimeType).toBe(DOCX_MIME_TYPE);
    // ZIP-контейнер и тот же рендер, что ушёл в чат.
    expect(Array.from(sent?.document.data.slice(0, 2) ?? [])).toEqual([0x50, 0x4b]);
    expect(sent?.document.data).toEqual(result.data);

    expect(
      docxParagraphs(readZipText(result.data, "word/document.xml")).map(
        (paragraph) => paragraph.text,
      ),
    ).toEqual([
      "Моя книга",
      "Глава 3",
      "Третий текст.",
      "Глава 1",
      "Первый текст.",
      "Глава 2",
      "Второй текст.",
    ]);

    expect(tempEntriesDuringSend).toHaveLength(1);
    expect(tempEntriesDuringSend[0]).toHaveLength(1);
    expect(tempEntriesDuringSend[0]?.[0]).toMatch(/^[0-9a-f-]{36}\.docx$/);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("экспортирует одну главу в DOCX без остальных глав", async () => {
    const { chapters } = await createBookWithChapters("Книга", [
      { title: "Глава 1", text: "Вступление." },
      { title: "Глава 2", text: "Продолжение." },
    ]);
    const target = chapters[1];
    if (target === undefined) {
      throw new Error("тестовая глава не создана");
    }

    const result = await service.exportChapter(author.id, CHAT_ID, target.id, "docx");
    if (result.kind !== "sent") {
      throw new Error(`ожидался отправленный файл, получено ${result.kind}`);
    }

    expect(result.filename).toBe(`glava-2-${DATE}.docx`);
    expect(result.mimeType).toBe(DOCX_MIME_TYPE);
    expect(messaging.documents[0]?.document.filename).toBe(`glava-2-${DATE}.docx`);
    expect(
      docxParagraphs(readZipText(result.data, "word/document.xml")),
    ).toEqual([
      { style: "Heading1", text: "Глава 2" },
      { style: null, text: "Продолжение." },
    ]);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("удаляет временный DOCX, если отправка не удалась", async () => {
    const { book } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Текст." },
    ]);
    messaging.sendDocument = async () => {
      throw new Error("Telegram недоступен");
    };

    await expect(service.exportBook(author.id, CHAT_ID, book.id, "docx")).rejects.toThrow(
      "Telegram недоступен",
    );

    expect(messaging.documents).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("пустую книгу отдаёт сообщением, без пустого DOCX и без сообщения в чат", async () => {
    const book = await app.books.createBook(author.id, "Пустая книга");

    const result = await service.exportBook(author.id, CHAT_ID, book.id, "docx");

    expect(result).toEqual({
      kind: "empty-book",
      bookTitle: "Пустая книга",
      message: expect.stringContaining("нет глав"),
    });
    expect(messaging.sent).toHaveLength(0);
    expect(messaging.documents).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("не отдаёт DOCX книги или главы другого автора", async () => {
    const other = await createAuthor(app, 601_002);
    const { book, chapters } = await createBookWithChapters("Книга", [
      { title: "Глава", text: "Секретный текст." },
    ]);
    const chapter = chapters[0];
    if (chapter === undefined) {
      throw new Error("тестовая глава не создана");
    }

    await expect(
      service.exportBook(other.id, CHAT_ID, book.id, "docx"),
    ).rejects.toMatchObject({ resource: "book" });
    await expect(
      service.exportChapter(other.id, CHAT_ID, chapter.id, "docx"),
    ).rejects.toMatchObject({ resource: "chapter" });
    await expect(
      service.exportBook(author.id, CHAT_ID, "00000000-0000-4000-8000-000000000000", "docx"),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.exportChapter(author.id, CHAT_ID, "00000000-0000-4000-8000-000000000000", "docx"),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(messaging.documents).toHaveLength(0);
    expect(messaging.sent).toHaveLength(0);
    await expect(readdir(directory)).resolves.toEqual([]);
  });
});
