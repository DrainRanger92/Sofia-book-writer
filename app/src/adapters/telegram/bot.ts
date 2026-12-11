/**
 * grammY-адаптер: единственное место, где создаётся `Bot` и запускается long
 * polling. Он преобразует update в `IncomingEvent` (см. update.ts), передаёт
 * событие в роутер и выполняет ответы через `MessagingPort`.
 *
 * Логи не содержат токена, текста сообщений и callback-данных: для ошибок
 * обработки пишется только тип события и имя ошибки.
 */
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { describeError, type Logger } from "../../logging.js";
import type { MessagingPort } from "../../ports/messaging.js";
import type { Router } from "../../services/router.js";
import { createGrammyMessagingPort } from "./messaging.js";
import { toIncomingEvent } from "./update.js";

/**
 * Адаптер не знает про базу и доменные сервисы: роутер приходит фабрикой,
 * которой передаётся `MessagingPort` поверх Bot API.
 */
export interface TelegramBotOptions {
  token: string;
  logger: Logger;
  routerFactory: (messaging: MessagingPort) => Router;
}

export interface TelegramBotHandle {
  /** Запускает long polling в фоне; ошибки уходят в лог без секретов. */
  start(): void;
  /** Останавливает polling; вызывается при SIGTERM/SIGINT. */
  stop(): Promise<void>;
}

export interface UpdateDispatcherDeps {
  router: Router;
  logger: Logger;
}

/**
 * Оборачивает роутер в обработчик update: конвертация, вызов, безопасный лог.
 * Вынесен отдельно, чтобы тестировать адаптер без сети и без `Bot`.
 */
export function createUpdateDispatcher(
  deps: UpdateDispatcherDeps,
): (update: Update) => Promise<void> {
  return async (update) => {
    const event = toIncomingEvent(update);
    if (event === null) {
      return;
    }
    const kind =
      event.callback !== null ? "callback" : event.voice !== null ? "voice" : "text";
    try {
      await deps.router.handle(event);
    } catch (error) {
      // Сообщение ошибки может содержать пользовательские данные, поэтому в лог
      // идёт только имя типа. Токен в любом случае не логируется.
      deps.logger.error("ошибка обработки обновления", {
        kind,
        error: error instanceof Error ? error.name : "UnknownError",
      });
    }
  };
}

export function createTelegramBot(options: TelegramBotOptions): TelegramBotHandle {
  const bot = new Bot(options.token);
  const router = options.routerFactory(createGrammyMessagingPort(bot.api));
  const dispatch = createUpdateDispatcher({
    router,
    logger: options.logger,
  });

  bot.on("message", async (ctx) => {
    await dispatch(ctx.update);
  });
  bot.on("callback_query", async (ctx) => {
    await dispatch(ctx.update);
  });
  bot.catch((error) => {
    // Ошибка polling: имя и сообщение без токена.
    options.logger.error("сбой long polling", {
      reason: describeError(error, [options.token]),
    });
  });

  return {
    start() {
      void bot
        .start({
          allowed_updates: ["message", "callback_query"],
          onStart: () => {
            options.logger.info("long polling запущен");
          },
        })
        .catch((error: unknown) => {
          options.logger.error("long polling остановлен с ошибкой", {
            reason: describeError(error, [options.token]),
          });
        });
    },
    stop: () => bot.stop(),
  };
}
