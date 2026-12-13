/**
 * `GET /health` — liveness-проверка (specs/002-mvp и specs/003-tma §4.5).
 *
 * Контракт MVP сохранён: всегда 200, пока процесс жив, без обращений к БД,
 * секретов и строк подключения. Готовность к API проверяет `/ready`.
 *
 * `bot` — наличие `TELEGRAM_BOT_TOKEN`, а не фактический long polling: при
 * токене без `DATABASE_URL` запуск health-only (`startup.ts`), и `/health`
 * показывает `bot: "enabled"` при `db: "unknown"`. Это расхождение осознанное
 * (поле не ходит в базу) и описано в `README.md` (troubleshooting); `bot`
 * отвечает на вопрос «настроен ли токен», а не «работает ли polling».
 */
import type { Config } from "../config.js";

/** Публичный ответ `/health`: без секретов, токенов и строк подключения. */
export interface HealthPayload {
  status: "ok";
  uptimeSec: number;
  bot: "enabled" | "disabled";
  /**
   * `ok` — база настроена и миграции применены до старта сервера;
   * `unknown` — приложение работает без базы (health-only).
   */
  db: "ok" | "unknown";
}

export function healthPayload(config: Config, startedAt: number): HealthPayload {
  return {
    status: "ok",
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    bot: config.telegramBotToken === undefined ? "disabled" : "enabled",
    db: config.databaseUrl === undefined ? "unknown" : "ok",
  };
}
