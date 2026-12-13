/**
 * Валидация названий в UI (specs/003-tma/plan.md §5.2): 1…200 символов после
 * `trim`, как в серверных `zod`-схемах (`src/api/contracts.ts`).
 *
 * Тексты совпадают с контрактом API, поэтому русская ошибка формы и ошибка
 * сервера читаются одинаково. Предел продублирован числом осознанно: UI
 * импортирует из контрактов только типы (`import type`) и не тянет `zod` в
 * клиентский бандл.
 */

/** Предел названия книги/главы — тот же, что у схемы БД и `src/api/contracts.ts`. */
export const TITLE_MAX_LENGTH = 200;

export const BOOK_TITLE_REQUIRED_MESSAGE = "Введите название книги.";
export const BOOK_TITLE_TOO_LONG_MESSAGE = `Название книги длиннее ${TITLE_MAX_LENGTH} символов.`;

/**
 * Тексты названия главы повторяют `CHAPTER_TITLE_*` из `src/api/contracts.ts`:
 * название главы — одна строка, иначе перевод строки создал бы поддельный
 * заголовок раздела в экспорте.
 */
export const CHAPTER_TITLE_REQUIRED_MESSAGE = "Введите название главы.";
export const CHAPTER_TITLE_SINGLE_LINE_MESSAGE =
  "Название главы должно быть в одну строку.";
export const CHAPTER_TITLE_TOO_LONG_MESSAGE = `Название главы длиннее ${TITLE_MAX_LENGTH} символов.`;

/** Результат проверки: значение после `trim` и русская ошибка без потери ввода. */
export type TitleValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly value: string; readonly error: string };

/**
 * Проверяет название книги до запроса. Пустое (в том числе из одних пробелов)
 * даёт ошибку «Введите название книги.», длиннее 200 символов — ошибку предела.
 * Значение возвращается в любом исходе: экран оставляет введённый текст.
 */
export function validateBookTitle(raw: string): TitleValidation {
  const value = raw.trim();
  if (value === "") {
    return { ok: false, value, error: BOOK_TITLE_REQUIRED_MESSAGE };
  }
  if ([...value].length > TITLE_MAX_LENGTH) {
    return { ok: false, value, error: BOOK_TITLE_TOO_LONG_MESSAGE };
  }
  return { ok: true, value };
}

/**
 * Инструкция правки: предел и тексты те же, что у
 * `editInstructionRequestSchema` в `src/api/contracts.ts`. Число продублировано
 * по той же причине, что и `TITLE_MAX_LENGTH`, — UI не тянет `zod` в бандл.
 */
export const EDIT_INSTRUCTION_MAX_LENGTH = 2000;
export const EDIT_INSTRUCTION_REQUIRED_MESSAGE = "Опишите, что изменить в главе.";
export const EDIT_INSTRUCTION_TOO_LONG_MESSAGE = `Инструкция правки длиннее ${EDIT_INSTRUCTION_MAX_LENGTH} символов.`;

/** Результат проверки инструкции правки: значение после `trim` и русская ошибка. */
export type InstructionValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly value: string; readonly error: string };

/**
 * Проверяет инструкцию правки до запроса: пустая (в том числе из одних
 * пробелов) и длиннее 2000 символов не уходит на сервер. Значение
 * возвращается в любом исходе, поэтому экран не теряет введённый текст.
 */
export function validateEditInstruction(raw: string): InstructionValidation {
  const value = raw.trim();
  if (value === "") {
    return { ok: false, value, error: EDIT_INSTRUCTION_REQUIRED_MESSAGE };
  }
  if ([...value].length > EDIT_INSTRUCTION_MAX_LENGTH) {
    return { ok: false, value, error: EDIT_INSTRUCTION_TOO_LONG_MESSAGE };
  }
  return { ok: true, value };
}

/**
 * Проверяет название главы до запроса: одна строка 1…200 символов после
 * `trim`. Перевод строки проверяется до `trim`, как в серверной схеме, и
 * значение возвращается без потери ввода — автор исправляет его, а не набирает
 * заново.
 */
export function validateChapterTitle(raw: string): TitleValidation {
  if (/[\r\n]/u.test(raw)) {
    return { ok: false, value: raw, error: CHAPTER_TITLE_SINGLE_LINE_MESSAGE };
  }
  const value = raw.trim();
  if (value === "") {
    return { ok: false, value, error: CHAPTER_TITLE_REQUIRED_MESSAGE };
  }
  if ([...value].length > TITLE_MAX_LENGTH) {
    return { ok: false, value, error: CHAPTER_TITLE_TOO_LONG_MESSAGE };
  }
  return { ok: true, value };
}

