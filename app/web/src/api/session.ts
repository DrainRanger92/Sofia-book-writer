/**
 * Сессия мини-приложения (specs/003-tma/plan.md §4.2, T-014).
 *
 * `GET /api/session` отдаёт публичные данные автора, активные книгу и главу,
 * `botUsername` и `publicUrl`. Экрану диктовки нужно только имя бота: без него
 * нельзя открыть его чат и предложить голосовое как резервный путь.
 *
 * Контракта сессии в `src/api/contracts.ts` нет: сервер собирает этот ответ
 * из конфига и `SessionService`, а клиент читает одно поле. Тип описан здесь
 * узко, чтобы не тянуть в бандл серверные схемы и не изобретать несуществующий
 * контракт; остальные поля ответа UI не нужны.
 */
import type { ApiClient, RequestOptions } from "./client";

export const SESSION_PATH = "/api/session";

export interface SessionApi {
  /** `GET /api/session`: имя бота для ссылки «голосовое в чат бота». */
  botUsername: (options?: RequestOptions) => Promise<string | null>;
}

interface SessionResponse {
  botUsername?: string | null;
}

/** Имя бота из ответа: непустая строка или `null` — ссылка будет скрыта. */
function readBotUsername(body: SessionResponse): string | null {
  const value = body.botUsername;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function createSessionApi(client: ApiClient): SessionApi {
  return {
    botUsername: async (options = {}) =>
      readBotUsername(await client.get<SessionResponse>(SESSION_PATH, options)),
  };
}
