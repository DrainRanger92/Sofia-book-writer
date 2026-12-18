/**
 * API правок мини-приложения (specs/003-tma/plan.md §4, §5.2, T-015).
 *
 * Обёртка над `ApiClient` для готовой вертикали правок (T-011, T-012):
 * инструкция текстом или голосом → предпросмотр со `summary` и затронутым
 * фрагментом → применение, отказ или отмена последней правки. Пути и
 * обязательный `Idempotency-Key` предложения живут здесь, а экран не собирает
 * URL и заголовки вручную.
 *
 * Аудио уходит отдельным `AudioUploader` (`api/upload.ts`) на
 * `POST /api/edits/audio`: XHR нужен для прогресса и `abort()`, а заголовки
 * `Content-Type` и `X-Audio-Duration-Sec` ставит загрузчик.
 *
 * Решение по правке `Idempotency-Key` не требует (ADR-011): применение, отказ и
 * отмена идемпотентны условным статусом и compare-and-set по тексту.
 *
 * Типы — из общих контрактов (`import type`, без серверного кода и `zod`).
 */
import type {
  EditApplyResponse,
  EditPreviewResponse,
  EditRejectResponse,
  EditUndoResponse,
} from "@contracts";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";

export const EDITS_PATH = "/api/edits";

/** Заголовок голосовой правки: 0-based индекс выбранного абзаца. */
export const EDIT_PARAGRAPH_INDEX_HEADER = "X-Edit-Paragraph-Index";

/** `POST /api/edits/text`: `{ instruction, paragraphIndex? }` под `Idempotency-Key`. */
export const EDITS_TEXT_PATH = `${EDITS_PATH}/text`;

/** `POST /api/edits/audio`: сырое аудио, заголовки ставит загрузчик. */
export const EDITS_AUDIO_PATH = `${EDITS_PATH}/audio`;

/** `POST /api/edits/undo`: отмена последней применённой правки активной главы. */
export const EDITS_UNDO_PATH = `${EDITS_PATH}/undo`;

/** `GET /api/edits/:editId`: предпросмотр сохранённой правки. */
export function editPath(editId: string): string {
  return `${EDITS_PATH}/${encodeURIComponent(editId)}`;
}

/** `POST /api/edits/:editId/apply`: применить план одной транзакцией. */
export function editApplyPath(editId: string): string {
  return `${editPath(editId)}/apply`;
}

/** `POST /api/edits/:editId/reject`: отказаться, не меняя текст главы. */
export function editRejectPath(editId: string): string {
  return `${editPath(editId)}/reject`;
}

export interface EditsApi {
  /**
   * `POST /api/edits/text`: план для активной главы по текстовой инструкции.
   * Ключ обязателен: повтор после обрыва получает ту же правку, а не вторую.
   */
  proposeText(
    instruction: string,
    idempotencyKey: string,
    options?: RequestOptions & { paragraphIndex?: number },
  ): Promise<EditPreviewResponse>;
  /** `GET /api/edits/:editId`: тот же предпросмотр после перезагрузки. */
  preview(editId: string, options?: RequestOptions): Promise<EditPreviewResponse>;
  /** `POST /api/edits/:editId/apply`: обновлённая глава с полным текстом. */
  apply(editId: string, options?: RequestOptions): Promise<EditApplyResponse>;
  /** `POST /api/edits/:editId/reject`: текст главы не меняется. */
  reject(editId: string, options?: RequestOptions): Promise<EditRejectResponse>;
  /** `POST /api/edits/undo`: восстановленная глава активного автора. */
  undo(options?: RequestOptions): Promise<EditUndoResponse>;
}

export function createEditsApi(client: ApiClient): EditsApi {
  return {
    proposeText: (instruction, idempotencyKey, options = {}) => {
      const { paragraphIndex, ...requestOptions } = options;
      return client.post<EditPreviewResponse>(
        EDITS_TEXT_PATH,
        paragraphIndex === undefined
          ? { instruction }
          : { instruction, paragraphIndex },
        {
          ...requestOptions,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      );
    },
    preview: (editId, options = {}) =>
      client.get<EditPreviewResponse>(editPath(editId), options),
    apply: (editId, options = {}) =>
      client.post<EditApplyResponse>(editApplyPath(editId), undefined, options),
    reject: (editId, options = {}) =>
      client.post<EditRejectResponse>(editRejectPath(editId), undefined, options),
    undo: (options = {}) => client.post<EditUndoResponse>(EDITS_UNDO_PATH, undefined, options),
  };
}
