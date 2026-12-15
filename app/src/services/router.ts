/**
 * Тонкий bot-router (T-017): бот отвечает только за вход в TMA и голосовой
 * fallback. Работает с `IncomingEvent` и `MessagingPort`, поэтому не импортирует
 * grammY и тестируется с фейковым портом.
 *
 * Контракт:
 * - `/start` показывает короткий текст и inline-кнопку `web_app` «Открыть TMA»,
 *   если задан `TMA_PUBLIC_URL`; без него объясняет, что TMA не настроена;
 * - `/help` и неизвестная команда не показывают меню действий и ведут в TMA;
 * - любой старый callback (`book:switch`, `ch:*`, `edit:*`, `exp:*`, `menu:*`)
 *   получает подсказку и не вызывает сервисы;
 * - обычный текст не переключает книгу и не диктует: диктовка — только
 *   голосовым в чат бота, текст вводится в мини-приложении;
 * - голосовое проходит `IntakeService` → `DictationService` → ASR → LLM →
 *   активную главу; без активной главы текст остаётся в `pending_dictations`.
 *   При исчерпанной квоте форматирования Gemini текст сохраняется без
 *   форматирования, и бот сообщает об этом, не раскрывая деталей провайдера.
 *
 * Инварианты безопасности: владелец берётся только из update, старые callback и
 * текст не меняют данные, в логи не попадают текст сообщения и callback.
 */
import type { Author, IncomingEvent, IncomingVoice } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { InlineKeyboard, MessagingPort } from "../ports/messaging.js";
import {
  AUDIO_UNAVAILABLE,
  CALLBACK_HINT,
  DICTATION_BUSY,
  DICTATION_EMPTY,
  FORMATTING_FAILED,
  INTERNAL_ERROR,
  OPEN_TMA_BUTTON,
  PENDING_OPEN_TMA,
  VOICE_DOWNLOAD_FAILED,
  VOICE_MISSING_FILE,
  VOICE_NOT_STORED,
  VOICE_TOO_LARGE,
  callbackText,
  dictationSavedText,
  helpText,
  pendingSavedText,
  startText,
  textNotDictatedText,
  transcriptionFailedText,
  unformattedPendingText,
  unformattedSavedText,
  unknownCommandText,
  voiceTooLongText,
} from "../adapters/telegram/texts.js";
import type { AuthorService } from "./authors.js";
import type {
  DictationResult,
  DictationService,
  VoiceIntakeRejection,
} from "./dictation.js";

export interface RouterDeps {
  authors: AuthorService;
  /** Голосовой fallback: ASR/LLM → активная глава или `pending_dictations`. */
  dictation: DictationService;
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
  const { authors, dictation, messaging, logger, tmaPublicUrl } = deps;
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
   * Отказ входного слоя для голосового: причина не раскрывает внутренние
   * детали провайдеров, автору важен понятный следующий шаг.
   */
  async function sendVoiceRejection(
    chatId: number,
    reason: VoiceIntakeRejection,
  ): Promise<void> {
    switch (reason.kind) {
      case "voice-too-long":
        await send(chatId, voiceTooLongText(reason.durationSec));
        return;
      case "voice-missing-file":
        await send(chatId, VOICE_MISSING_FILE);
        return;
      case "voice-too-large":
        await send(chatId, VOICE_TOO_LARGE);
        return;
      case "voice-download-failed":
        await send(chatId, VOICE_DOWNLOAD_FAILED);
        return;
      case "voice-not-stored":
        await send(chatId, VOICE_NOT_STORED);
        return;
    }
  }

  /**
   * Ответ на результат голосового fallback. Без активной главы текст уже лежит
   * в `pending_dictations`, поэтому бот подсказывает открыть TMA и выбрать
   * главу, а не показывает книги и главы кнопками.
   */
  async function sendDictationResult(
    chatId: number,
    result: DictationResult,
  ): Promise<void> {
    switch (result.kind) {
      case "saved":
        await send(
          chatId,
          result.formatted
            ? dictationSavedText(result.chapterTitle, result.addedWords)
            : unformattedSavedText(result.chapterTitle, result.addedWords),
        );
        return;
      case "pending-saved":
        await send(
          chatId,
          `${
            result.formatted
              ? pendingSavedText(result.savedWords, result.ttlMinutes)
              : unformattedPendingText(result.savedWords, result.ttlMinutes)
          }\n\n${PENDING_OPEN_TMA}`,
        );
        return;
      case "busy":
        await send(chatId, DICTATION_BUSY);
        return;
      case "asr-failed":
        await send(chatId, transcriptionFailedText(result.ttlHours));
        return;
      case "audio-unavailable":
        await send(chatId, AUDIO_UNAVAILABLE);
        return;
      case "llm-failed":
        await send(chatId, FORMATTING_FAILED);
        return;
      case "empty-result":
        await send(chatId, DICTATION_EMPTY);
        return;
      case "text-empty":
        // Текст сюда больше не приходит: бот не диктует текст.
        await send(chatId, textNotDictatedText(tmaAvailable));
        return;
      case "voice-rejected":
        await sendVoiceRejection(chatId, result.reason);
        return;
      case "audio-rejected":
        // Загрузки из TMA идут своим HTTP-путём, в бот не попадают.
        await send(chatId, INTERNAL_ERROR);
        return;
    }
  }

  async function handleVoice(
    author: Author,
    event: IncomingEvent,
    voice: IncomingVoice,
  ): Promise<void> {
    await sendDictationResult(
      event.chatId,
      await dictation.handleVoice(author, voice),
    );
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
        if (event.voice !== null) {
          const author = await authors.ensureAuthor(event.author);
          await handleVoice(author, event, event.voice);
        }
      } catch (error) {
        await reportError(event, error);
      }
    },
  };
}
