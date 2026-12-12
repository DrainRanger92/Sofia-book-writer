/**
 * Идемпотентность HTTP API: ключ клиента, TTL результата и проверка ответа
 * перед сохранением (specs/003-tma/plan.md §4.4, §8).
 *
 * Ключ — UUID из заголовка `Idempotency-Key`. Сервер хранит готовый ответ 24 ч,
 * поэтому повтор после обрыва не создаёт вторую книгу, фрагмент или файл.
 * Резервирование считается зависшим через 120 с: упавший процесс не блокирует
 * автора навсегда. В сохраняемом ответе не может быть `initData`, токенов и
 * аудио — даже если обработчик случайно их вернул.
 */

/** Статус резервирования: операция ещё выполняется, готового ответа нет. */
export const API_REQUEST_RESERVED_STATUS = 0;

/** Сколько сервер хранит готовый ответ и резервирование. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Резервирование старше этого возраста может перехватить повторный запрос. */
export const IDEMPOTENCY_STALE_MS = 120 * 1000;

/** Канонический UUID: 8-4-4-4-12 hex-цифр. Другие формы отклоняются. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Разбирает значение заголовка. `null` — ключа нет, он не строка или это не
 * UUID; вызывающий слой отвечает `400 validation_error` и ничего не создаёт.
 * Возвращается нижний регистр, чтобы один и тот же ключ не стал двумя строками.
 */
export function parseIdempotencyKey(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

/** Момент истечения результата: `at + 24 ч` (или другой TTL в тестах). */
export function apiRequestExpiresAt(
  at: Date,
  ttlMs: number = IDEMPOTENCY_TTL_MS,
): Date {
  return new Date(at.getTime() + ttlMs);
}

/** В строке уже есть финальный ответ: `status` — сохранённый HTTP-статус. */
export function isCompletedApiRequest(status: number): boolean {
  return status !== API_REQUEST_RESERVED_STATUS;
}

/** Резервирование «зависло», если оно старше 120 с: процесс мог упасть. */
export function isStaleApiRequest(
  createdAt: Date,
  now: Date,
  staleMs: number = IDEMPOTENCY_STALE_MS,
): boolean {
  return now.getTime() - createdAt.getTime() > staleMs;
}

/**
 * Ключи, которых не должно быть в сохраняемом ответе. Сравнение идёт по
 * нормализованному имени (нижний регистр без `_`, `-` и пробелов), поэтому
 * `initData`, `init_data` и `INITDATA` считаются одним и тем же.
 */
const FORBIDDEN_RESPONSE_KEYS: ReadonlySet<string> = new Set([
  "initdata",
  "token",
  "tokens",
  "bottoken",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "secret",
  "password",
  "audio",
  "audiobase64",
  "audiodata",
  "audiobuffer",
  "rawaudio",
  "filecontent",
  "filedata",
]);

function isForbiddenResponseKey(key: string): boolean {
  return FORBIDDEN_RESPONSE_KEYS.has(key.toLowerCase().replace(/[-_\s]/g, ""));
}

function isBinary(value: unknown): boolean {
  return (
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    (typeof Buffer !== "undefined" && Buffer.isBuffer(value))
  );
}

/**
 * Готовит ответ к сохранению в `api_requests.response`: только JSON-значения,
 * без `initData`, токенов, аудио и других бинарных данных. Вырезанные поля не
 * восстанавливаются при повторе: клиент получает ровно сохранённый ответ.
 */
export function sanitizeIdempotentResponse(value: unknown): unknown {
  const sanitized = sanitizeValue(value);
  return sanitized === undefined ? null : sanitized;
}

function sanitizeValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("в ответе идемпотентности недопустимое число");
    }
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  // Аудио и прочие бинарные данные не сохраняются и не воспроизводятся.
  if (isBinary(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => sanitizeValue(entry))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isForbiddenResponseKey(key)) {
        continue;
      }
      const sanitized = sanitizeValue(entry);
      if (sanitized !== undefined) {
        result[key] = sanitized;
      }
    }
    return result;
  }
  // undefined, функции, символы и bigint в JSON-ответе не сохраняются.
  return undefined;
}
