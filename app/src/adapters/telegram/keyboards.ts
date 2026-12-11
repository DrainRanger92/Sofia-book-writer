import type { Book, BookList } from "../../domain/types.js";
import type { InlineButton, InlineKeyboard } from "../../ports/messaging.js";
import { bookSwitchCallback, MENU_BOOKS, MENU_HELP, MENU_NEW } from "./callback-data.js";

/** Длинные названия обрезаются, чтобы кнопка оставалась читаемой. */
const BUTTON_TEXT_MAX = 48;

function truncateTitle(title: string): string {
  const characters = [...title];
  if (characters.length <= BUTTON_TEXT_MAX) {
    return title;
  }
  return `${characters.slice(0, BUTTON_TEXT_MAX - 1).join("")}…`;
}

function button(text: string, data: string): InlineButton {
  return { text, data };
}

/** Главное меню: доступно из `/start` и `/help`. */
export function mainMenuKeyboard(): InlineKeyboard {
  return [
    [button("📚 Мои книги", MENU_BOOKS), button("➕ Новая книга", MENU_NEW)],
    [button("❓ Помощь", MENU_HELP)],
  ];
}

/**
 * Клавиатура книг: одна кнопка на книгу, активная отмечена. Callback-данные
 * содержат только id книги, владелец берётся из update.
 */
export function booksKeyboard(list: BookList): InlineKeyboard {
  return list.books.map((book) => [
    button(
      truncateTitle(book.id === list.activeBookId ? `✅ ${book.title}` : `▫️ ${book.title}`),
      bookSwitchCallback(book.id),
    ),
  ]);
}

/** Клавиатура для списка книг, когда сервис вернул массив, а не `BookList`. */
export function booksKeyboardFor(
  books: readonly Book[],
  activeBookId: string | null,
): InlineKeyboard {
  return booksKeyboard({ books: [...books], activeBookId });
}
