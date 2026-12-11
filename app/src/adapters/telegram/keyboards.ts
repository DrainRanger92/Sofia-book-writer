import type { Book, BookList, BookStructure, ChapterSummary } from "../../domain/types.js";
import type { ExportScope } from "../export/common.js";
import type { ExportFormat } from "../export/renderers.js";
import type { InlineButton, InlineKeyboard } from "../../ports/messaging.js";
import {
  EXPORT_CANCEL,
  MENU_BOOKS,
  MENU_CHAPTER_NEW,
  MENU_CHAPTERS,
  MENU_EDIT,
  MENU_EXPORT,
  MENU_HELP,
  MENU_NEW,
  MENU_STRUCTURE,
  bookSwitchCallback,
  chapterMoveCallback,
  chapterSelectCallback,
  editCancelCallback,
  editConfirmCallback,
  exportBookCallback,
  exportChapterCallback,
  exportChapterListCallback,
  exportFormatCallback,
  exportWholeBookCallback,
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
    [button("📊 Структура", MENU_STRUCTURE), button("📤 Экспорт", MENU_EXPORT)],
    [button("✏️ Правка голосом", MENU_EDIT), button("❓ Помощь", MENU_HELP)],
  ];
}

/**
 * Кнопки решения по предложенному плану правки. В callback-данных только
 * `editId`: владелец берётся из update, а план применяется после проверки
 * статуса, активной главы и `baseHash`.
 */
export function editDecisionKeyboard(editId: string): InlineKeyboard {
  return [
    [
      button("✅ Подтвердить", editConfirmCallback(editId)),
      button("❌ Отмена", editCancelCallback(editId)),
    ],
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

/** Ряд «❌ Отмена» есть на каждом шаге экспорта: сценарий завершается в меню. */
function exportCancelRow(): InlineButton[] {
  return [button("❌ Отмена", EXPORT_CANCEL)];
}

/** Шаг без выбора (например, в книге нет глав): остаётся только отмена. */
export function exportCancelKeyboard(): InlineKeyboard {
  return [exportCancelRow()];
}

/**
 * Шаг 1 меню экспорта: книги автора без отметки активной — экспорт не зависит
 * от активной книги, важен только выбор. Callback-данные содержат id книги.
 */
export function exportBooksKeyboard(books: readonly Book[]): InlineKeyboard {
  return [
    ...books.map((book) => [button(truncateTitle(book.title), exportBookCallback(book.id))]),
    exportCancelRow(),
  ];
}

/** Шаг 2: всю книгу или одну главу выбранной книги. */
export function exportScopeKeyboard(bookId: string): InlineKeyboard {
  return [
    [
      button("📘 Вся книга", exportWholeBookCallback(bookId)),
      button("📄 Только глава", exportChapterListCallback(bookId)),
    ],
    exportCancelRow(),
  ];
}

/**
 * Шаг 3 для главы: только главы выбранной книги. Кнопки не отмечают активную
 * главу — экспорт её не требует.
 */
export function exportChaptersKeyboard(
  chapters: readonly ChapterSummary[],
): InlineKeyboard {
  return [
    ...chapters.map((chapter, index) => [
      button(
        truncateTitle(`${index + 1}. ${chapter.title}`),
        exportChapterCallback(chapter.id),
      ),
    ]),
    exportCancelRow(),
  ];
}

/** Шаг 3: формат файла. `targetId` — книга или глава, выбранная на шагах выше. */
export function exportFormatKeyboard(
  scope: ExportScope,
  targetId: string,
): InlineKeyboard {
  const formats: readonly [ExportFormat, string][] = [
    ["markdown", "📝 Markdown"],
    ["docx", "📄 DOCX"],
  ];
  return [
    formats.map(([format, label]) =>
      button(label, exportFormatCallback(scope, targetId, format)),
    ),
    exportCancelRow(),
  ];
}
