/**
 * Подсчёт объёма главы в словах.
 *
 * Слово — фрагмент текста, отделённый пробельными символами и содержащий хотя бы
 * одну букву или цифру. Поэтому дефисные слова («кто-то») считаются одним
 * словом, а тире, многоточия и прочая пунктуация без букв — не считаются.
 * Текст не нормализуется и не меняется: функция чистая.
 */

const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

export function countWords(text: string): number {
  if (text.trim() === "") {
    return 0;
  }
  let count = 0;
  for (const token of text.split(/\s+/u)) {
    if (token !== "" && HAS_LETTER_OR_DIGIT.test(token)) {
      count += 1;
    }
  }
  return count;
}

/** Объём книги: сумма объёмов её глав. */
export function countTotalWords(chapters: readonly { wordCount: number }[]): number {
  let total = 0;
  for (const chapter of chapters) {
    total += chapter.wordCount;
  }
  return total;
}
