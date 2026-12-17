/**
 * Обработчики диктовки TMA (specs/003-tma/plan.md §4.2, §4.4, T-010;
 * голос TMA — specs/007-dictation-drafts/plan.md §6.1, 007/T-005):
 * `POST /api/dictation/audio|text`, `GET /api/dictation/pending`,
 * `POST /api/dictation/pending/apply`.
 *
 * Бизнес-логики здесь нет: владелец приходит из проверенной подписи `initData`
 * (`context.author()`), сценарий выполняет `DictationService` — тот же, что у
 * голосового из бота. Отличается только вход: вместо `file_id` Telegram тело
 * запроса (сырое аудио) с заголовками `Content-Type` и `X-Audio-Duration-Sec`.
 *
 * Тело аудио читает `readAudioBody`: лимит `TMA_AUDIO_MAX_BYTES`, временный
 * `.part`-файл удаляется до ответа при успехе, `413`, `408`, обрыве и ошибке
 * записи. Аудио и путь к файлу клиенту не возвращаются.
 *
 * Голос TMA (`POST /api/dictation/audio`) выполняет только ASR и сохраняет
 * распознанный текст в `dictation_texts` как не подтверждённый: успех —
 * `{ status: "recognized", text: DictationTextDetail }`. LLM не вызывается,
 * глава, фрагменты и `pending_dictations` не меняются. Ошибка ASR — `502
 * asr_failed`, пустой результат — `422 empty_result`, одновременная активная
 * диктовка того же автора — `409 busy`; `Idempotency-Key` сохраняет ответ и не
 * создаёт дубль текста.
 *
 * Текстовая диктовка (`POST /api/dictation/text`) не изменилась: успех —
 * `{ status, addedWords, chapter, pending, formatted, notice }` с обновлённой
 * главой или отложенным текстом; ошибки ASR/LLM — `502` с освобождённым
 * `Idempotency-Key`; при исчерпанной дневной квоте — `200` с `formatted: false`
 * и русским `notice` (T-035).
 */
