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
export const MENU_CHAPTERS = "menu:chapters";
export const MENU_STRUCTURE = "menu:structure";
export const MENU_CHAPTER_NEW = "menu:chapter_new";
/** Кнопка «Правка голосом»: следующее голосовое станет инструкцией. */
export const MENU_EDIT = "menu:edit";

/** Ограничение Bot API на `callback_data`, байты. */
export const CALLBACK_DATA_MAX_BYTES = 64;

const BOOK_SWITCH_PREFIX = "book:switch:";
/** Действия с главой: выбор, перестановка выше/ниже. */
const CHAPTER_SELECT_PREFIX = "ch:sel:";
const CHAPTER_UP_PREFIX = "ch:up:";
const CHAPTER_DOWN_PREFIX = "ch:dn:";
/** Решение по правке: подтвердить или отменить предложенный план. */
const EDIT_CONFIRM_PREFIX = "edit:confirm:";
const EDIT_CANCEL_PREFIX = "edit:cancel:";

/** UUID в каноническом виде; версия не важна — неизвестный id обработает сервис. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CallbackAction =
  | {
      kind: "menu";
      target:
        | "books"
        | "help"
        | "new"
        | "chapters"
        | "structure"
        | "chapter-new"
        | "edit";
    }
  | { kind: "book-switch"; bookId: string }
  | { kind: "chapter-select"; chapterId: string }
  | { kind: "chapter-move"; chapterId: string; direction: "up" | "down" }
  | { kind: "edit-confirm"; editId: string }
  | { kind: "edit-cancel"; editId: string };

/** Собирает callback-данные переключения книги. */
export function bookSwitchCallback(bookId: string): string {
  return `${BOOK_SWITCH_PREFIX}${bookId.toLowerCase()}`;
}

/** Собирает callback-данные выбора активной главы. */
export function chapterSelectCallback(chapterId: string): string {
  return `${CHAPTER_SELECT_PREFIX}${chapterId.toLowerCase()}`;
}

/** Собирает callback-данные подтверждения правки. */
export function editConfirmCallback(editId: string): string {
  return `${EDIT_CONFIRM_PREFIX}${editId.toLowerCase()}`;
}

/** Собирает callback-данные отмены правки. */
export function editCancelCallback(editId: string): string {
  return `${EDIT_CANCEL_PREFIX}${editId.toLowerCase()}`;
}

/** Собирает callback-данные перестановки главы выше/ниже. */
export function chapterMoveCallback(chapterId: string, direction: "up" | "down"): string {
  const prefix = direction === "up" ? CHAPTER_UP_PREFIX : CHAPTER_DOWN_PREFIX;
  return `${prefix}${chapterId.toLowerCase()}`;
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
  if (value === MENU_CHAPTERS) {
    return { kind: "menu", target: "chapters" };
  }
  if (value === MENU_STRUCTURE) {
    return { kind: "menu", target: "structure" };
  }
  if (value === MENU_CHAPTER_NEW) {
    return { kind: "menu", target: "chapter-new" };
  }
  if (value === MENU_EDIT) {
    return { kind: "menu", target: "edit" };
  }

  if (value.startsWith(BOOK_SWITCH_PREFIX)) {
    const bookId = value.slice(BOOK_SWITCH_PREFIX.length);
    if (!UUID_PATTERN.test(bookId)) {
      return null;
    }
    return { kind: "book-switch", bookId: bookId.toLowerCase() };
  }

  for (const [prefix, kind] of [
    [EDIT_CONFIRM_PREFIX, "edit-confirm"],
    [EDIT_CANCEL_PREFIX, "edit-cancel"],
  ] as const) {
    if (!value.startsWith(prefix)) {
      continue;
    }
    const editId = value.slice(prefix.length);
    if (!UUID_PATTERN.test(editId)) {
      return null;
    }
    return { kind, editId: editId.toLowerCase() };
  }

  for (const [prefix, direction] of [
    [CHAPTER_SELECT_PREFIX, "select"],
    [CHAPTER_UP_PREFIX, "up"],
    [CHAPTER_DOWN_PREFIX, "down"],
  ] as const) {
    if (!value.startsWith(prefix)) {
      continue;
    }
    const chapterId = value.slice(prefix.length);
    if (!UUID_PATTERN.test(chapterId)) {
      return null;
    }
    const id = chapterId.toLowerCase();
    if (direction === "select") {
      return { kind: "chapter-select", chapterId: id };
    }
    return { kind: "chapter-move", chapterId: id, direction };
  }

  return null;
}

/** Проверка ограничения Telegram для тестов и сборки клавиатур. */
export function isCallbackDataValid(data: string): boolean {
  return (
    Buffer.byteLength(data, "utf8") <= CALLBACK_DATA_MAX_BYTES &&
    parseCallbackData(data) !== null
  );
}
