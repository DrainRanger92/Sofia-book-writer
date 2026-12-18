/**
 * Порт LLM: форматирование расшифровки и план правки (specs/002-mvp/plan.md §5.3).
 *
 * Сценарии диктовки и правок работают только через этот контракт: они не
 * импортируют `fetch`, Gemini или Telegram. Реализация — `adapters/llm.ts`
 * (Gemini 4 Hydrogen с валидацией ответа `zod`), в тестах — фейк.
 *
 * `EditPlan` и его операции переэкспортируются отсюда, чтобы сервис правок
 * (T-010) импортировал типы из одного места и не зависел от адаптера.
 */
import type { EditPlan } from "../domain/types.js";

export type { EditOperation, EditPlan } from "../domain/types.js";

export interface PlanEditInput {
  /** Команда автора голосом или текстом («сократи второй абзац»). */
  instruction: string;
  /** Текущий текст активной главы; модель видит его, но не меняет. */
  chapterText: string;
  /**
   * Необязательная область правки: 0-based индекс абзаца главы. Если задан,
   * промпт и проверка плана разрешают менять только этот абзац.
   */
  paragraphIndex?: number;
}

/**
 * Контракт LLM. Ошибки — `PlanningError` из `domain/errors.ts`: сценарий
 * отличает сбой LLM от ошибок ввода и не меняет главу.
 */
export interface LlmPort {
  /**
   * Приводит расшифровку к русскому тексту с пунктуацией и абзацами: сохраняет
   * смысл, убирает слова-заполнители и не добавляет новых фактов.
   */
  formatTranscript(rawText: string): Promise<string>;

  /**
   * Строит детерминированно применимый план правки: `previewText` и `baseHash`
   * считает приложение, а не модель.
   */
  planEdit(input: PlanEditInput): Promise<EditPlan>;
}
