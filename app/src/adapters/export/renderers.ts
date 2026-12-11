/**
 * Реестр рендереров экспорта: сервис выбирает формат по имени, а не по ветке
 * `if`, поэтому добавление нового формата не меняет сценарий отправки.
 *
 * Контракт рендерера: данные книги/главы → байты файла, MIME, расширение и имя
 * файла. Markdown отдаёт UTF-8 строку, DOCX — OOXML-архив; оба варианта
 * асинхронные, потому что `Packer.toBuffer` у `docx` асинхронный.
 */
import type { ExportScope, RenderableChapter } from "./common.js";
import {
  DOCX_EXTENSION,
  DOCX_MIME_TYPE,
  docxFileName,
  renderBookDocx,
  renderChapterDocx,
} from "./docx.js";
import {
  MARKDOWN_EXTENSION,
  MARKDOWN_MIME_TYPE,
  markdownFileName,
  renderBookMarkdown,
  renderChapterMarkdown,
} from "./markdown.js";

/** Формат файла в меню экспорта (T-014) и в сервисе. */
export type ExportFormat = "markdown" | "docx";

/** Всё, что сервису экспорта нужно знать о формате. */
export interface ExportRenderer {
  readonly format: ExportFormat;
  readonly mimeType: string;
  /** Расширение без точки: `md` или `docx`. */
  readonly extension: string;
  renderBook(bookTitle: string, chapters: readonly RenderableChapter[]): Promise<Uint8Array>;
  renderChapter(chapter: RenderableChapter): Promise<Uint8Array>;
  fileName(title: string, date: Date, fallback: ExportScope): string;
}

const encoder = new TextEncoder();

const markdownRenderer: ExportRenderer = {
  format: "markdown",
  mimeType: MARKDOWN_MIME_TYPE,
  extension: MARKDOWN_EXTENSION,
  async renderBook(bookTitle, chapters) {
    return encoder.encode(renderBookMarkdown(bookTitle, chapters));
  },
  async renderChapter(chapter) {
    return encoder.encode(renderChapterMarkdown(chapter));
  },
  fileName: markdownFileName,
};

const docxRenderer: ExportRenderer = {
  format: "docx",
  mimeType: DOCX_MIME_TYPE,
  extension: DOCX_EXTENSION,
  renderBook: renderBookDocx,
  renderChapter: renderChapterDocx,
  fileName: docxFileName,
};

/** Рендереры по формату; ключи совпадают с `ExportFormat`. */
export const EXPORT_RENDERERS: Readonly<Record<ExportFormat, ExportRenderer>> = {
  markdown: markdownRenderer,
  docx: docxRenderer,
};

/**
 * Проверка формата из недоверенного источника (callback меню экспорта, T-014).
 * Формат приходит из update, поэтому реестр индексируется только после этой
 * проверки; сюда попадают ровно `markdown` и `docx`.
 */
export function isExportFormat(value: string): value is ExportFormat {
  return value === "markdown" || value === "docx";
}
