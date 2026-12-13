/**
 * grammY-адаптер: единственное место, где создаётся `Bot` и запускается long
 * polling. Он преобразует update в `IncomingEvent` (см. update.ts), передаёт
 * событие в роутер и выполняет ответы через `MessagingPort`.
 *
 * При старте best-effort ставится меню-кнопка с тем же `web_app`, что и у
 * `/start`: ошибка Bot API пишется в лог и не мешает long polling.
 *
 * Логи не содержат токена, текста сообщений и callback-данных: для ошибок
 * обработки пишется только тип события и имя ошибки.
 */
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { describeError, type Logger } from "../../logging.js";
import type { MessagingPort } from "../../ports/messaging.js";
import { eventKind, type Router } from "../../services/router.js";
import { createGrammyMessagingPort } from "./messaging.js";
import { toIncomingEvent } from "./update.js";

/**
 * Ставит меню-кнопку чата с мини-приложением. Best-effort: без URL ничего не
 * делает, ошибку Bot API логирует и не пробрасывает.
 */
export async function applyMenuButton(
  messaging: MessagingPort,
  url: string | undefined,
  logger: Logger,
  secrets: readonly string[] = [],
): Promise<void> {
  if (url === undefined) {
    return;
  }
  try {
    await messaging.setMenuButton(url);
  } catch (error) {
    // В ошибку Bot API может попасть URL метода с токеном — маскируем его.
    logger.warn("не удалось поставить меню-кнопку TMA", {
      reason: describeError(error, secrets),
    });
  }
}

/**
 * Адаптер не знает про базу и доменные сервисы: роутер приходит фабрикой,
 * которой передаётся `MessagingPort` поверх Bot API.
 */
export interface TelegramBotOptions {
  token: string;
  logger: Logger;
  routerFactory: (messaging: MessagingPort) => Router;
  /** Публичный origin TMA для меню-кнопки; без него кнопка не ставится. */
  menuButtonUrl?: string;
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
    const kind = eventKind(event);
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
  const messaging = createGrammyMessagingPort(bot.api);
  const router = options.routerFactory(messaging);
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
      // Меню-кнопка ставится параллельно с polling: её ошибка не блокирует бота
      // и не роняет long polling.
      void applyMenuButton(messaging, options.menuButtonUrl, options.logger, [
        options.token,
      ]);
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
