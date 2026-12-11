/**
 * Роутер входящих событий: разбирает команды, текст и callback-данные и
 * вызывает доменные сервисы. Работает только с `IncomingEvent` и
 * `MessagingPort`, поэтому не импортирует grammY и тестируется с фейковым портом.
 *
 * Инварианты безопасности:
 * - владелец всегда берётся из `event.author` (профиль из update), никогда из
 *   текста или callback-данных;
 * - чужой/неизвестный id обрабатывается сервисом с `ownerId` и даёт одинаковый
 *   ответ «Книга не найдена.» без названий, id и других данных;
 * - в логи не попадают текст сообщения и содержимое callback.
 */
import { NotFoundError, ValidationError } from "../domain/errors.js";
import { normalizeTitle } from "../domain/title.js";
import type { Author, Book, IncomingEvent } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { InlineKeyboard, MessagingPort } from "../ports/messaging.js";
import {
  parseCallbackData,
  type CallbackAction,
} from "../adapters/telegram/callback-data.js";
import { booksKeyboard, mainMenuKeyboard } from "../adapters/telegram/keyboards.js";
import {
  AMBIGUOUS_BOOK_TITLE,
  BOOKS_EMPTY,
  BOOK_NEW_USAGE,
  BOOK_NOT_FOUND,
  BOOK_SWITCH_USAGE,
  CALLBACK_OUTDATED,
  HELP_TEXT,
  INTERNAL_ERROR,
  UNKNOWN_COMMAND,
  VOICE_NOT_SUPPORTED,
  bookCreatedText,
  bookSwitchedText,
  booksText,
  invalidTitleText,
  startText,
} from "../adapters/telegram/texts.js";
import type { AuthorService } from "./authors.js";
import type { BookService } from "./books.js";

export interface RouterDeps {
  authors: AuthorService;
  books: BookService;
  messaging: MessagingPort;
  logger: Logger;
}

export interface Router {
  /** Обрабатывает одно нормализованное событие; ошибки не выходят наружу. */
  handle(event: IncomingEvent): Promise<void>;
}

interface ParsedCommand {
  name: string;
  args: string;
}

type BookMatch =
  | { kind: "one"; book: Book }
  | { kind: "many"; books: Book[] }
  | { kind: "none" };

/**
 * Разбирает команду Telegram: `/book_new`, `/book_new@bot Название`, лишние
 * пробелы. Возвращает `null`, если текст не является командой.
 */
