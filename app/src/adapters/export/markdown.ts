/**
 * Чистый рендерер Markdown для экспорта (specs/002-mvp/plan.md §5.5).
 *
 * Здесь нет файловой системы, Telegram и базы: на вход приходят книга и её
 * главы, на выходе — строка UTF-8. Поэтому рендерер тестируется без сети и
 * используется и сервисом экспорта, и будущими форматами.
 *
 * Структура книги: `# Книга`, затем `## Глава` и текст в порядке `position`.
 * Одна глава — верхний уровень `# Глава` и текст. Заголовки очищаются от
 * переводов строк, иначе название вида «Книга\n## подделка» создало бы
 * поддельный заголовок и сломало структуру Markdown.
 */
import {
  exportFileName,
  normalizeBody,
  sanitizeHeading,
  type FileNameFallback,
  type RenderableChapter,
} from "./common.js";

export {
  exportDate,
  sanitizeHeading,
  transliterateToSlug,
  type FileNameFallback,
  type RenderableChapter,
} from "./common.js";

/** MIME Markdown-файла в `MessagingPort.sendDocument`. */
export const MARKDOWN_MIME_TYPE = "text/markdown";

/** Расширение временного файла и имени файла в чате. */
export const MARKDOWN_EXTENSION = "md";

/**
 * Имя отправляемого файла: слаг названия книги/главы и дата.
 * Пример: `moya-kniga-2026-02-14.md`.
 */
export function markdownFileName(
  title: string,
  date: Date,
  fallback: FileNameFallback,
): string {
  return exportFileName(title, date, fallback, MARKDOWN_EXTENSION);
}

function chapterSection(chapter: RenderableChapter, level: 1 | 2): string {
  const heading = `${"#".repeat(level)} ${sanitizeHeading(chapter.title)}`;
  const body = normalizeBody(chapter.text);
  return body === "" ? heading : `${heading}\n\n${body}`;
}

/**
 * Вся книга: заголовок первого уровня, затем главы второго уровня и текст.
 * Порядок задаёт `position`, а не порядок массива: экспорт не зависит от того,
 * в каком порядке репозиторий вернул строки.
 */
export function renderBookMarkdown(
  bookTitle: string,
  chapters: readonly RenderableChapter[],
): string {
  const ordered = [...chapters].sort((left, right) => left.position - right.position);
  const sections = [`# ${sanitizeHeading(bookTitle)}`];
  for (const chapter of ordered) {
    sections.push(chapterSection(chapter, 2));
  }
  return `${sections.join("\n\n")}\n`;
}

/** Одна глава: верхний уровень заголовка и текст без остальных глав книги. */
export function renderChapterMarkdown(chapter: RenderableChapter): string {
  return `${chapterSection(chapter, 1)}\n`;
}
