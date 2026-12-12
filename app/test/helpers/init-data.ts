/**
 * Фейковая `initData` для тестов: тестовый токен бота и корректная
 * HMAC-подпись, как её считает Telegram WebApp.
 *
 * Реальные токены и живые `initData` не используются: гейты работают без сети,
 * `.env` и секретов. Токен ниже — заведомо тестовый и никуда не отправляется.
 */
import { createHmac } from "node:crypto";

export const TEST_BOT_TOKEN = "000000000:test-bot-token-not-a-secret";
export const TEST_PUBLIC_URL = "https://tma.example.test";
export const TEST_TELEGRAM_ID = 700_001;

export interface SignedInitDataOptions {
  botToken?: string;
  /** Секунды Unix; по умолчанию «сейчас». */
  authDate?: number;
  userId?: number;
  firstName?: string | null;
  username?: string | null;
  /** Не добавлять `user` (проверка отказа). */
  omitUser?: boolean;
  /** Дополнительные поля до подписи (`query_id`, `signature`, …). */
  extra?: Record<string, string>;
  /** Подменить `hash` после подписи (проверка подделки). */
  hash?: string;
}

/** Сырая строка `initData` с корректной подписью. */
export function buildSignedInitData(options: SignedInitDataOptions = {}): string {
  const params = new URLSearchParams();
  const authDate = options.authDate ?? Math.floor(Date.now() / 1000);
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHtest-query-id");

  if (options.omitUser !== true) {
    const user: Record<string, unknown> = { id: options.userId ?? TEST_TELEGRAM_ID };
    const username = options.username === undefined ? "sofia" : options.username;
    const firstName = options.firstName === undefined ? "София" : options.firstName;
    if (firstName !== null) {
      user["first_name"] = firstName;
    }
    if (username !== null) {
      user["username"] = username;
    }
    params.set("user", JSON.stringify(user));
  }

  for (const [key, value] of Object.entries(options.extra ?? {})) {
    params.set(key, value);
  }

  params.set("hash", signDataCheckString(params, options.botToken ?? TEST_BOT_TOKEN));
  const signed = params.toString();
  if (options.hash === undefined) {
    return signed;
  }
  const tampered = new URLSearchParams(signed);
  tampered.set("hash", options.hash);
  return tampered.toString();
}

/**
 * Подпись `data_check_string`: все поля кроме `hash` и `signature`, сортировка
 * по имени, `key=value` через `\n`; ключ — `HMAC_SHA256("WebAppData", token)`.
 */
export function signDataCheckString(
  params: URLSearchParams,
  botToken: string = TEST_BOT_TOKEN,
): string {
  const entries = [...params]
    .filter(([key]) => key !== "hash" && key !== "signature")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  return createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
}
