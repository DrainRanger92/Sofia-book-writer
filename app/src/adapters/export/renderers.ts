/**
 * Реестр рендереров экспорта: сервис выбирает формат по имени, а не по ветке
 * `if`, поэтому добавление нового формата не меняет сценарий отправки.
 *
 * Контракт рендерера: данные книги/главы → байты файла, MIME, расширение и имя
 * файла. Markdown отдаёт UTF-8 строку, DOCX — OOXML-архив; оба варианта
 * асинхронные, потому что `Packer.toBuffer` у `docx` асинхронный.
 */
import type { ExportFormat, ExportScope } from "../../domain/export.js";
import type { RenderableChapter } from "./common.js";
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

/** Формат файла в сервисе экспорта и HTTP-контракте (T-013). */
export type { ExportFormat } from "../../domain/export.js";

/** Проверка формата — доменное правило, общее с контрактом HTTP API. */
export { isExportFormat } from "../../domain/export.js";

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

/**
 * Рендереры по формату; ключи совпадают с `ExportFormat`, поэтому новый формат
 * в `domain/export.ts` не скомпилируется без записи в реестре.
 */
export const EXPORT_RENDERERS: Readonly<Record<ExportFormat, ExportRenderer>> = {
  markdown: markdownRenderer,
  docx: docxRenderer,
};
