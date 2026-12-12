/**
 * Приём аудио из WebView для TMA (T-010, T-011): заголовки и тело запроса.
 *
 * Диктовка и правка голосом получают аудио одинаково: `Content-Type`
 * (`audio/webm|audio/mp4|audio/ogg`, параметры `codecs` отбрасываются) и
 * `X-Audio-Duration-Sec` (1…600, из таймера MediaRecorder), затем тело с лимитом
 * `TMA_AUDIO_MAX_BYTES`. Заголовки проверяются до чтения тела: 20 МБ не должны
 * приниматься ради отказа. При ошибке заголовков тело дренируется, чтобы клиент
 * получил ответ, а не сброс соединения.
 */
import {
  AUDIO_DURATION_HEADER,
  AUDIO_DURATION_MESSAGE,
  AUDIO_EMPTY_MESSAGE,
  AUDIO_MIME_MESSAGE,
  audioDurationHeaderSchema,
} from "../../api/contracts.js";
import { normalizeAudioMimeType } from "../../domain/audio.js";
import type { AudioUploadInput } from "../../services/intake.js";
import type { AudioIntakeRejection, VoiceIntakeRejection } from "../../services/dictation.js";
import {
  ApiError,
  AUDIO_UPLOAD_FAILED_MESSAGE,
  INTERNAL_ERROR_MESSAGE,
  PAYLOAD_TOO_LARGE_MESSAGE,
} from "./errors.js";
import type { ApiRequestContext } from "./router.js";
import { parseApiInput } from "./validation.js";

/** Читает заголовки и тело загрузки; данные аудио остаются в памяти процесса. */
export async function readAudioUpload(
  context: ApiRequestContext,
): Promise<AudioUploadInput> {
  let durationSec: number;
  let mimeType: string;
  try {
    durationSec = parseAudioDuration(context);
    mimeType = parseAudioMimeType(context);
  } catch (error) {
    // Тело не читаем: дренируем его, чтобы клиент получил ответ на свой запрос.
    context.request.resume();
    throw error;
  }

  const body = await context.audioBody();
  return { data: body.data, mimeType, durationSec, uploadMs: body.receivedMs };
}

/**
 * Отказы входного слоя аудио (загрузка TMA и голосовое бота) → HTTP: лимиты
 * `400`/`413` с русским текстом, сбой записи — `500`. Неизвестный вариант не
 * роняет запрос: клиент получает общий отказ, детали остаются в логах сервиса.
 */
export function audioIntakeError(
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
    case "voice-missing-file":
    case "voice-download-failed":
      // Скачивание из Telegram: в HTTP-пути не выполняется, но отказ должен быть
      // понятным — это ошибка получения аудио, а не клиента.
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
