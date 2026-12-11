/**
 * Тексты интерфейса бота. Все сообщения — на русском и собраны в одном модуле,
 * чтобы UI не расползался по сценариям. Модуль не импортирует grammY.
 */
import type { BookList, BookStructure } from "../../domain/types.js";

export const BOOK_NOT_FOUND = "Книга не найдена.";

export const CHAPTER_NOT_FOUND = "Глава не найдена.";

export const BOOKS_EMPTY =
  "У вас пока нет книг. Создайте первую: /book_new Название";

export const BOOK_NEW_USAGE = "Укажите название книги: /book_new Название";

export const BOOK_SWITCH_USAGE =
  "Укажите название или номер книги: /book_switch Название";

export const CHAPTER_NEW_USAGE = "Укажите название главы: /chapter_new Название";

export const CHAPTER_RENAME_USAGE =
  "Укажите новое название главы: /chapter_rename Новое название";

export const CHAPTER_SWITCH_USAGE =
  "Укажите название или номер главы: /chapter_switch Название";

export const CHAPTERS_NO_ACTIVE_BOOK =
  "Сначала создайте или выберите книгу: /book_new Название или /books.";

export const NO_ACTIVE_CHAPTER =
  "Активная глава не выбрана. Добавьте главу: /chapter_new Название или выберите её в /chapters.";

export const AMBIGUOUS_CHAPTER_TITLE =
  "Найдено несколько глав с таким названием. Выберите нужную кнопкой.";

export const UNKNOWN_COMMAND =
  "Неизвестная команда. Отправьте /help, чтобы увидеть доступные команды и кнопки.";

export const VOICE_NOT_SUPPORTED =
  "Голосовые сообщения появятся в следующих обновлениях. Пока книги доступны командами из /help.";

export const INTERNAL_ERROR =
  "Не удалось выполнить действие. Попробуйте ещё раз позже.";

export const CALLBACK_OUTDATED =
  "Кнопка устарела. Откройте список заново: /chapters или /books.";

export const AMBIGUOUS_BOOK_TITLE =
  "Найдено несколько книг с таким названием. Выберите нужную кнопкой.";

/**
 * Русская форма слова «слово» для числа: 1 слово, 2 слова, 5 слов.
 * Нужна, чтобы объём главы и книги читался как обычный текст.
 */
export function wordsLabel(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return `${count} слов`;
  }
  if (mod10 === 1) {
    return `${count} слово`;
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return `${count} слова`;
  }
  return `${count} слов`;
}

/** Приветствие `/start`; имя автора из update подставляется, если оно есть. */
export function startText(firstName: string | null): string {
  const greeting =
    firstName === null || firstName.trim() === ""
      ? "Здравствуйте!"
      : `Здравствуйте, ${firstName.trim()}!`;
  return [
    `${greeting} Я София — помогу написать книгу.`,
    "",
    "Начните с книги: /book_new Название — она станет активной.",
    "Главы активной книги: /chapter_new Название, список — /chapters.",
    "Список ваших книг — /books, переключение — кнопкой или /book_switch.",
    "",
    "Все команды и кнопки — /help.",
  ].join("\n");
}

export const HELP_TEXT = [
  "Что я умею сейчас:",
  "",
  "/start — главное меню",
  "/help — эта справка",
  "/book_new Название — создать книгу (до 200 символов) и сделать её активной",
  "/books — ваши книги и активная книга",
  "/book_switch Название или номер — переключить активную книгу",
  "/chapter_new Название — добавить главу в активную книгу и выбрать её",
  "/chapters — главы активной книги, активная глава и объём",
  "/chapter_switch Название или номер — выбрать активную главу",
  "/chapter_rename Новое название — переименовать активную главу",
  "/chapter_up и /chapter_down — переставить активную главу выше или ниже",
  "/structure — книга, главы по порядку и общий объём",
  "",
  "Кнопки под сообщением:",
  "«📚 Мои книги» — список ваших книг и переключение активной",
  "«📖 Главы» — главы активной книги, выбор и перестановка",
  "«➕ Новая книга» и «➕ Новая глава» — подсказки, как создать",
  "«📊 Структура» — структура активной книги с объёмом",
  "«❓ Помощь» — эта справка",
  "",
  "Название книги можно отправить и текстом — я сделаю её активной.",
].join("\n");

export function bookCreatedText(title: string): string {
  return `Книга «${title}» создана и стала активной.`;
}

export function bookSwitchedText(title: string): string {
  return `Активная книга — «${title}».`;
}

/** Список книг с отметкой активной; нумерация нужна для `/book_switch <номер>`. */
export function booksText(list: BookList): string {
  const lines = ["📚 Ваши книги:"];
  list.books.forEach((book, index) => {
    const active = book.id === list.activeBookId;
    lines.push(`${index + 1}. ${active ? "✅" : "▫️"} «${book.title}»${active ? " — активная" : ""}`);
  });
  lines.push("", "Переключить: кнопка ниже или /book_switch Название (номер).");
  return lines.join("\n");
}

export function chapterCreatedText(title: string): string {
  return `Глава «${title}» добавлена и стала активной.`;
}

export function chapterRenamedText(title: string): string {
  return `Глава переименована: «${title}».`;
}

export function chapterSelectedText(title: string): string {
  return `Активная глава — «${title}».`;
}

export function chapterMovedText(title: string): string {
  return `Глава «${title}» перемещена.`;
}

/**
 * Главы активной книги по порядку: номер, отметка активной и объём каждой.
 * Пустая книга показывает явное пустое состояние с подсказкой.
 */
export function chaptersText(structure: BookStructure): string {
  const lines = [`📖 Главы книги «${structure.book.title}»:`];
  if (structure.chapters.length === 0) {
    lines.push("", "Глав пока нет. Добавьте первую: /chapter_new Название");
    return lines.join("\n");
  }

  structure.chapters.forEach((chapter, index) => {
    const active = chapter.id === structure.activeChapterId;
    const marker = active ? "✅" : "▫️";
    lines.push(
      `${index + 1}. ${marker} «${chapter.title}» — ${wordsLabel(chapter.wordCount)}${active ? " — активная" : ""}`,
    );
  });
  lines.push("", `Всего: ${wordsLabel(structure.totalWords)}.`);
  return lines.join("\n");
}

/** Структура книги: главы по порядку, объём каждой и общий объём. */
export function structureText(structure: BookStructure): string {
  const lines = [`📊 Структура книги «${structure.book.title}»:`];
  if (structure.chapters.length === 0) {
    lines.push("", "Глав пока нет.");
  } else {
    structure.chapters.forEach((chapter, index) => {
      lines.push(`${index + 1}. «${chapter.title}» — ${wordsLabel(chapter.wordCount)}`);
    });
  }
  lines.push("", `Общий объём: ${wordsLabel(structure.totalWords)}.`);
  return lines.join("\n");
}

/** Подсказка при некорректном названии: текст ошибки домена плюс пример ввода. */
export function invalidTitleText(reason: string, usage = BOOK_NEW_USAGE): string {
  return `${reason}.\n${usage}`;
}

