/**
 * Абзацы главы для экрана «Глава» (specs/009-tma-prototype-redesign plan §7.1).
 *
 * Разбиение повторяет серверный `splitParagraphs` (`src/domain/edit-plan.ts`):
 * абзацы — непустые блоки, разделённые пустой строкой; каждый блок обрезается
 * по краям, пустые блоки отбрасываются. Индексы абзацев на экране совпадают с
 * 0-основанными индексами серверной валидации области правки, поэтому
 * `?paragraph=N` указывает на тот же абзац, что видит автор.
 *
 * Модуль не тянет серверный код в клиентский бандл; паритет с сервером
 * проверяет `paragraphs.test.ts`.
 */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
}
