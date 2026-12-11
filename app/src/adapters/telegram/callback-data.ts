/**
 * Протокол callback-данных. Telegram ограничивает `callback_data` 64 байтами,
 * поэтому используются короткие префиксы, а UUID передаётся без лишних полей.
 *
 * Payload недоверенный: разбор проверяет формат, а владелец объекта всё равно
 * берётся из update и проверяется запросом с `ownerId` (см. router).
 */

export const MENU_BOOKS = "menu:books";
export const MENU_HELP = "menu:help";
export const MENU_NEW = "menu:new";

/** Ограничение Bot API на `callback_data`, байты. */
export const CALLBACK_DATA_MAX_BYTES = 64;

const BOOK_SWITCH_PREFIX = "book:switch:";

/** UUID в каноническом виде; версия не важна — неизвестный id обработает сервис. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CallbackAction =
  | { kind: "menu"; target: "books" | "help" | "new" }
  | { kind: "book-switch"; bookId: string };

/** Собирает callback-данные переключения книги. */
export function bookSwitchCallback(bookId: string): string {
  return `${BOOK_SWITCH_PREFIX}${bookId.toLowerCase()}`;
}

/**
 * Разбирает callback-данные. Неизвестный формат, лишние поля и невалидный UUID
 * дают `null`: такой payload считается устаревшей кнопкой, а не командой.
 */
export function parseCallbackData(data: string): CallbackAction | null {
  const value = data.trim();
  if (value === MENU_BOOKS) {
    return { kind: "menu", target: "books" };
  }
  if (value === MENU_HELP) {
    return { kind: "menu", target: "help" };
  }
  if (value === MENU_NEW) {
    return { kind: "menu", target: "new" };
  }

  if (!value.startsWith(BOOK_SWITCH_PREFIX)) {
    return null;
  }
  const bookId = value.slice(BOOK_SWITCH_PREFIX.length);
  if (!UUID_PATTERN.test(bookId)) {
    return null;
  }
  return { kind: "book-switch", bookId: bookId.toLowerCase() };
}

/** Проверка ограничения Telegram для тестов и сборки клавиатур. */
export function isCallbackDataValid(data: string): boolean {
  return (
    Buffer.byteLength(data, "utf8") <= CALLBACK_DATA_MAX_BYTES &&
    parseCallbackData(data) !== null
  );
}