import {
  DICTATION_QUOTA_NOTICE,
  DICTATION_TEXT_REQUIRED_MESSAGE,
  dictationTextRequestSchema,
  pendingApplyRequestSchema,
  type DictationAudioResponse,
  type DictationResponse,
  type PendingApplyResponse,
  type PendingDictationState,
} from "../../../api/contracts.js";
import type {
  DictationResult,
  DictationService,
} from "../../../services/dictation.js";
import { audioIntakeError, readAudioUpload } from "../audio-upload.js";
import { toApiChapterText, toApiDictationTextDetail } from "../dto.js";
import {
  ASR_FAILED_MESSAGE,
  AUDIO_UNAVAILABLE_MESSAGE,
  ApiError,
  DICTATION_BUSY_MESSAGE,
  EMPTY_RESULT_MESSAGE,
  LLM_FAILED_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "../errors.js";
import type { ApiRequestContext, ApiResponse, ApiRoute } from "../router.js";
import { parseApiInput } from "../validation.js";

export interface DictationHandlersDeps {
  /** Сервис диктовки; без базы/провайдеров его нет — маршруты отвечают 503. */
  dictation: DictationService | undefined;
}

/** Модуль диктовки в таблице маршрутов API. */
export function createDictationRoutes({
  dictation,
}: DictationHandlersDeps): ApiRoute[] {
  /** Без базы и провайдеров диктовки нет: это недоступность TMA. */
  function requireService(): DictationService {
    if (dictation === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    return dictation;
  }

  return [
    {
      method: "POST",
      pattern: "/api/dictation/audio",
      handler: (context) => handleDictationAudio(requireService(), context),
    },
    {
      method: "POST",
      pattern: "/api/dictation/text",
      handler: (context) => handleDictationText(requireService(), context),
    },
    {
      method: "GET",
      pattern: "/api/dictation/pending",
      handler: (context) => getPendingState(requireService(), context),
    },
    {
      method: "POST",
      pattern: "/api/dictation/pending/apply",
      handler: (context) => applyPending(requireService(), context),
    },
  ];
}

/**
 * `POST /api/dictation/audio`: сырое аудио из WebView → ASR → не подтверждённый
 * текст в `dictation_texts` (007/T-005).
 *
 * Заголовки проверяются до чтения тела: неподдерживаемый MIME или длительность
 * вне 1…600 с не должны приниматься 20 МБ данных. Окончательная проверка
 * MIME/длительности/размера остаётся в `IntakeService.handleAudioUpload` —
 * именно он гарантирует, что файл и запись `audio_files` не появятся при
 * отказе. Глава и `pending_dictations` этим маршрутом не меняются.
 */
async function handleDictationAudio(
  dictation: DictationService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const upload = await readAudioUpload(context);
  const author = await context.author();
  const result = await dictation.handleAudio(author, upload);
  return dictationResponse(result);
}

/** `POST /api/dictation/text`: текст проходит ту же LLM-нормализацию. */
async function handleDictationText(
  dictation: DictationService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const input = parseApiInput(
    dictationTextRequestSchema,
    await context.jsonBody(),
  );
  const author = await context.author();
  const result = await dictation.handleText(author, input.text);
  return dictationResponse(result);
}

/** `GET /api/dictation/pending`: состояние отложенного текста автора. */
async function getPendingState(
  dictation: DictationService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const author = await context.author();
  const state = await dictation.getPendingState(author.id);
  const body: PendingDictationState = {
    kind: state.kind,
    expiresAt: state.kind === "none" ? null : state.expiresAt.toISOString(),
  };
  return { status: 200, body };
}

/**
 * `POST /api/dictation/pending/apply`: применяет отложенный текст к выбранной
 * главе владельца ровно один раз. Чужая или несуществующая глава — одинаковый
 * `404 not_found` без названий и id.
 */
async function applyPending(
  dictation: DictationService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const input = parseApiInput(
    pendingApplyRequestSchema,
    await context.jsonBody(),
  );
  const author = await context.author();
  const result = await dictation.applyPending(author.id, input.chapterId);

  switch (result.kind) {
    case "applied": {
      const body: PendingApplyResponse = {
        kind: "applied",
        chapter: toApiChapterText(result.chapter),
        addedWords: result.addedWords,
        expiresAt: null,
      };
      return { status: 200, body };
    }
    case "expired": {
      const body: PendingApplyResponse = {
        kind: "expired",
        chapter: null,
        addedWords: 0,
        expiresAt: result.expiresAt.toISOString(),
      };
      return { status: 200, body };
    }
    case "none": {
      const body: PendingApplyResponse = {
        kind: "none",
        chapter: null,
        addedWords: 0,
        expiresAt: null,
      };
      return { status: 200, body };
    }
  }
}

/**
 * Результат диктовки → HTTP-ответ. `recognized` (голос TMA) отдаёт детали
 * не подтверждённого текста из `dictation_texts`; `saved` (текст) — обновлённую
 * главу целиком (текст и объём), `pending-saved` — TTL ожидающего текста.
 * Деградация из-за квоты (`formatted: false`) — всё равно `200`: текст уже
 * сохранён, а ответ несёт русское предупреждение `notice`. Остальные ошибки
 * распознавания и форматирования — `502` без изменения главы:
 * `Idempotency-Key` освобождается слоем идемпотентности, повтор разрешён.
 */
function dictationResponse(result: DictationResult): ApiResponse {
  switch (result.kind) {
    case "recognized": {
      const body: DictationAudioResponse = {
        status: "recognized",
        text: toApiDictationTextDetail(result.text, result.target),
      };
      return { status: 200, body };
    }
    case "saved": {
      const body: DictationResponse = {
        status: "ok",
        addedWords: result.addedWords,
        chapter: toApiChapterText(result.chapter),
        pending: null,
        formatted: result.formatted,
        notice: result.formatted ? null : DICTATION_QUOTA_NOTICE,
      };
      return { status: 200, body };
    }
    case "pending-saved": {
      const body: DictationResponse = {
        status: "pending",
        addedWords: 0,
        chapter: null,
        pending: {
          expiresAt: result.expiresAt.toISOString(),
          words: result.savedWords,
        },
        formatted: result.formatted,
        notice: result.formatted ? null : DICTATION_QUOTA_NOTICE,
      };
      return { status: 200, body };
    }
    case "busy":
      throw new ApiError(409, "busy", DICTATION_BUSY_MESSAGE);
    case "asr-failed":
      throw new ApiError(502, "asr_failed", ASR_FAILED_MESSAGE);
    case "llm-failed":
      throw new ApiError(502, "llm_failed", LLM_FAILED_MESSAGE);
    case "audio-unavailable":
      throw new ApiError(409, "audio_unavailable", AUDIO_UNAVAILABLE_MESSAGE);
    case "empty-result":
      throw new ApiError(422, "empty_result", EMPTY_RESULT_MESSAGE);
    case "text-empty":
      throw new ApiError(400, "validation_error", DICTATION_TEXT_REQUIRED_MESSAGE);
    case "voice-rejected":
      throw audioIntakeError(result.reason.kind);
    case "audio-rejected":
      throw audioIntakeError(result.reason.kind);
  }
}
