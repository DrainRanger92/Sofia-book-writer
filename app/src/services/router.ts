/**
 * Тонкий bot-router (T-017, 007/T-007): бот отвечает только за вход в TMA.
 * Работает с `IncomingEvent` и `MessagingPort`, поэтому не импортирует grammY и
 * тестируется с фейковым портом.
 *
 * Контракт:
 * - голосовые обновления игнорируются немедленным возвратом: ни автора, ни
 *   скачивания файла, ни ASR/LLM, ни записи в главу или `pending_dictations`,
 *   ни ответного сообщения;
 * - `/start` показывает короткий текст и inline-кнопку `web_app` «Открыть TMA»,
 *   если задан `TMA_PUBLIC_URL`; без него объясняет, что TMA не настроена;
 * - `/help` и неизвестная команда не показывают меню действий и ведут в TMA;
 * - любой старый callback (`book:switch`, `ch:*`, `edit:*`, `exp:*`, `menu:*`)
 *   получает подсказку и не вызывает сервисы;
 * - обычный текст не переключает книгу и не диктует: все действия — в
 *   мини-приложении.
 *
 * Инварианты безопасности: владелец берётся только из update, старые callback и
 * текст не меняют данные, в логи не попадают текст сообщения и callback.
 */
import type { Author, IncomingEvent } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { InlineKeyboard, MessagingPort } from "../ports/messaging.js";
import {
  CALLBACK_HINT,
  INTERNAL_ERROR,
  OPEN_TMA_BUTTON,
  callbackText,
  helpText,
  startText,
  textNotDictatedText,
  unknownCommandText,
} from "../adapters/telegram/texts.js";
import type { AuthorService } from "./authors.js";

export interface RouterDeps {
  authors: AuthorService;
  messaging: MessagingPort;
  logger: Logger;
  /** Публичный origin TMA для кнопки `web_app`; без него кнопки нет. */
  tmaPublicUrl: string | undefined;
}

export interface Router {
  /** Обрабатывает одно нормализованное событие; ошибки не выходят наружу. */
  handle(event: IncomingEvent): Promise<void>;
}

/**
 * Разбирает команду Telegram: `/start`, `/help@bot`, лишние пробелы.
 * Аргументы не нужны: команд с аргументами у бота больше нет.
 * Возвращает `null`, если текст не является командой.
 */
export function parseCommand(text: string): string | null {
  const value = text.trim();
  const match = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+[\s\S]*)?$/i.exec(value);
  if (match === null) {
    return null;
  }
  return (match[1] ?? "").toLowerCase();
}

/** Тип события для безопасного лога: без текста и callback-данных. */
export function eventKind(event: IncomingEvent): "callback" | "voice" | "text" {
  if (event.callback !== null) {
    return "callback";
  }
  return event.voice !== null ? "voice" : "text";
}

export function createRouter(deps: RouterDeps): Router {
  const { authors, messaging, logger, tmaPublicUrl } = deps;
  const tmaAvailable = tmaPublicUrl !== undefined;

  /** Кнопка `web_app`: единственное действие, которое осталось в чате бота. */
  function tmaKeyboard(): InlineKeyboard | undefined {
    return tmaPublicUrl === undefined
      ? undefined
      : [[{ text: OPEN_TMA_BUTTON, webAppUrl: tmaPublicUrl }]];
  }

  async function send(chatId: number, text: string): Promise<void> {
    await messaging.sendMessage(chatId, text, tmaKeyboard());
  }

  async function showStart(author: Author, chatId: number): Promise<void> {
    await send(chatId, startText(author.firstName, tmaAvailable));
  }

  async function showHelp(chatId: number): Promise<void> {
    await send(chatId, helpText(tmaAvailable));
  }

  /**
   * Старая кнопка: отвечаем на callback короткой подсказкой и присылаем
   * сообщение с кнопкой TMA. Никакие сервисы и данные не вызываются.
   */
  async function handleOldCallback(
    event: IncomingEvent,
    callback: NonNullable<IncomingEvent["callback"]>,
  ): Promise<void> {
    await messaging.answerCallback(callback.id, CALLBACK_HINT);
    await send(event.chatId, callbackText(tmaAvailable));
  }

  /**
   * Текст — не команда. Старый сценарий «название книги текстом» и текстовая
   * диктовка удалены: сообщение не меняет данные, автор получает подсказку.
   */
  async function handleText(
    event: IncomingEvent,
    text: string,
  ): Promise<void> {
    const command = parseCommand(text);
    if (command === null) {
      await send(event.chatId, textNotDictatedText(tmaAvailable));
      return;
    }
    switch (command) {
      case "start": {
        const author = await authors.ensureAuthor(event.author);
        await showStart(author, event.chatId);
        return;
      }
      case "help":
        await showHelp(event.chatId);
        return;
      default:
        await send(event.chatId, unknownCommandText(tmaAvailable));
        return;
    }
  }

  async function safeSend(
    chatId: number,
    text: string,
    kind: ReturnType<typeof eventKind>,
  ): Promise<void> {
    try {
      await send(chatId, text);
    } catch {
      // Ответ уже не доставить; повторять через рекурсию нельзя.
      logger.warn("не удалось отправить сообщение об ошибке", { kind });
    }
  }

  async function reportError(event: IncomingEvent, error: unknown): Promise<void> {
    const kind = eventKind(event);
    logger.error("ошибка обработки события", {
      kind,
      reason: error instanceof Error ? error.name : "UnknownError",
    });
    if (event.callback !== null) {
      try {
        await messaging.answerCallback(event.callback.id, INTERNAL_ERROR);
      } catch {
        logger.warn("не удалось ответить на callback", { kind });
      }
    }
    await safeSend(event.chatId, INTERNAL_ERROR, kind);
  }

  return {
    async handle(event) {
      // Голосовые в чате бота не обрабатываются: ни автора, ни файла, ни
      // сервисов, ни ответного сообщения, включая ошибки и подсказки.
      if (event.voice !== null) {
        return;
      }
      try {
        // Старые кнопки не должны даже заводить автора: никаких сервисов.
        if (event.callback !== null) {
          await handleOldCallback(event, event.callback);
          return;
        }
        if (event.text !== null) {
          await handleText(event, event.text);
          return;
        }
      } catch (error) {
        await reportError(event, error);
      }
    },
  };
}
