/**
 * Диктовка: склейка отформатированного текста с главой, журнал фрагментов и
 * прогоны метрик (specs/002-mvp/plan.md §4, §5.4).
 *
 * Канонический текст главы — `chapters.text`; каждый добавленный фрагмент
 * отделяется ровно одной пустой строкой, чтобы абзацы разных диктовок не
 * слипались. `fragments` — append-only журнал источников (`voice`/`text`).
 *
 * Модуль чистый: здесь нет БД, Telegram и внешних вызовов, поэтому правило
 * склейки проверяется юнит-тестом.
 */
import { countWords } from "./word-count.js";

/** Разделитель фрагментов в главе: ровно одна пустая строка. */
export const FRAGMENT_SEPARATOR = "\n\n";

/** Источник фрагмента: голосовое сообщение или текст. */
export type FragmentSource = "voice" | "text";

/**
 * Статус прогона диктовки в `dictation_runs`. Значения фиксированы и не содержат
 * данных автора: по ним строятся метрики p50/p95 и диагностика ошибок.
 * - `ok` — текст добавлен в главу;
 * - `unformatted` — исчерпана дневная квота LLM: в главу или
 *   `pending_dictations` попала сырая расшифровка ASR либо исходный текст без
 *   форматирования;
 * - `asr-error` / `llm-error` — сбой распознавания или форматирования, глава и
 *   фрагменты не изменяются;
 * - `no-active-chapter` — добавлять некуда (выбор главы — T-019);
 * - `empty-result` — модель вернула пустую строку, глава не изменена;
 * - `recognized` — голосовая диктовка TMA: выполнен только ASR, распознанный
 *   текст сохранён в `dictation_texts` как не подтверждённый, глава не менялась
 *   (specs/007-dictation-drafts/plan.md §6.1).
 */
export type DictationStatus =
  | "ok"
  | "unformatted"
  | "asr-error"
  | "llm-error"
  | "no-active-chapter"
  | "empty-result"
  | "recognized";

/** Запись журнала фрагментов главы. */
export interface Fragment {
  id: string;
  chapterId: string;
  source: FragmentSource;
  /** Отформатированный текст, добавленный в главу. */
  text: string;
  /** Модель ASR для голосового фрагмента; у текста — `null`. */
  asrModel: string | null;
  /** Исходное аудио для голосового фрагмента; у текста — `null`. */
  audioFileId: string | null;
  createdAt: Date;
}

export interface NewFragment {
  chapterId: string;
  source: FragmentSource;
  text: string;
  asrModel: string | null;
  audioFileId: string | null;
}

/** Прогон диктовки: метрики шагов и итоговый статус. */
export interface DictationRun {
  id: string;
  authorId: string;
  audioFileId: string | null;
  /** Время скачивания голосового; `null` у текста и при ошибке до скачивания. */
  downloadMs: number | null;
  /** Время ASR; `null`, если шаг не выполнялся (текст или ошибка до ASR). */
  asrMs: number | null;
  /** Время LLM-форматирования; `null`, если шаг не выполнялся. */
  llmMs: number | null;
  /** Полное время обработки, включая скачивание, ASR и LLM. */
  totalMs: number;
  status: DictationStatus;
  createdAt: Date;
}

export interface NewDictationRun {
  audioFileId: string | null;
  downloadMs: number | null;
  asrMs: number | null;
  llmMs: number | null;
  totalMs: number;
  status: DictationStatus;
}

/**
 * Отложенная расшифровка: отформатированный текст, который некуда было
 * добавить, потому что у автора нет активной книги или главы. Живёт до
 * `expires_at` и применяется один раз — при выборе главы.
 */
export interface PendingDictation {
  id: string;
  authorId: string;
  /** Отформатированный текст, готовый к добавлению в главу. */
  text: string;
  createdAt: Date;
  expiresAt: Date;
  /** Момент применения к главе; `null` — текст ещё ждёт выбора. */
  consumedAt: Date | null;
}

export interface NewPendingDictation {
  text: string;
  createdAt: Date;
  /** `createdAt + PENDING_TTL_MINUTES`. */
  expiresAt: Date;
}

/**
 * Просрочена ли отложенная расшифровка. Граница включительная: в момент
 * `expires_at` текст уже недоступен, поэтому опоздавшее нажатие кнопки не
 * добавляет его в главу.
 */
export function isPendingExpired(pending: PendingDictation, now: Date): boolean {
  return pending.expiresAt.getTime() <= now.getTime();
}

/**
 * Добавляет фрагмент в конец текста главы через пустую строку. Пустая глава
 * принимает фрагмент без ведущих переводов строки; пустой фрагмент ничего не
 * меняет (его не должно быть: такой результат — статус `empty-result`).
 */
export function appendFragment(currentText: string, addition: string): string {
  const fragment = addition.trim();
  if (fragment === "") {
    return currentText;
  }
  const current = currentText.replace(/\s+$/u, "");
  if (current.trim() === "") {
    return fragment;
  }
  return `${current}${FRAGMENT_SEPARATOR}${fragment}`;
}

/** Сколько слов добавил фрагмент: объём считается по отформатированному тексту. */
export function fragmentWordCount(addition: string): number {
  return countWords(addition);
}
