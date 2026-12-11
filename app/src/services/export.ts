/**
 * Экспорт книги или главы в Markdown (T-012, specs/002-mvp/plan.md §5.5).
 *
 * Сценарий: прочитать только данные владельца, отрендерить Markdown, записать
 * временный файл, отправить его через `MessagingPort.sendDocument` с MIME
 * `text/markdown` и удалить файл в `finally` — в том числе если отправка упала.
 *
 * Пустая книга (нет глав) — не файл с заголовком, а понятное сообщение: автору
 * не нужен пустой документ. Чужая или несуществующая книга/глава даёт
 * `NotFoundError` до чтения содержимого и до создания файла.
 */
import {
  MARKDOWN_EXTENSION,
  MARKDOWN_MIME_TYPE,
  markdownFileName,
  renderBookMarkdown,
  renderChapterMarkdown,
  sanitizeHeading,
} from "../adapters/export/markdown.js";
import { exportEmptyBookText } from "../adapters/telegram/texts.js";
import { NotFoundError } from "../domain/errors.js";
import type { Logger } from "../logging.js";
import type { ExportStoragePort } from "../ports/export.js";
import type { MessagingPort } from "../ports/messaging.js";
import type { BookRepository, ChapterRepository } from "../ports/repositories.js";

/** Результат экспорта: файл отправлен либо книга пуста и файл не создавался. */
export type ExportResult =
  | {
      kind: "sent";
      filename: string;
      mimeType: string;
      /** Рендер, ушедший в файл: нужен тестам и будущему e2e (T-016). */
      markdown: string;
    }
  | { kind: "empty-book"; bookTitle: string };

export interface ExportServiceDeps {
  books: BookRepository;
  chapters: ChapterRepository;
  storage: ExportStoragePort;
  messaging: MessagingPort;
  logger: Logger;
  /** Часы для даты в имени файла; в тестах фиксируются. */
  now?: () => Date;
}

export type ExportScope = "book" | "chapter";

export interface ExportService {
  /** Экспортирует всю книгу владельца в порядке `position`. */
  exportBook(ownerId: string, chatId: number, bookId: string): Promise<ExportResult>;
  /** Экспортирует одну главу владельца как документ верхнего уровня. */
  exportChapter(ownerId: string, chatId: number, chapterId: string): Promise<ExportResult>;
}

export function createExportService({
  books,
  chapters,
  storage,
  messaging,
  logger,
  now = () => new Date(),
}: ExportServiceDeps): ExportService {
  /**
   * Пишет временный файл, отправляет его и удаляет в `finally`. Ошибка отправки
   * пробрасывается дальше (роутер покажет понятное сообщение), а сбой удаления
   * только логируется: файл уже не нужен, но и отправленный документ отменять
   * нельзя. В логах нет названия книги, текста и пути — только объём.
   */
  async function sendMarkdown(
    chatId: number,
    scope: ExportScope,
    filename: string,
    markdown: string,
    chapterCount: number,
  ): Promise<void> {
    const data = new TextEncoder().encode(markdown);
    const stored = await storage.save({ data, extension: MARKDOWN_EXTENSION });
    try {
      await messaging.sendDocument(chatId, {
        filename,
        mimeType: MARKDOWN_MIME_TYPE,
        data,
      });
    } finally {
      await storage.remove(stored.path).catch((error: unknown) => {
        logger.warn("не удалось удалить временный файл экспорта", {
          scope,
          reason: error instanceof Error ? error.name : "UnknownError",
        });
      });
    }
    logger.info("экспорт отправлен", {
      scope,
      chapters: chapterCount,
      bytes: data.byteLength,
    });
  }

  return {
    async exportBook(ownerId, chatId, bookId) {
      const book = await books.findById(ownerId, bookId);
      if (book === null) {
        throw new NotFoundError("book", bookId);
      }
      const bookChapters = await chapters.listByBook(ownerId, book.id);
      if (bookChapters.length === 0) {
        const bookTitle = sanitizeHeading(book.title);
        await messaging.sendMessage(chatId, exportEmptyBookText(bookTitle));
        logger.info("экспорт пропущен: в книге нет глав", { scope: "book" });
        return { kind: "empty-book", bookTitle };
      }

      const markdown = renderBookMarkdown(book.title, bookChapters);
      const filename = markdownFileName(book.title, now(), "book");
      await sendMarkdown(chatId, "book", filename, markdown, bookChapters.length);
      return { kind: "sent", filename, mimeType: MARKDOWN_MIME_TYPE, markdown };
    },

    async exportChapter(ownerId, chatId, chapterId) {
      const chapter = await chapters.findById(ownerId, chapterId);
      if (chapter === null) {
        throw new NotFoundError("chapter", chapterId);
      }

      const markdown = renderChapterMarkdown(chapter);
      const filename = markdownFileName(chapter.title, now(), "chapter");
      await sendMarkdown(chatId, "chapter", filename, markdown, 1);
      return { kind: "sent", filename, mimeType: MARKDOWN_MIME_TYPE, markdown };
    },
  };
}
