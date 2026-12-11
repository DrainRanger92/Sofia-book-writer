/**
 * Порт распознавания речи (specs/002-mvp/plan.md §5.2).
 *
 * Сценарии диктовки не ходят в сеть: они отдают аудио порту, а реализация
 * (Gemini Transcribe 1 с fallback на Groq Whisper) живёт в `adapters/`.
 * Провайдеры и их ошибки переводятся в `TranscriptionError`, поэтому сбой
 * расшифровки не меняет главу и не теряет аудио.
 */

/** Язык расшифровки по умолчанию: русский (plan §5.2). */
export const ASR_LANGUAGE = "ru-RU";

export interface TranscribeInput {
  /** Содержимое аудиофайла целиком: провайдер получает его inline. */
  data: Uint8Array;
  /** MIME сохранённого файла (например, `audio/ogg`); не доверенный для пути. */
  mimeType: string;
  /** Длительность в секундах: только для логов и бюджета, в запрос не идёт. */
  durationSec: number;
  /** Код языка; по умолчанию `ru-RU`. */
  language?: string;
}

export interface Transcript {
  /** Текст расшифровки — дальше он идёт в LLM-форматирование (T-008). */
  text: string;
  /** Модель, реально ответившая: Gemini или fallback Groq (`fragments.asr_model`). */
  model: string;
}

/**
 * Контракт ASR. Ошибки — `TranscriptionError` из `domain/errors.ts`: по нему
 * сценарий отличает «расшифровать не удалось» от ошибок ввода и не меняет главу.
 */
export interface AsrPort {
  transcribe(input: TranscribeInput): Promise<Transcript>;
}
