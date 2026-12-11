import { ValidationError } from "./errors.js";

/** Ограничение длины названия книги/главы из схемы (`char_length(btrim(...))`). */
export const TITLE_MAX_LENGTH = 200;

export type TitleSubject = "book" | "chapter";

const SUBJECT_LABELS: Record<TitleSubject, string> = {
  book: "книги",
  chapter: "главы",
};

/**
 * Приводит пользовательское название к виду, который примет схема: обрезает
 * пробелы по краям, схлопывает внутренние пробельные последовательности
 * (включая переводы строк) и проверяет длину в символах.
 *
 * @throws {ValidationError} если название пустое или длиннее 200 символов.
 */
export function normalizeTitle(raw: string, subject: TitleSubject): string {
  const title = raw.trim().replace(/\s+/gu, " ");
  if (title === "") {
    throw new ValidationError(`Название ${SUBJECT_LABELS[subject]} не может быть пустым`);
  }
  if ([...title].length > TITLE_MAX_LENGTH) {
    throw new ValidationError(
      `Название ${SUBJECT_LABELS[subject]} длиннее ${TITLE_MAX_LENGTH} символов`,
    );
  }
  return title;
}
