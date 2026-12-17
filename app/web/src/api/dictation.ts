/**
 * API диктовки мини-приложения (specs/003-tma/plan.md §4.2, §5.2, T-014;
 * specs/007-dictation-drafts/plan.md §6.1–§6.2, 007/T-005).
 *
 * Текст, состояние отложенного текста и его применение идут через общий
 * `ApiClient`: пути и обязательный `Idempotency-Key` живут здесь, а экран не
 * собирает URL и заголовки вручную. Аудио уходит отдельным `AudioUploader`
 * (`api/upload.ts`): XHR нужен для прогресса загрузки и `abort()`.
 *
 * Голос TMA (`POST /api/dictation/audio`) отвечает только результатом ASR:
 * `{ status: "recognized", text }`, где `text` — детали не подтверждённого
 * текста из `dictation_texts`. Дальнейшие действия автора идут новыми
 * маршрутами: постановка фонового форматирования, черновик, подтверждение
 * записи в главу выбранным вариантом и удаление. Текстовая диктовка
 * (`POST /api/dictation/text`) сохраняет прежний контракт `DictationResponse`
 * с обновлённой главой или отложенным текстом и деградацией при квоте LLM.
 * Типы — из общих контрактов (`import type`, без серверного кода и без
 * дублирования полей).
 */
import type {
  DictationAudioResponse,
  DictationResponse,
  DictationTextConfirmRequest,
  DictationTextConfirmResponse,
  DictationTextDetailResponse,
  DictationTextDraftResponse,
  DictationTextFormatResponse,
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

/** `GET /api/dictation/texts`: активные не подтверждённые тексты владельца. */
export function dictationTextsPath(): string {
  return `${DICTATION_PATH}/texts`;
}

/** `GET|DELETE /api/dictation/texts/:textId`: детали и удаление записи. */
export function dictationTextDetailPath(textId: string): string {
  return `${DICTATION_PATH}/texts/${textId}`;
}

/** `POST /api/dictation/texts/:textId/format`: фоновая задача форматирования. */
export function dictationTextFormatPath(textId: string): string {
  return `${dictationTextDetailPath(textId)}/format`;
}

/** `POST /api/dictation/texts/:textId/draft`: перевод в черновик. */
export function dictationTextDraftPath(textId: string): string {
  return `${dictationTextDetailPath(textId)}/draft`;
}

/** `POST /api/dictation/texts/:textId/confirm`: запись выбранного варианта. */
export function dictationTextConfirmPath(textId: string): string {
  return `${dictationTextDetailPath(textId)}/confirm`;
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
  /** `GET /api/dictation/texts/:textId`: полный текст, статус и цель записи. */
  textDetail(
    textId: string,
    options?: RequestOptions,
  ): Promise<DictationTextDetailResponse>;
  /**
   * `POST /api/dictation/texts/:textId/format`: ставит фоновое форматирование
   * (`202`) и сразу возвращает запись; повтор идемпотентен по ключу.
   */
  formatText(
    textId: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextFormatResponse>;
  /** `POST /api/dictation/texts/:textId/draft`: перевод в черновик без глав. */
  saveDraft(
    textId: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextDraftResponse>;
  /**
   * `POST /api/dictation/texts/:textId/confirm`: записывает `raw` или
   * `formatted` в целевую (или явно выбранную) главу; повтор не дублирует
   * текст в главе.
   */
  confirmText(
    textId: string,
    input: DictationTextConfirmRequest,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextConfirmResponse>;
  /** `DELETE /api/dictation/texts/:textId`: мягкое удаление записи (`204`). */
  deleteText(textId: string, options?: RequestOptions): Promise<void>;
}

/** Тип ответа `POST /api/dictation/audio` для загрузчика и экрана. */
export type DictationAudioUploadResponse = DictationAudioResponse;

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
    textDetail: (textId, options = {}) =>
      client.get<DictationTextDetailResponse>(
        dictationTextDetailPath(textId),
        options,
      ),
    formatText: (textId, idempotencyKey, options = {}) =>
      client.post<DictationTextFormatResponse>(
        dictationTextFormatPath(textId),
        {},
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    saveDraft: (textId, idempotencyKey, options = {}) =>
      client.post<DictationTextDraftResponse>(
        dictationTextDraftPath(textId),
        {},
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    confirmText: (textId, input, idempotencyKey, options = {}) =>
      client.post<DictationTextConfirmResponse>(
        dictationTextConfirmPath(textId),
        { variant: input.variant, ...(input.chapterId === undefined ? {} : { chapterId: input.chapterId }) },
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    deleteText: (textId, options = {}) =>
      client.delete<void>(dictationTextDetailPath(textId), options),
  };
}
