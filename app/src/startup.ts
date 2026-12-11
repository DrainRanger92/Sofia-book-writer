/**
 * Решение о режиме запуска: бот с long polling или health-only. Вынесено из
 * `index.ts`, чтобы правило проверялось тестом без сети и токена.
 *
 * Long polling требует и токен, и базу: без `DATABASE_URL` некуда сохранять
 * авторов и книги, поэтому приложение остаётся health-only.
 */
import type { Config } from "./config.js";

export type StartupPlan =
  | { mode: "bot"; token: string }
  | {
      mode: "health-only";
      reason: "no-telegram-token" | "no-database-url";
    };

export function planStartup(
  config: Pick<Config, "telegramBotToken" | "databaseUrl">,
): StartupPlan {
  if (config.telegramBotToken === undefined) {
    return { mode: "health-only", reason: "no-telegram-token" };
  }
  if (config.databaseUrl === undefined) {
    return { mode: "health-only", reason: "no-database-url" };
  }
  return { mode: "bot", token: config.telegramBotToken };
}
