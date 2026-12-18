/**
 * Не подтверждённые голосовые тексты и черновики (specs/007-dictation-drafts/
 * plan.md §4.1). Модуль чистый: здесь нет БД, HTTP и Telegram, поэтому правила
 * переходов проверяются юнит-тестами.
 *
 * Одна запись хранит и сырой ASR-текст, и необязательный отформатированный
 * вариант до решения автора. Подтверждённая (tombstone с `confirmed_at`) и
 * удалённая (`deleted_at`) запись в активный список не возвращается; перевод в
 * черновик не сбрасывает уже готовый `formatted_text`.
 */

import type { Chapter } from "./types.js";

/** Состояние записи: не подтверждённый текст или черновик. */
export type DictationTextState = "unconfirmed" | "draft";

/** Этап фонового форматирования записи. */
export type DictationFormatStatus =
  | "idle"
  | "queued"
  | "running"
  | "ready"
  | "failed";

/** Вариант текста, который автор подтверждает к записи в главу. */
export type DictationTextVariant = "raw" | "formatted";

/** Запись таблицы `dictation_texts`. */
export interface DictationText {
  id: string;
  ownerId: string;
  /** Активная книга автора на момент диктовки; `null` — активной не было. */
  targetBookId: string | null;
  /** Активная глава автора на момент диктовки; `null` — активной не было. */
  targetChapterId: string | null;
  /** Название черновика после нормализации; `null` — название не задано. */
  title: string | null;
  rawText: string;
  formattedText: string | null;
  state: DictationTextState;
  formatStatus: DictationFormatStatus;
  formatAttempts: number;
  formatRequestedAt: Date | null;
  formatStartedAt: Date | null;
  formatFinishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Момент подтверждения; также служит захватом на время подтверждения. */
  confirmedAt: Date | null;
  confirmedChapterId: string | null;
  confirmedVariant: DictationTextVariant | null;
  confirmedAddedWords: number | null;
  deletedAt: Date | null;
}

/** Данные для создания записи из результата ASR. */
export interface NewDictationText {
  rawText: string;
  targetBookId: string | null;
  targetChapterId: string | null;
  /** Нормализованное название; без него запись создаётся с `title = null`. */
  title?: string | null;
  /** Момент создания; по умолчанию — текущее время процесса. */
  createdAt?: Date;
}

/** Поля фиксации успешного подтверждения записи в главу. */
export interface DictationTextConfirmation {
  chapterId: string;
  variant: DictationTextVariant;
  addedWords: number;
  confirmedAt: Date;
}

/**
 * Русское сообщение для автора, когда подтверждение без явной главы не нашло
 * целевую главу (её не было или она удалена): текст сохранён черновиком.
 */
export const DRAFT_SAVED_MESSAGE =
  "Целевая глава не выбрана или удалена. Текст сохранён как черновик.";

/** Максимальная длина названия черновика в code points. */
export const DICTATION_TITLE_MAX_LENGTH = 200;

/** Русское сообщение для автора, когда название черновика длиннее лимита. */
export const DICTATION_TITLE_TOO_LONG_MESSAGE =
  "Название черновика длиннее 200 символов";

/** Название черновика длиннее `DICTATION_TITLE_MAX_LENGTH` code points. */
export class DictationTitleTooLongError extends Error {
  override readonly name = "DictationTitleTooLongError";
  readonly code = "title_too_long" as const;

  constructor() {
    super(DICTATION_TITLE_TOO_LONG_MESSAGE);
  }
}

/**
 * Нормализует название черновика: `null`, пустая и пробельная строка дают
 * `null`, иначе — строку без крайних пробелов длиной 0…200 code points.
 *
 * @throws {DictationTitleTooLongError} если название длиннее 200 code points.
 */
export function normalizeDictationTitle(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const title = value.trim();
  if (title === "") {
    return null;
  }
  if ([...title].length > DICTATION_TITLE_MAX_LENGTH) {
    throw new DictationTitleTooLongError();
  }
  return title;
}

