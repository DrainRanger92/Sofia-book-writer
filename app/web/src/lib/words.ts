/**
 * Объём главы и книги в словах (specs/003-tma/plan.md §5.3).
 *
 * Объём считает сервер (`domain/word-count.ts`), UI только показывает число
 * словами: «1 слово», «2 слова», «5 слов». Правило склонения повторяет
 * серверный `wordsLabel` из `src/adapters/telegram/texts.ts`: экран не тянет
 * серверный код в клиентский бандл, поэтому helper продублирован осознанно и
 * проверяется тестом.
 */

/** Русская форма слова «слово» для числа: 1 слово, 2 слова, 5 слов. */
export function wordsLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  const mod100 = safe % 100;
  const mod10 = safe % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return `${safe} слов`;
  }
  if (mod10 === 1) {
    return `${safe} слово`;
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return `${safe} слова`;
  }
  return `${safe} слов`;
}
