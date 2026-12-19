/**
 * API не подтверждённых текстов и черновиков TMA (specs/007-dictation-drafts/
 * plan.md §6.2, §7.3, 007/T-006; specs/009-tma-prototype-redesign/plan.md §7.4,
 * 009/T-013).
 *
 * Тонкая обёртка над общим `ApiClient`: пути, query поиска и обязательный
 * `Idempotency-Key` мутирующих POST (`format`, `draft`, `confirm`) живут здесь,
 * а экраны не собирают URL и заголовки вручную. `PATCH` переименования и
 * `DELETE` идемпотентны по смыслу и ключа не требуют. Типы запросов и ответов
 * берутся из общих контрактов (`import type`, без серверного кода и
 * дублирования полей): `title: string | null` в списке и деталях.
 *
 * Ключи кэша TanStack Query: у списка с поиском ключ `["dictation-texts", q]`,
 * а инвалидация и обновление всех вариантов идут по префиксу
 * `["dictation-texts"]`, общему с меню-переплётом.
 */
import type {
  DictationTextConfirmRequest,
  DictationTextConfirmResponse,
  DictationTextDetailResponse,
  DictationTextDraftResponse,
  DictationTextFormatResponse,
  DictationTextsListResponse,
  DictationTextTitleRequest,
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

/**
 * Префикс всех кэшей списков черновиков: `["dictation-texts"]`. По нему идут
 * инвалидация и обновление списков с любым поисковым запросом, а также общий
 * с меню-переплётом кэш счётчика.
 */
export const dictationTextsQueryKey = ["dictation-texts"] as const;

/** Ключ списка для конкретного поискового запроса: `["dictation-texts", q]`. */
export const dictationTextsListQueryKey = (q: string) =>
  ["dictation-texts", q] as const;

/** Ключ деталей одного текста: раскрытие полного текста без обрезки. */
export const dictationTextQueryKey = (textId: string) =>
  ["dictation-text", textId] as const;

export interface DictationTextsListOptions extends RequestOptions {
  /** Поисковый запрос `q`; пустой/отсутствующий возвращает весь список. */
  q?: string | undefined;
}

export interface DictationTextsApi {
  /**
   * `GET /api/dictation/texts[?q=…]`: активные записи владельца, новые первыми.
   * Непустой `q` кодируется в query и ищется на сервере.
   */
  list(options?: DictationTextsListOptions): Promise<DictationTextsListResponse>;
  /** `GET /api/dictation/texts/:textId`: полный текст, статус и цель записи. */
  detail(
    textId: string,
    options?: RequestOptions,
  ): Promise<DictationTextDetailResponse>;
  /**
   * `PATCH /api/dictation/texts/:textId`: `{ title }`; `null` и пустая строка
   * очищают название. Маршрут идемпотентен и не требует `Idempotency-Key`.
   */
  rename(
    textId: string,
    title: string | null,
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

function listPath(q: string | undefined): string {
  const base = dictationTextsPath();
  if (q === undefined || q === "") {
    return base;
  }
  return `${base}?q=${encodeURIComponent(q)}`;
}

export function createDictationTextsApi(
  client: ApiClient,
): DictationTextsApi {
  return {
    list: ({ q, ...options } = {}) =>
      client.get<DictationTextsListResponse>(listPath(q), options),
    detail: (textId, options = {}) =>
      client.get<DictationTextDetailResponse>(
        dictationTextDetailPath(textId),
        options,
      ),
    rename: (textId, title, options = {}) => {
      const body: DictationTextTitleRequest = { title };
      return client.patch<DictationTextDetailResponse>(
        dictationTextDetailPath(textId),
        body,
        options,
      );
    },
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
