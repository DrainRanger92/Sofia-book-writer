/**
 * Тексты интерфейса бота. Все сообщения — на русском и собраны в одном модуле,
 * чтобы UI не расползался по сценариям. Модуль не импортирует grammY.
 */
import type { BookList } from "../../domain/types.js";

export const BOOK_NOT_FOUND = "Книга не найдена.";

export const BOOKS_EMPTY =
  "У вас пока нет книг. Создайте первую: /book_new Название";

export const BOOK_NEW_USAGE = "Укажите название книги: /book_new Название";

export const BOOK_SWITCH_USAGE =
  "Укажите название или номер книги: /book_switch Название";

export const UNKNOWN_COMMAND =
  "Неизвестная команда. Отправьте /help, чтобы увидеть доступные команды и кнопки.";

export const VOICE_NOT_SUPPORTED =
  "Голосовые сообщения появятся в следующих обновлениях. Пока книги доступны командами из /help.";

export const INTERNAL_ERROR =
  "Не удалось выполнить действие. Попробуйте ещё раз позже.";

export const CALLBACK_OUTDATED =
  "Кнопка устарела. Откройте /books и выберите книгу заново.";

export const AMBIGUOUS_BOOK_TITLE =
  "Найдено несколько книг с таким названием. Выберите нужную кнопкой.";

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
  "",
  "Кнопки под сообщением:",
  "«📚 Мои книги» — список ваших книг и переключение активной",
  "«➕ Новая книга» — подсказка, как создать книгу",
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

/** Подсказка при некорректном названии: текст ошибки домена плюс пример ввода. */
export function invalidTitleText(reason: string): string {
  return `${reason}.\n${BOOK_NEW_USAGE}`;
}
