/**
 * Экспорт книги или главы в Markdown/DOCX (T-012, T-013, specs/002-mvp/plan.md §5.5).
 *
 * Сценарий: прочитать только данные владельца, отрендерить выбранный формат,
 * записать временный файл, отправить его через `MessagingPort.sendDocument` с
 * MIME формата и удалить файл в `finally` — в том числе если отправка упала.
 *
 * Пустая книга (нет глав) — не файл с заголовком, а понятное сообщение: автору
 * не нужен пустой документ. Чужая или несуществующая книга/глава даёт
 * `NotFoundError` до чтения содержимого и до создания файла.
 */
import { sanitizeHeading } from "../adapters/export/common.js";
import {
  EXPORT_RENDERERS,
  isExportFormat,
  type ExportRenderer,
} from "../adapters/export/renderers.js";
import { ExportDeliveryError, NotFoundError, ValidationError } from "../domain/errors.js";
import {
  exportEmptyBookText,
  type ExportFormat,
  type ExportResult,
  type ExportScope,
} from "../domain/export.js";
import type { Logger } from "../logging.js";
import type { ExportStoragePort } from "../ports/export.js";
import type { MessagingPort } from "../ports/messaging.js";
import type { BookRepository, ChapterRepository } from "../ports/repositories.js";

/** Формат экспорта по умолчанию, если вызывающая сторона его не передала. */
export const DEFAULT_EXPORT_FORMAT: ExportFormat = "markdown";

/**
 * Формат приходит из недоверенного тела HTTP-запроса (T-013), поэтому реестр
 * индексируется только после проверки: неизвестное значение — `ValidationError`,
 * а не `undefined`-рендерер и невнятный `TypeError`.
 */
function resolveRenderer(format: string): ExportRenderer {
  if (!isExportFormat(format)) {
    throw new ValidationError("неизвестный формат экспорта");
  }
  return EXPORT_RENDERERS[format];
}

/**
 * Результат экспорта (`ExportResult`) и формат/цель живут в `domain/export.ts`:
 * тот же контракт используют HTTP-слой и реестр рендереров, поэтому
 * `ExportResult` не дублируется здесь. Наружу реэкспортируются только
 * используемые типы.
 */
export type { ExportFormat, ExportResult, ExportScope } from "../domain/export.js";

export interface ExportServiceDeps {
  books: BookRepository;
  chapters: ChapterRepository;
  storage: ExportStoragePort;
  messaging: MessagingPort;
  logger: Logger;
  /** Часы для даты в имени файла; в тестах фиксируются. */
  now?: () => Date;
}

export interface ExportService {
  /** Экспортирует всю книгу владельца в порядке `position`. */
  exportBook(
    ownerId: string,
    chatId: number,
    bookId: string,
    format?: ExportFormat,
  ): Promise<ExportResult>;
  /** Экспортирует одну главу владельца как документ верхнего уровня. */
  exportChapter(
    ownerId: string,
    chatId: number,
    chapterId: string,
    format?: ExportFormat,
  ): Promise<ExportResult>;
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
   * Пишет временный файл, отправляет его и удаляет в `finally`. Сбой доставки
   * оборачивается в `ExportDeliveryError`: HTTP-слой отличает его от внутренней
   * ошибки и отвечает `502`, а роутер бота — понятным сообщением. Сбой удаления
   * только логируется: файл уже не нужен, но и отправленный документ отменять
   * нельзя. В логах нет названия книги, текста и пути — только объём.
   */
  async function sendExport(
    renderer: ExportRenderer,
    chatId: number,
    scope: ExportScope,
    filename: string,
    data: Uint8Array,
    chapterCount: number,
  ): Promise<void> {
    const stored = await storage.save({ data, extension: renderer.extension });
    try {
      await messaging.sendDocument(chatId, {
        filename,
        mimeType: renderer.mimeType,
        data,
      });
    } catch (error) {
      // Внешний канал недоступен: это не внутренняя ошибка приложения.
      throw new ExportDeliveryError(error);
    } finally {
      await storage.remove(stored.path).catch((error: unknown) => {
        logger.warn("не удалось удалить временный файл экспорта", {
          scope,
          format: renderer.format,
          reason: error instanceof Error ? error.name : "UnknownError",
        });
      });
    }
    logger.info("экспорт отправлен", {
      scope,
      format: renderer.format,
      chapters: chapterCount,
      bytes: data.byteLength,
    });
  }

  return {
    async exportBook(ownerId, chatId, bookId, format = DEFAULT_EXPORT_FORMAT) {
      const book = await books.findById(ownerId, bookId);
      if (book === null) {
        throw new NotFoundError("book", bookId);
      }
      // Формат проверяется до ветки «пустая книга»: неизвестный формат — ошибка
      // запроса при любой цели, а не «экспортировать нечего».
      const renderer = resolveRenderer(format);
      const bookChapters = await chapters.listByBook(ownerId, book.id);
      if (bookChapters.length === 0) {
        const bookTitle = sanitizeHeading(book.title);
        logger.info("экспорт пропущен: в книге нет глав", { scope: "book", format });
        return {
          kind: "empty-book",
          bookTitle,
          message: exportEmptyBookText(bookTitle),
        };
      }

      const data = await renderer.renderBook(book.title, bookChapters);
      const filename = renderer.fileName(book.title, now(), "book");
      await sendExport(renderer, chatId, "book", filename, data, bookChapters.length);
      return {
        kind: "sent",
        format: renderer.format,
        filename,
        mimeType: renderer.mimeType,
        data,
      };
    },

    async exportChapter(ownerId, chatId, chapterId, format = DEFAULT_EXPORT_FORMAT) {
      const chapter = await chapters.findById(ownerId, chapterId);
      if (chapter === null) {
        throw new NotFoundError("chapter", chapterId);
      }

      const renderer = resolveRenderer(format);
      const data = await renderer.renderChapter(chapter);
      const filename = renderer.fileName(chapter.title, now(), "chapter");
      await sendExport(renderer, chatId, "chapter", filename, data, 1);
      return {
        kind: "sent",
        format: renderer.format,
        filename,
        mimeType: renderer.mimeType,
        data,
      };
    },
  };
}
