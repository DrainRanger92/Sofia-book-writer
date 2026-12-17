/**
 * API не подтверждённых текстов и черновиков TMA (specs/007-dictation-drafts/
 * plan.md §6.2, §7.3, 007/T-006).
 *
 * Тонкая обёртка над общим `ApiClient`: пути и обязательный `Idempotency-Key`
 * мутирующих действий (`format`, `draft`, `confirm`) живут здесь, а экран
 * «Черновики» не собирает URL и заголовки вручную. `DELETE` идемпотентен на
 * сервере и ключа не требует. Типы запросов и ответов берутся из общих
 * контрактов (`import type`, без серверного кода и дублирования полей).
 *
 * Ключи кэша TanStack Query тоже объявлены рядом с API: список и детали одной
 * записи обновляются точечно, поэтому действие с одним элементом не задевает
 * остальные.
 */
import type {
  DictationTextConfirmRequest,
  DictationTextConfirmResponse,
  DictationTextDetailResponse,
  DictationTextDraftResponse,
  DictationTextFormatResponse,
  DictationTextsListResponse,
} from "@contracts";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";
import {
  dictationTextConfirmPath,
  dictationTextDetailPath,
  dictationTextDraftPath,
  dictationTextFormatPath,
  dictationTextsPath,
} from "./dictation";

/** Ключ списка активных текстов и черновиков владельца. */
export const dictationTextsQueryKey = ["dictation-texts"] as const;

/** Ключ деталей одного текста: раскрытие полного текста без обрезки. */
export const dictationTextQueryKey = (textId: string) =>
  ["dictation-text", textId] as const;

export interface DictationTextsApi {
  /** `GET /api/dictation/texts`: активные записи владельца, новые первыми. */
  list(options?: RequestOptions): Promise<DictationTextsListResponse>;
  /** `GET /api/dictation/texts/:textId`: полный текст, статус и цель записи. */
  detail(
    textId: string,
    options?: RequestOptions,
  ): Promise<DictationTextDetailResponse>;
  /**
   * `POST /api/dictation/texts/:textId/format`: ставит фоновое форматирование
   * (`202`) и возвращает запись; ключ обязателен, повтор идемпотентен.
   */
  format(
    textId: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextFormatResponse>;
  /** `POST .../draft`: перевод в черновик, ключ обязателен. */
  saveDraft(
    textId: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextDraftResponse>;
  /**
   * `POST .../confirm`: запись выбранного варианта в целевую или выбранную
   * главу; повтор с тем же ключом не добавляет текст второй раз.
   */
  confirm(
    textId: string,
    input: DictationTextConfirmRequest,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<DictationTextConfirmResponse>;
  /** `DELETE /api/dictation/texts/:textId`: мягкое удаление записи (`204`). */
  remove(textId: string, options?: RequestOptions): Promise<void>;
}

export function createDictationTextsApi(
  client: ApiClient,
): DictationTextsApi {
  return {
    list: (options = {}) =>
      client.get<DictationTextsListResponse>(dictationTextsPath(), options),
    detail: (textId, options = {}) =>
      client.get<DictationTextDetailResponse>(
        dictationTextDetailPath(textId),
        options,
      ),
    format: (textId, idempotencyKey, options = {}) =>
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
    confirm: (textId, input, idempotencyKey, options = {}) =>
      client.post<DictationTextConfirmResponse>(
        dictationTextConfirmPath(textId),
        {
          variant: input.variant,
          ...(input.chapterId === undefined
            ? {}
            : { chapterId: input.chapterId }),
        },
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    remove: (textId, options = {}) =>
      client.delete<void>(dictationTextDetailPath(textId), options),
  };
}
