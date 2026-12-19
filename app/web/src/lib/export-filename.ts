/**
 * Имя отправляемого файла в предпросмотре «Экспорта» (009/T-020).
 *
 * Правило повторяет серверный `exportFileName` из
 * `src/adapters/export/common.ts`: транслит кириллицы, слаг из латинских букв
 * и цифр длиной до 60 символов, фолбэк `book`/`chapter`, дата UTC
 * `YYYY-MM-DD` и расширение формата. Модуль чистый и не импортирует серверный
 * код, `zod`, UI-библиотеку и сеть — паритет с сервером проверяет
 * `test/export-filename-parity.test.ts`.
 */

/** Длина слага: имя файла остаётся коротким даже для длинного названия. */
const MAX_SLUG_LENGTH = 60;

/** Кириллица → латиница: имя файла не зависит от кодировки файловой системы. */
const TRANSLITERATION: Readonly<Record<string, string>> = {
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

/** Куда падает имя файла, если в названии нет ни букв, ни цифр. */
export type ExportFileNameFallback = "book" | "chapter";

/** Расширение формата экспорта: совпадает с рендерерами сервера. */
export type ExportFileExtension = "md" | "docx";

/** Слаг имени файла: транслит, латиница/цифры, остальное — дефис. */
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
  fallback: ExportFileNameFallback,
  extension: ExportFileExtension,
): string {
  const slug = transliterateToSlug(title) || fallback;
  return `${slug}-${exportDate(date)}.${extension}`;
}