export function parseCommand(text: string): ParsedCommand | null {
  const value = text.trim();
  const match = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(value);
  if (match === null) {
    return null;
  }
  return {
    name: (match[1] ?? "").toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

/**
 * Ищет книгу по номеру в списке (1…n) или по названию. Сравнение названий
 * нечувствительно к регистру и лишним пробелам; неоднозначность возвращается
 * явно, чтобы UI предложил кнопки.
 */
export function resolveBook(books: readonly Book[], raw: string): BookMatch {
  const value = raw.trim();
  if (value === "") {
    return { kind: "none" };
  }
  if (/^\d+$/u.test(value)) {
    const book = books[Number(value) - 1];
    if (book !== undefined) {
      return { kind: "one", book };
    }
    // Номер вне списка: возможно, книга так и называется — проверяем название.
  }

  let title: string;
  try {
    title = normalizeTitle(value, "book");
  } catch {
    return { kind: "none" };
  }
  const key = title.toLocaleLowerCase("ru");
  const matches = books.filter(
    (book) => book.title.toLocaleLowerCase("ru") === key,
  );
  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length > 1) {
    return { kind: "many", books: matches };
  }
  const [book] = matches;
  return book === undefined ? { kind: "none" } : { kind: "one", book };
}

/** Форма события для безопасного лога: без текста и callback-данных. */
function eventKind(event: IncomingEvent): "callback" | "voice" | "text" {
  if (event.callback !== null) {
    return "callback";
  }
  return event.voice !== null ? "voice" : "text";
}

export function createRouter(deps: RouterDeps): Router {
  const { authors, books, messaging, logger } = deps;

  async function send(
    chatId: number,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    await messaging.sendMessage(chatId, text, keyboard);
  }

  async function showStart(author: Author, chatId: number): Promise<void> {
    await send(chatId, startText(author.firstName), mainMenuKeyboard());
  }

  async function showBooks(ownerId: string, chatId: number): Promise<void> {
    const list = await books.listBooks(ownerId);
    if (list.books.length === 0) {
      await send(chatId, BOOKS_EMPTY, mainMenuKeyboard());
      return;
    }
    await send(chatId, booksText(list), booksKeyboard(list));
  }

  async function switchTo(
    author: Author,
    chatId: number,
    bookId: string,
  ): Promise<void> {
    const book = await books.switchActiveBook(author.id, bookId);
    await send(chatId, bookSwitchedText(book.title), mainMenuKeyboard());
  }

  async function switchByArgument(
    author: Author,
    chatId: number,
    raw: string,
  ): Promise<void> {
    if (raw.trim() === "") {
      await send(chatId, BOOK_SWITCH_USAGE, mainMenuKeyboard());
      return;
    }
    const list = await books.listBooks(author.id);
    if (list.books.length === 0) {
      await send(chatId, BOOKS_EMPTY, mainMenuKeyboard());
      return;
    }
    const match = resolveBook(list.books, raw);
    if (match.kind === "none") {
      await send(chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
      return;
    }
    if (match.kind === "many") {
      await send(
        chatId,
        AMBIGUOUS_BOOK_TITLE,
        booksKeyboard({ books: match.books, activeBookId: list.activeBookId }),
      );
      return;
    }
    await switchTo(author, chatId, match.book.id);
  }

  async function createBook(
    author: Author,
    chatId: number,
    rawTitle: string,
  ): Promise<void> {
    try {
      const book = await books.createBook(author.id, rawTitle);
      await send(chatId, bookCreatedText(book.title), mainMenuKeyboard());
    } catch (error) {
      if (error instanceof ValidationError) {
        await send(chatId, invalidTitleText(error.message), mainMenuKeyboard());
        return;
      }
      throw error;
    }
  }

  async function handleCommand(
    author: Author,
    event: IncomingEvent,
    command: ParsedCommand,
  ): Promise<void> {
    switch (command.name) {
      case "start":
        await showStart(author, event.chatId);
        return;
      case "help":
        await send(event.chatId, HELP_TEXT, mainMenuKeyboard());
        return;
      case "book_new":
        if (command.args === "") {
          await send(event.chatId, BOOK_NEW_USAGE, mainMenuKeyboard());
          return;
        }
        await createBook(author, event.chatId, command.args);
        return;
      case "books":
        await showBooks(author.id, event.chatId);
        return;
      case "book_switch":
        await switchByArgument(author, event.chatId, command.args);
        return;
      default:
        await send(event.chatId, UNKNOWN_COMMAND, mainMenuKeyboard());
        return;
    }
  }

  async function handleText(
    author: Author,
    event: IncomingEvent,
    text: string,
  ): Promise<void> {
    const list = await books.listBooks(author.id);
    if (list.books.length === 0) {
      await send(event.chatId, BOOKS_EMPTY, mainMenuKeyboard());
      return;
    }
    const match = resolveBook(list.books, text);
    if (match.kind === "one") {
      await switchTo(author, event.chatId, match.book.id);
      return;
    }
    if (match.kind === "many") {
      await send(
        event.chatId,
        AMBIGUOUS_BOOK_TITLE,
        booksKeyboard({ books: match.books, activeBookId: list.activeBookId }),
      );
      return;
    }
    await send(event.chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
  }

  async function handleMenu(
    author: Author,
    event: IncomingEvent,
    action: Extract<CallbackAction, { kind: "menu" }>,
  ): Promise<void> {
    switch (action.target) {
      case "books":
        await showBooks(author.id, event.chatId);
        return;
      case "help":
        await send(event.chatId, HELP_TEXT, mainMenuKeyboard());
        return;
      case "new":
        await send(event.chatId, BOOK_NEW_USAGE, mainMenuKeyboard());
        return;
    }
  }

  async function handleCallback(
    author: Author,
    event: IncomingEvent,
    callback: NonNullable<IncomingEvent["callback"]>,
  ): Promise<void> {
    const action = parseCallbackData(callback.data);
    if (action === null) {
      await messaging.answerCallback(callback.id, CALLBACK_OUTDATED);
      await send(event.chatId, CALLBACK_OUTDATED, mainMenuKeyboard());
      return;
    }

    if (action.kind === "menu") {
      await messaging.answerCallback(callback.id);
      await handleMenu(author, event, action);
      return;
    }

    try {
      await switchTo(author, event.chatId, action.bookId);
      await messaging.answerCallback(callback.id);
    } catch (error) {
      if (error instanceof NotFoundError) {
        // Одинаковый ответ для чужого и несуществующего id, без деталей.
        await messaging.answerCallback(callback.id, BOOK_NOT_FOUND);
        await send(event.chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
        return;
      }
      throw error;
    }
  }

  async function safeSend(chatId: number, text: string): Promise<void> {
    try {
      await send(chatId, text);
    } catch {
      // Ответ уже не доставить; повторять через рекурсию нельзя.
      logger.warn("не удалось отправить сообщение об ошибке", { kind: "text" });
    }
  }

  async function reportError(event: IncomingEvent, error: unknown): Promise<void> {
    const kind = eventKind(event);
    const text =
      error instanceof ValidationError
        ? invalidTitleText(error.message)
        : error instanceof NotFoundError
          ? BOOK_NOT_FOUND
          : INTERNAL_ERROR;

    if (error instanceof ValidationError || error instanceof NotFoundError) {
      // Только тип ошибки: текст пользователя и callback-данные в лог не идут.
      logger.debug("запрос отклонён", { kind, reason: error.name });
    } else {
      logger.error("ошибка обработки события", {
        kind,
        reason: error instanceof Error ? error.name : "UnknownError",
      });
    }

    if (event.callback !== null) {
      try {
        await messaging.answerCallback(event.callback.id, text);
      } catch {
        logger.warn("не удалось ответить на callback", { kind: "callback" });
      }
    }
    await safeSend(event.chatId, text);
  }

  return {
    async handle(event) {
      try {
        const author = await authors.ensureAuthor(event.author);
        if (event.callback !== null) {
          await handleCallback(author, event, event.callback);
          return;
        }
        if (event.text !== null) {
          const command = parseCommand(event.text);
          if (command === null) {
            await handleText(author, event, event.text);
          } else {
            await handleCommand(author, event, command);
          }
          return;
        }
        if (event.voice !== null) {
          await send(event.chatId, VOICE_NOT_SUPPORTED, mainMenuKeyboard());
        }
      } catch (error) {
        await reportError(event, error);
      }
    },
  };
}
