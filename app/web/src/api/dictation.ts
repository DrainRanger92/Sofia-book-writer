/**
 * API диктовки мини-приложения (specs/003-tma/plan.md §4.2, §5.2, T-014).
 *
 * Текст, состояние отложенного текста и его применение идут через общий
 * `ApiClient`: пути и обязательный `Idempotency-Key` живут здесь, а экран не
 * собирает URL и заголовки вручную. Аудио уходит отдельным `AudioUploader`
 * (`api/upload.ts`): XHR нужен для прогресса загрузки и `abort()`.
 *
 * Ответ обоих видов диктовки один и тот же (`DictationResponse`): обновлённая
 * глава с полным текстом и объёмом либо отложенный текст, если активной главы
 * нет. Поля `formatted` и `notice` из общего контракта сообщают о деградации
 * форматирования при квоте LLM (`200`, текст уже сохранён), поэтому экран не
 * считает такой ответ ошибкой. Типы — из общих контрактов (`import type`, без
 * серверного кода и без дублирования полей).
 */
import type {
  DictationResponse,
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";

export const DICTATION_PATH = "/api/dictation";

/** `POST /api/dictation/audio`: сырое аудио, заголовки ставит загрузчик. */
export const DICTATION_AUDIO_PATH = `${DICTATION_PATH}/audio`;

/** `POST /api/dictation/text`: `{ text }` под `Idempotency-Key`. */
export function dictationTextPath(): string {
  return `${DICTATION_PATH}/text`;
}

/** `GET /api/dictation/pending`: есть ли у автора отложенный текст. */
export function pendingDictationPath(): string {
  return `${DICTATION_PATH}/pending`;
}

/** `POST /api/dictation/pending/apply`: `{ chapterId }` без ключа. */
export function pendingApplyPath(): string {
  return `${DICTATION_PATH}/pending/apply`;
}

export interface DictationApi {
  /**
   * `POST /api/dictation/text`: текстовая диктовка через LLM в активную главу.
   * Ключ mandatory: повтор не добавляет текст второй раз. При квоте LLM ответ
   * `200` с `formatted: false` и `notice` — текст сохранён без форматирования.
   */
  text(
    text: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationResponse>;
  /** `GET /api/dictation/pending`: отложенный текст и его TTL. */
  pending(options?: RequestOptions): Promise<PendingDictationState>;
  /**
   * `POST /api/dictation/pending/apply`: применяет отложенный текст к
   * выбранной главе один раз (`applied`/`expired`/`none`).
   */
  applyPending(
    chapterId: string,
    options?: RequestOptions,
  ): Promise<PendingApplyResponse>;
}

export function createDictationApi(client: ApiClient): DictationApi {
  return {
    text: (text, idempotencyKey, options = {}) =>
      client.post<DictationResponse>(
        dictationTextPath(),
        { text },
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    pending: (options = {}) =>
      client.get<PendingDictationState>(pendingDictationPath(), options),
    applyPending: (chapterId, options = {}) =>
      client.post<PendingApplyResponse>(
        pendingApplyPath(),
        { chapterId },
        options,
      ),
  };
}
