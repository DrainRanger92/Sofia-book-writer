/**
 * Авторизация Telegram Mini App: проверка `initData` и Origin
 * (specs/003-tma/plan.md §4.1).
 *
 * `initData` — единственный источник владельца: подпись проверяется на каждом
 * запросе, `user.id` становится `telegram_id`. Поля `ownerId`, `userId` в теле,
 * query и URL не читаются, поэтому подделать владельца нельзя. Сама строка
 * `initData` не логируется и не сохраняется.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AuthorProfile } from "../../domain/types.js";

/** Заголовок с исходной строкой `initData`; не URL, чтобы не попасть в логи. */
export const INIT_DATA_HEADER = "x-telegram-init-data";

/** Максимальная длина `initData`: 8 КиБ, больше — отказ. */
export const INIT_DATA_MAX_BYTES = 8 * 1024;

/** Допустимое опережение серверных часов по `auth_date`. */
export const AUTH_FUTURE_TOLERANCE_SEC = 60;

export type InitDataFailure =
  | "missing"
  | "too-long"
  | "malformed"
  | "hash"
  | "expired"
  | "future"
  | "user";

/**
 * `initData` не прошла проверку. Причина нужна для логов без значений, а
 * наружу уходит один и тот же русский текст.
 */
export class InitDataError extends Error {
  override readonly name = "InitDataError";

  constructor(readonly reason: InitDataFailure) {
    super(`initData отклонена: ${reason}`);
  }
}

export interface VerifyInitDataOptions {
  botToken: string;
  /** Окно `auth_date` в секундах (`TMA_AUTH_MAX_AGE_SEC`). */
  maxAgeSec: number;
  /** Инъекция часов для тестов; по умолчанию `Date.now`. */
  now?: number;
}

/** Достаёт `initData` из заголовка, не доверяя массиву значений. */
export function initDataFromHeader(
  value: string | string[] | undefined,
): string | undefined {
  if (typeof value === "string") {
    return value === "" ? undefined : value;
  }
  if (Array.isArray(value) && value.length === 1) {
    return value[0] === "" ? undefined : value[0];
  }
  return undefined;
}

/**
 * Проверяет подпись `initData` и возвращает профиль автора.
 *
 * Алгоритм: `secret_key = HMAC_SHA256("WebAppData", bot_token)`, подпись —
 * `HMAC_SHA256(secret_key, data_check_string)` в hex, где `data_check_string` —
 * все поля кроме `hash` и `signature`, отсортированные по имени. Сравнение
 * подписи — `timingSafeEqual`. `auth_date` не старше окна и не из будущего
 * больше чем на минуту.
 *
 * @throws {InitDataError} если строки нет, она слишком длинная, подпись не
 * сходится, срок истёк/из будущего или в ней нет корректного `user`.
 */
export function verifyTelegramInitData(
  initData: string | undefined,
  options: VerifyInitDataOptions,
): AuthorProfile {
  if (initData === undefined || initData.trim() === "") {
    throw new InitDataError("missing");
  }
  if (Buffer.byteLength(initData, "utf8") > INIT_DATA_MAX_BYTES) {
    throw new InitDataError("too-long");
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (hash === null || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new InitDataError("hash");
  }
  const authDateRaw = params.get("auth_date");
  if (authDateRaw === null || !/^\d+$/.test(authDateRaw)) {
    throw new InitDataError("malformed");
  }
  const authDate = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    throw new InitDataError("malformed");
  }

  // `signature` появился в новых клиентах Telegram и в подпись не входит;
  // `hash` — сама подпись. Остальные поля сортируются по имени.
  const entries: Array<[string, string]> = [];
  for (const [key, value] of params) {
    if (key !== "hash" && key !== "signature") {
      entries.push([key, value]);
    }
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(options.botToken).digest();
  const expected = createHmac("sha256", secretKey).update(dataCheckString, "utf8").digest();
  const provided = Buffer.from(hash, "hex");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new InitDataError("hash");
  }

  const nowSec = Math.floor((options.now ?? Date.now()) / 1000);
  if (authDate > nowSec + AUTH_FUTURE_TOLERANCE_SEC) {
    throw new InitDataError("future");
  }
  if (nowSec - authDate > options.maxAgeSec) {
    throw new InitDataError("expired");
  }

  const user = parseTelegramUser(params.get("user"));
  if (user === null) {
    throw new InitDataError("user");
  }
  return user;
}

function parseTelegramUser(raw: string | null): AuthorProfile | null {
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const id = record["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  return {
    telegramId: id,
    username: optionalText(record["username"]),
    firstName: optionalText(record["first_name"]),
  };
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Проверка Origin: `POST/PATCH/DELETE/PUT` принимаются только с Origin,
 * равным origin `TMA_PUBLIC_URL`; для GET/HEAD отсутствие Origin допустимо
 * (навигация и health-проверки), но чужой Origin отклоняется всегда.
 *
 * `TMA_PUBLIC_URL` уже нормализован конфигом до origin.
 */
export function isOriginAllowed(
  method: string,
  originHeader: string | undefined,
  publicUrl: string,
): boolean {
  const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  if (originHeader === undefined || originHeader.trim() === "") {
    return safeMethod;
  }
  let expected: string;
  let actual: string;
  try {
    expected = new URL(publicUrl).origin;
    actual = new URL(originHeader).origin;
  } catch {
    return false;
  }
  return actual === expected;
}
