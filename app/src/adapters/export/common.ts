/**
 * Общие части рендереров экспорта (Markdown и DOCX): очистка заголовков,
 * нормализация текста главы, слаг и имя файла.
 *
 * Здесь нет ни формата, ни файловой системы, ни Telegram: функции чистые и
 * переиспользуются обоими рендерерами, поэтому структура имени файла и защита
 * от поддельных заголовков одинаковы для всех форматов.
 */
import type { Chapter } from "../../domain/types.js";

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

/** Глава в объёме, который нужен рендерерам; текст уже канонический. */
export type RenderableChapter = Pick<Chapter, "title" | "position" | "text">;

/**
 * Что экспортируем: всю книгу или одну главу. Один тип на меню (T-014),
 * рендереры (имя файла) и сервис экспорта, чтобы «book»/«chapter» не
 * дублировались в трёх местах.
 */
export type ExportScope = "book" | "chapter";

/** Куда падает имя файла, если в названии нет ни букв, ни цифр. */
export type FileNameFallback = ExportScope;

/**
 * Приводит заголовок к одной строке: переводы строк и повторные пробелы
 * схлопываются. Пустой заголовок получает понятную подпись, чтобы не оставить
 * в документе заголовок без текста.
 */
export function sanitizeHeading(raw: string): string {
  const heading = raw
    .replace(/[\r\n\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return heading === "" ? "Без названия" : heading;
}

/** Текст главы: переводы строк к `\n`, без пустых краёв, без потери абзацев. */
export function normalizeBody(text: string): string {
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
 * Имя отправляемого файла: слаг названия книги/главы, дата UTC и расширение.
 * Пример: `moya-kniga-2026-02-14.docx`.
 */
export function exportFileName(
  title: string,
  date: Date,
  fallback: FileNameFallback,
  extension: string,
): string {
  const slug = transliterateToSlug(title) || fallback;
  return `${slug}-${exportDate(date)}.${extension}`;
}
