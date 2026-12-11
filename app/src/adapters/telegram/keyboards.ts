import type { Book, BookList, BookStructure } from "../../domain/types.js";
import type { InlineButton, InlineKeyboard } from "../../ports/messaging.js";
import {
  MENU_BOOKS,
  MENU_CHAPTER_NEW,
  MENU_CHAPTERS,
  MENU_HELP,
  MENU_NEW,
  MENU_STRUCTURE,
  bookSwitchCallback,
  chapterMoveCallback,
  chapterSelectCallback,
} from "./callback-data.js";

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
    [button("📚 Мои книги", MENU_BOOKS), button("📖 Главы", MENU_CHAPTERS)],
    [button("➕ Новая книга", MENU_NEW), button("➕ Новая глава", MENU_CHAPTER_NEW)],
    [button("📊 Структура", MENU_STRUCTURE), button("❓ Помощь", MENU_HELP)],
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

/**
 * Клавиатура глав активной книги: выбор главы одной кнопкой и перестановка
 * «выше»/«ниже». На границе списка лишняя кнопка не показывается, поэтому
 * нажатие не может увести главу за пределы книги.
 */
export function chaptersKeyboard(structure: BookStructure): InlineKeyboard {
  const rows: InlineButton[][] = structure.chapters.map((chapter, index) => {
    const active = chapter.id === structure.activeChapterId;
    const row: InlineButton[] = [
      button(
        truncateTitle(
          `${active ? "✅" : "▫️"} ${index + 1}. ${chapter.title}`,
        ),
        chapterSelectCallback(chapter.id),
      ),
    ];
    if (index > 0) {
      row.push(button("⬆️", chapterMoveCallback(chapter.id, "up")));
    }
    if (index < structure.chapters.length - 1) {
      row.push(button("⬇️", chapterMoveCallback(chapter.id, "down")));
    }
    return row;
  });

  rows.push([
    button("➕ Новая глава", MENU_CHAPTER_NEW),
    button("📊 Структура", MENU_STRUCTURE),
  ]);
  return rows;
}
