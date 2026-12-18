/**
 * Загрузка аудио через XHR (specs/003-tma/plan.md §5.2, §6).
 *
 * `fetch` не даёт прогресс отправки, поэтому аудио уходит XHR: заголовки
 * `X-Telegram-Init-Data`, `Content-Type` и `X-Audio-Duration-Sec`, прогресс
 * через `upload.onprogress`, ограничение времени и `abort()` для отмены
 * записи. Разбор ошибок — тот же конверт, что у API-клиента.
 */
import {
  ABORTED_ERROR_MESSAGE,
  ApiError,
  IDEMPOTENCY_HEADER,
  INIT_DATA_HEADER,
  INVALID_RESPONSE_MESSAGE,
  NETWORK_ERROR_MESSAGE,
  TIMEOUT_ERROR_MESSAGE,
  UNKNOWN_ERROR_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  notifyUnauthorized,
} from "./client";
import { EDIT_PARAGRAPH_INDEX_HEADER } from "./edits";
import { getTelegramContext } from "../telegram/adapter";

/** Длительность аудио в секундах: сервер проверяет лимит 600 с до ASR. */
export const AUDIO_DURATION_HEADER = "X-Audio-Duration-Sec";
export { EDIT_PARAGRAPH_INDEX_HEADER };
export const DEFAULT_UPLOAD_TIMEOUT_MS = 180_000;
export const DEFAULT_AUDIO_PATH = "/api/dictation/audio";

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface UploadRequestOptions {
  /** Путь API; по умолчанию `POST /api/dictation/audio`. */
  path?: string;
  audio: Blob;
  contentType: string;
  durationSec: number;
  idempotencyKey?: string;
  /** Область голосовой правки: 0-based индекс абзаца; заголовок только при задании. */
  paragraphIndex?: number;
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface UploadHandle<T> {
  promise: Promise<T>;
  abort(): void;
}

/** Порт загрузчика: в тестах и e2e подменяется фейком без сети. */
export interface AudioUploader {
  upload<T>(request: UploadRequestOptions): UploadHandle<T>;
}

export interface XhrUploaderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  getInitData?: () => string;
  xhrFactory?: () => XMLHttpRequest;
}

const FALLBACK_MESSAGES: Readonly<Record<number, string>> = {
  400: "Некорректный запрос.",
  401: UNAUTHORIZED_MESSAGE,
  403: "Запрос отклонён.",
  404: "Не найдено.",
  409: "Запрос уже выполняется. Попробуйте ещё раз.",
  413: "Слишком большой запрос.",
  503: "Сервис временно недоступен.",
};

function fallbackMessage(status: number): string {
  return FALLBACK_MESSAGES[status] ?? UNKNOWN_ERROR_MESSAGE;
}

function parseEnvelope(text: string): { code: string; message: string } | null {
  try {
    const value: unknown = JSON.parse(text);
    if (
      typeof value === "object" &&
      value !== null &&
      "error" in value &&
      typeof value.error === "object" &&
      value.error !== null &&
      "code" in value.error &&
      "message" in value.error &&
      typeof value.error.code === "string" &&
      typeof value.error.message === "string"
    ) {
      return { code: value.error.code, message: value.error.message };
    }
    return null;
  } catch {
    return null;
  }
}

function progressPercent(loaded: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

export function createXhrUploader(options: XhrUploaderOptions = {}): AudioUploader {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  const getInitData = options.getInitData ?? (() => getTelegramContext().initData);

  return {
    upload<T>(request: UploadRequestOptions): UploadHandle<T> {
      const xhr = (options.xhrFactory ?? (() => new XMLHttpRequest()))();
      let settled = false;
      let removeAbortListener: (() => void) | undefined;

      const promise = new Promise<T>((resolve, reject) => {
        const settle = (callback: () => void): void => {
          if (settled) {
            return;
          }
          settled = true;
          removeAbortListener?.();
          callback();
        };
        const fail = (error: ApiError): void => {
          settle(() => reject(error));
        };
        const succeed = (value: T): void => {
          settle(() => resolve(value));
        };

        if (request.signal?.aborted) {
          fail(new ApiError(0, "aborted", ABORTED_ERROR_MESSAGE));
          return;
        }

        const path = request.path ?? DEFAULT_AUDIO_PATH;
        const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

        xhr.open("POST", url);
        xhr.withCredentials = false;
        xhr.timeout = request.timeoutMs ?? timeoutMs;
        xhr.setRequestHeader(INIT_DATA_HEADER, getInitData());
        xhr.setRequestHeader("Content-Type", request.contentType);
        xhr.setRequestHeader(
          AUDIO_DURATION_HEADER,
          String(Math.max(0, Math.round(request.durationSec))),
        );
        if (request.idempotencyKey) {
          xhr.setRequestHeader(IDEMPOTENCY_HEADER, request.idempotencyKey);
        }
        if (request.paragraphIndex !== undefined) {
          xhr.setRequestHeader(
            EDIT_PARAGRAPH_INDEX_HEADER,
            String(request.paragraphIndex),
          );
        }

        xhr.upload.onprogress = (event: ProgressEvent): void => {
          if (!request.onProgress) {
            return;
          }
          const total =
            event.lengthComputable && event.total > 0 ? event.total : request.audio.size;
          request.onProgress({
            loaded: event.loaded,
            total,
            percent: progressPercent(event.loaded, total),
          });
        };

        xhr.onload = (): void => {
          const text = xhr.responseText ?? "";
          if (xhr.status >= 200 && xhr.status < 300) {
            if (text === "") {
              succeed(undefined as T);
              return;
            }
            try {
              succeed(JSON.parse(text) as T);
            } catch {
              fail(new ApiError(xhr.status, "invalid_response", INVALID_RESPONSE_MESSAGE));
            }
            return;
          }
          const envelope = parseEnvelope(text);
          const error = new ApiError(
            xhr.status,
            envelope?.code ?? `http_${xhr.status}`,
            envelope?.message ?? fallbackMessage(xhr.status),
          );
          if (xhr.status === 401) {
            notifyUnauthorized(error);
          }
          fail(error);
        };
        xhr.onerror = (): void => {
          fail(new ApiError(0, "network_error", NETWORK_ERROR_MESSAGE));
        };
        xhr.ontimeout = (): void => {
          fail(new ApiError(0, "timeout", TIMEOUT_ERROR_MESSAGE));
        };
        xhr.onabort = (): void => {
          fail(new ApiError(0, "aborted", ABORTED_ERROR_MESSAGE));
        };

        if (request.signal) {
          const abort = (): void => {
            xhr.abort();
          };
          request.signal.addEventListener("abort", abort, { once: true });
          removeAbortListener = () => {
            request.signal?.removeEventListener("abort", abort);
          };
        }

        xhr.send(request.audio);
      });

      return {
        promise,
        abort: (): void => {
          if (!settled) {
            xhr.abort();
          }
        },
      };
    },
  };
}

/** Загрузчик по умолчанию: тот же origin и `initData` из адаптера. */
export const audioUploader: AudioUploader = createXhrUploader();
