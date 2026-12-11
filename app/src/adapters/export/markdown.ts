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
import type { Chapter } from "../../domain/types.js";

/** MIME Markdown-файла в `MessagingPort.sendDocument`. */
export const MARKDOWN_MIME_TYPE = "text/markdown";

/** Расширение временного файла и имени файла в чате. */
export const MARKDOWN_EXTENSION = "md";

/** Длина слага: имя файла остаётся коротким даже для длинного названия. */
const MAX_SLUG_LENGTH = 60;

/** Кириллица → латиница: имя файла не зависит от кодировки файловой системы. */
const TRANSLITERATION: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
  і: "i",
  ї: "yi",
  є: "e",
  ґ: "g",
};

/** Глава в объёме, который нужен рендереру; текст уже канонический. */
export type RenderableChapter = Pick<Chapter, "title" | "position" | "text">;

/**
 * Приводит заголовок к одной строке: переводы строк и повторные пробелы
 * схлопываются. Пустой заголовок получает понятную подпись, чтобы не оставить
 * в документе строку `# ` без текста.
 */
export function sanitizeHeading(raw: string): string {
  const heading = raw
    .replace(/[\r\n\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return heading === "" ? "Без названия" : heading;
}

/** Текст главы: переводы строк к `\n`, без пустых краёв, без потери абзацев. */
function normalizeBody(text: string): string {
  return text.replace(/\r\n?/gu, "\n").trim();
}

/**
 * Слаг имени файла: транслит кириллицы, строчные латинские буквы и цифры,
 * остальное — дефис. Пустой результат заменяется запасным словом (`book` или
 * `chapter`), чтобы имя файла всегда было валидным.
 */
export function transliterateToSlug(raw: string): string {
  const value = raw
    .replace(/[\r\n\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("ru");

  let latin = "";
  for (const char of value) {
    const mapped = TRANSLITERATION[char];
    if (mapped !== undefined) {
      latin += mapped;
      continue;
    }
    latin += /[a-z0-9]/u.test(char) ? char : " ";
  }

  return latin
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/gu, "");
}

/** Дата имени файла в UTC: `YYYY-MM-DD`, одинаковая на любой машине. */
export function exportDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Имя отправляемого файла: слаг названия книги/главы и дата.
 * Пример: `moya-kniga-2026-02-14.md`.
 */
export function markdownFileName(
  title: string,
  date: Date,
  fallback: "book" | "chapter",
): string {
  const slug = transliterateToSlug(title) || fallback;
  return `${slug}-${exportDate(date)}.${MARKDOWN_EXTENSION}`;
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