/** Нормализует поисковый запрос: `undefined` и пробелы дают пустую строку. */
export function normalizeDictationSearchQuery(query: string | undefined): string {
  return query?.trim() ?? "";
}

/**
 * Итог подтверждения: текст дописан в главу или (если целевая глава удалена
 * либо её не было) запись сохранена черновиком.
 */
export type DictationConfirmOutcome =
  | {
      kind: "appended";
      textId: string;
      chapter: Chapter;
      variant: DictationTextVariant;
      addedWords: number;
      confirmedAt: Date;
    }
  | {
      kind: "draft_saved";
      textId: string;
      text: DictationText;
      message: string;
    };

/** Пустой результат ASR: запись не создаётся, глава не меняется. */
export class EmptyDictationTextError extends Error {
  override readonly name = "EmptyDictationTextError";
  readonly code = "empty_result" as const;

  constructor() {
    super("пустой результат распознавания");
  }
}

/** Запрошен вариант `formatted`, но готового непустого текста ещё нет. */
export class FormatNotReadyError extends Error {
  override readonly name = "FormatNotReadyError";
  readonly code = "format_not_ready" as const;

  constructor() {
    super("отформатированный текст ещё не готов");
  }
}

/**
 * Запись не найдена, удалена или принадлежит другому автору. Текст сообщения
 * одинаков для всех случаев и не содержит id и данных рукописи.
 */
export class DictationTextNotFoundError extends Error {
  override readonly name = "DictationTextNotFoundError";
  readonly code = "not_found" as const;

  constructor() {
    super("текст не найден");
  }
}

/**
 * Активная запись: не подтверждённая и не удалённая. Пока подтверждение
 * захвачено, `confirmedAt` уже заполнен, поэтому параллельный запрос не увидит
 * строку в активном списке и не начнёт второе подтверждение.
 */
export function isActiveDictationText(text: DictationText): boolean {
  return text.deletedAt === null && text.confirmedAt === null;
}

/** Оставляет только активные записи владельца (порядок сохраняется). */
export function activeDictationTexts(
  texts: readonly DictationText[],
): DictationText[] {
  return texts.filter(isActiveDictationText);
}

/** Итоговое подтверждение (tombstone с выбранным вариантом). */
export function isConfirmedDictationText(text: DictationText): boolean {
  return text.confirmedAt !== null && text.confirmedVariant !== null;
}

/**
 * Перевод в черновик: меняет только состояние и `updatedAt`, не сбрасывая
 * готовый `formatted_text` и этап форматирования. Подтверждённая или удалённая
 * запись остаётся неизменной (`null`).
 */
export function markDictationTextDraft(
  text: DictationText,
  now: Date,
): DictationText | null {
  if (!isActiveDictationText(text)) {
    return null;
  }
  return { ...text, state: "draft", updatedAt: now };
}

/** Готов ли отформатированный вариант к подтверждению. */
export function isFormattedDictationTextReady(text: DictationText): boolean {
  return (
    text.formatStatus === "ready" &&
    text.formattedText !== null &&
    text.formattedText.trim() !== ""
  );
}

/** Можно ли поставить (или повторить) фоновое форматирование активной записи. */
export function canRequestDictationFormatting(text: DictationText): boolean {
  return (
    isActiveDictationText(text) &&
    (text.formatStatus === "idle" ||
      text.formatStatus === "failed" ||
      text.formatStatus === "ready")
  );
}

/**
 * Текст выбранного варианта для подтверждения. `formatted` доступен только
 * при готовом непустом результате; у подтверждённой/удалённой записи текста
 * уже нет (`null`).
 */
export function resolveDictationTextVariant(
  text: DictationText,
  variant: DictationTextVariant,
): string | null {
  if (!isActiveDictationText(text)) {
    return null;
  }
  if (variant === "formatted") {
    return isFormattedDictationTextReady(text) ? text.formattedText : null;
  }
  return text.rawText.trim() === "" ? null : text.rawText;
}
