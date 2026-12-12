/**
 * `GET /api/session` — вход в TMA (specs/003-tma/plan.md §4.2).
 *
 * Владелец берётся только из проверенной подписи `initData`; тело, query и URL
 * на владельца не влияют. Ответ содержит публичные данные автора, активные
 * книгу/главу, имя бота, публичный URL и лимиты — без внутренних id автора,
 * `telegram_id`, секретов и текста рукописи.
 */
import { MAX_VOICE_DURATION_SEC } from "../../../domain/audio.js";
import type { SessionService } from "../../../services/session.js";
import { TMA_UNAVAILABLE_MESSAGE, ApiError } from "../errors.js";
import type { ApiConfig, ApiHandler } from "../router.js";

export interface SessionHandlerDeps {
  session: SessionService | undefined;
  config: ApiConfig;
}

export function createSessionHandler({
  session,
  config,
}: SessionHandlerDeps): ApiHandler {
  return async ({ identity }) => {
    if (session === undefined || config.tmaPublicUrl === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    const current = await session.getSession(identity);
    return {
      status: 200,
      body: {
        author: current.author,
        activeBook: current.activeBook,
        activeChapter: current.activeChapter,
        botUsername: config.telegramBotUsername ?? null,
        publicUrl: config.tmaPublicUrl,
        limits: {
          maxAudioSec: MAX_VOICE_DURATION_SEC,
          maxAudioBytes: config.tmaAudioMaxBytes,
          maxJsonBytes: config.tmaJsonMaxBytes,
        },
      },
    };
  };
}
