#!/usr/bin/env node
/**
 * Подписывает `initData` так же, как Telegram WebApp (HMAC-SHA256), и печатает
 * строку для заголовка `X-Telegram-Init-Data`. Токен не выводится.
 *
 * env:
 *   TELEGRAM_BOT_TOKEN — токен бота (обязателен, секрет);
 *   TELEGRAM_ID        — синтетический id автора (по умолчанию 910000001);
 *   FIRST_NAME         — имя автора (по умолчанию «Пилот»);
 *   USERNAME           — username (по умолчанию не задан);
 *   AUTH_DATE          — Unix-секунды (по умолчанию «сейчас»).
 *
 * Алгоритм совпадает с `app/src/http/api/auth.ts` и
 * `app/test/helpers/init-data.ts`: secret = HMAC_SHA256("WebAppData", token),
 * hash = HMAC_SHA256(secret, data_check_string), поля сортируются по имени,
 * `hash`/`signature` в подпись не входят.
 */
import { createHmac } from "node:crypto";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("TELEGRAM_BOT_TOKEN не задан");
  process.exit(1);
}

const telegramId = Number(process.env.TELEGRAM_ID ?? 910000001);
if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
  console.error("TELEGRAM_ID должен быть положительным целым");
  process.exit(1);
}

const authDate = Number(process.env.AUTH_DATE ?? Math.floor(Date.now() / 1000));
const params = new URLSearchParams();
params.set("auth_date", String(authDate));
params.set("query_id", "AAHpilot-query-id");

const user = { id: telegramId, first_name: process.env.FIRST_NAME ?? "Пилот" };
if (process.env.USERNAME) {
  user.username = process.env.USERNAME;
}
params.set("user", JSON.stringify(user));

const dataCheckString = [...params]
  .filter(([key]) => key !== "hash" && key !== "signature")
  .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  .map(([key, value]) => `${key}=${value}`)
  .join("\n");

const secret = createHmac("sha256", "WebAppData").update(token).digest();
const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex");
params.set("hash", hash);
process.stdout.write(params.toString());
