/**
 * Обработчики диктовки TMA (specs/003-tma/plan.md §4.2, §4.4, T-010):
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
 * Успех — `{ status, addedWords, chapter, pending }`: обновлённая глава с
 * текстом и объёмом приходит одним ответом, без второго запроса. Ошибки
 * ASR/LLM — `502` без изменения главы и с освобождённым `Idempotency-Key`,
 * поэтому отправку можно повторить.
 */
import {
  AUDIO_DURATION_HEADER,
  AUDIO_DURATION_MESSAGE,
  AUDIO_EMPTY_MESSAGE,
  AUDIO_MIME_MESSAGE,
  DICTATION_TEXT_REQUIRED_MESSAGE,
  audioDurationHeaderSchema,
  dictationTextRequestSchema,
  pendingApplyRequestSchema,
  type DictationResponse,
  type PendingApplyResponse,
  type PendingDictationState,
} from "../../../api/contracts.js";
import { normalizeAudioMimeType } from "../../../domain/audio.js";
import type {
  AudioIntakeRejection,
  DictationResult,
  DictationService,
  VoiceIntakeRejection,
} from "../../../services/dictation.js";
import { toApiChapterText } from "../dto.js";
import {
  ASR_FAILED_MESSAGE,
  AUDIO_UNAVAILABLE_MESSAGE,
  AUDIO_UPLOAD_FAILED_MESSAGE,
  ApiError,
  DICTATION_BUSY_MESSAGE,
  EMPTY_RESULT_MESSAGE,
  INTERNAL_ERROR_MESSAGE,
  LLM_FAILED_MESSAGE,
  PAYLOAD_TOO_LARGE_MESSAGE,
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
 * `POST /api/dictation/audio`: сырое аудио из WebView.
 *
 * Заголовки проверяются до чтения тела: неподдерживаемый MIME или длительность
 * вне 1…600 с не должны приниматься 20 МБ данных. Окончательная проверка
 * MIME/длительности/размера остаётся в `IntakeService.handleAudioUpload` —
 * именно он гарантирует, что файл и запись `audio_files` не появятся при
 * отказе.
 */
async function handleDictationAudio(
  dictation: DictationService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  let durationSec: number;
  let mimeType: string;
  try {
    durationSec = parseAudioDuration(context);
    mimeType = parseAudioMimeType(context);
  } catch (error) {
    // Тело не читаем: дренируем его, чтобы клиент получил ответ на свой
    // запрос, а не сброс соединения на большом аудио.
    context.request.resume();
    throw error;
  }
  const body = await context.audioBody();
  const author = await context.author();
  const result = await dictation.handleAudio(author, {
    data: body.data,
    mimeType,
    durationSec,
    uploadMs: body.receivedMs,
  });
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
 * Результат диктовки → HTTP-ответ. `saved` отдаёт обновлённую главу целиком
 * (текст и объём), `pending-saved` — TTL ожидающего текста. Ошибки
 * распознавания/форматирования — `502` без изменения главы: `Idempotency-Key`
 * освобождается слоем идемпотентности, повтор отправки разрешён.
 */
function dictationResponse(result: DictationResult): ApiResponse {
  switch (result.kind) {
    case "saved": {
      const body: DictationResponse = {
        status: "ok",
        addedWords: result.addedWords,
        chapter: toApiChapterText(result.chapter),
        pending: null,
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
      throw audioRejectionError(result.reason.kind);
    case "audio-rejected":
      throw audioRejectionError(result.reason.kind);
  }
}

/**
 * Отказы входного слоя: лимиты — 400/413 с русским текстом, сбой записи —
 * 500. Падать на неизвестном варианте не нужно: клиент получает общий отказ,
 * а детали остаются в логах сервиса.
 */
function audioRejectionError(
  kind: AudioIntakeRejection["kind"] | VoiceIntakeRejection["kind"],
): ApiError {
  switch (kind) {
    case "audio-too-long":
    case "voice-too-long":
      return new ApiError(400, "validation_error", AUDIO_DURATION_MESSAGE);
    case "audio-too-large":
    case "voice-too-large":
      return new ApiError(413, "payload_too_large", PAYLOAD_TOO_LARGE_MESSAGE);
    case "audio-unsupported-mime":
      return new ApiError(400, "validation_error", AUDIO_MIME_MESSAGE);
    case "audio-empty":
      return new ApiError(400, "validation_error", AUDIO_EMPTY_MESSAGE);
    case "audio-not-stored":
    case "voice-not-stored":
      return new ApiError(500, "internal_error", INTERNAL_ERROR_MESSAGE);
    default:
      // Скачивание из Telegram в TMA-пути не выполняется, но отказ должен быть
      // понятным: это ошибка получения аудио, а не клиента.
      return new ApiError(502, "audio_failed", AUDIO_UPLOAD_FAILED_MESSAGE);
  }
}

/** Длительность из заголовка: обязательна, целая, 1…600. */
function parseAudioDuration(context: ApiRequestContext): number {
  const header = context.request.headers[AUDIO_DURATION_HEADER];
  // Повтор заголовка неоднозначен: не выбираем одно из значений молча.
  const raw = Array.isArray(header) ? undefined : header;
  return parseApiInput(audioDurationHeaderSchema, raw);
}

/** MIME из `Content-Type`: только webm/mp4/ogg, параметры отбрасываются. */
function parseAudioMimeType(context: ApiRequestContext): string {
  const header = context.request.headers["content-type"];
  const mimeType = normalizeAudioMimeType(Array.isArray(header) ? undefined : header);
  if (mimeType === null) {
    throw new ApiError(400, "validation_error", AUDIO_MIME_MESSAGE);
  }
  return mimeType;
}
