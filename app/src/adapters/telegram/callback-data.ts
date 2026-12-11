/**
 * Протокол callback-данных. Telegram ограничивает `callback_data` 64 байтами,
 * поэтому используются короткие префиксы, а UUID передаётся без лишних полей.
 *
 * Payload недоверенный: разбор проверяет формат, а владелец объекта всё равно
 * берётся из update и проверяется запросом с `ownerId` (см. router).
 */
import type { ExportScope } from "../export/common.js";
import type { ExportFormat } from "../export/renderers.js";

export const MENU_BOOKS = "menu:books";
export const MENU_HELP = "menu:help";
export const MENU_NEW = "menu:new";
export const MENU_CHAPTERS = "menu:chapters";
export const MENU_STRUCTURE = "menu:structure";
export const MENU_CHAPTER_NEW = "menu:chapter_new";
/** Кнопка «Правка голосом»: следующее голосовое станет инструкцией. */
export const MENU_EDIT = "menu:edit";
/** Кнопка «Экспорт»: книга → вся книга/глава → формат (T-014). */
export const MENU_EXPORT = "menu:export";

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

/** Меню экспорта (T-014): книга → «вся книга»/«глава» → формат. */
const EXPORT_SELECT_BOOK_PREFIX = "exp:b:";
const EXPORT_WHOLE_BOOK_PREFIX = "exp:wb:";
const EXPORT_CHAPTER_LIST_PREFIX = "exp:cl:";
const EXPORT_SELECT_CHAPTER_PREFIX = "exp:c:";
const EXPORT_FORMAT_PREFIX = "exp:f:";
/** Отмена сценария: данные не меняются, автор возвращается в меню. */
export const EXPORT_CANCEL = "exp:x";

/**
 * Короткие метки формата в callback: `exp:f:b:<uuid>:md` укладывается в 64 байта.
 *
 * `Map`, а не объект: метка приходит из недоверенного payload, и `constructor`,
 * `__proto__` или `toString` из прототипа не должны выглядеть известным форматом
 * (T-015 — аудит изоляции и недоверенных callback).
 */
const FORMAT_MARKERS: ReadonlyMap<string, ExportFormat> = new Map([
  ["md", "markdown"],
  ["docx", "docx"],
]);

const FORMAT_TO_MARKER: Readonly<Record<ExportFormat, string>> = {
  markdown: "md",
  docx: "docx",
};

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
        | "edit"
        | "export";
    }
  | { kind: "book-switch"; bookId: string }
  | { kind: "chapter-select"; chapterId: string }
  | { kind: "chapter-move"; chapterId: string; direction: "up" | "down" }
  | { kind: "edit-confirm"; editId: string }
  | { kind: "edit-cancel"; editId: string }
  /** Меню экспорта: выбрана книга — показать «вся книга»/«глава». */
  | { kind: "export-book"; bookId: string }
  /** Выбрана «вся книга» — показать форматы Markdown/DOCX. */
  | { kind: "export-whole-book"; bookId: string }
  /** Выбрана «глава» — показать только главы этой книги. */
  | { kind: "export-chapter-list"; bookId: string }
  /** Выбрана конкретная глава — показать форматы Markdown/DOCX. */
  | { kind: "export-chapter"; chapterId: string }
  /** Выбран формат: экспортировать книгу или главу владельца. */
  | {
      kind: "export-format";
      scope: ExportScope;
      targetId: string;
      format: ExportFormat;
    }
  /** «Отмена»: сценарий завершён, данные не меняются. */
  | { kind: "export-cancel" };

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

/** Шаг меню экспорта: выбрана книга — дальше «вся книга» или «глава». */
export function exportBookCallback(bookId: string): string {
  return `${EXPORT_SELECT_BOOK_PREFIX}${bookId.toLowerCase()}`;
}

/** «Вся книга»: следующий шаг — формат Markdown/DOCX. */
export function exportWholeBookCallback(bookId: string): string {
  return `${EXPORT_WHOLE_BOOK_PREFIX}${bookId.toLowerCase()}`;
}

/** «Только глава»: следующий шаг — главы выбранной книги. */
export function exportChapterListCallback(bookId: string): string {
  return `${EXPORT_CHAPTER_LIST_PREFIX}${bookId.toLowerCase()}`;
}

/** Выбор главы в меню экспорта: следующий шаг — формат файла. */
export function exportChapterCallback(chapterId: string): string {
  return `${EXPORT_SELECT_CHAPTER_PREFIX}${chapterId.toLowerCase()}`;
}

/**
 * Выбор формата: `exp:f:b:<uuid>:md` для книги, `exp:f:c:<uuid>:docx` для
 * главы. Метки формата короткие, чтобы данные уложились в 64 байта Telegram.
 */
export function exportFormatCallback(
  scope: ExportScope,
  targetId: string,
  format: ExportFormat,
): string {
  const scopeMarker = scope === "book" ? "b" : "c";
  return `${EXPORT_FORMAT_PREFIX}${scopeMarker}:${targetId.toLowerCase()}:${FORMAT_TO_MARKER[format]}`;
}

/** UUID из хвоста callback-данных; `null` — формат хвоста неверный. */
function uuidOrNull(value: string): string | null {
  return UUID_PATTERN.test(value) ? value.toLowerCase() : null;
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
  if (value === MENU_EXPORT) {
    return { kind: "menu", target: "export" };
  }
  if (value === EXPORT_CANCEL) {
    return { kind: "export-cancel" };
  }

  if (value.startsWith(EXPORT_SELECT_BOOK_PREFIX)) {
    const bookId = uuidOrNull(value.slice(EXPORT_SELECT_BOOK_PREFIX.length));
    return bookId === null ? null : { kind: "export-book", bookId };
  }
  if (value.startsWith(EXPORT_WHOLE_BOOK_PREFIX)) {
    const bookId = uuidOrNull(value.slice(EXPORT_WHOLE_BOOK_PREFIX.length));
    return bookId === null ? null : { kind: "export-whole-book", bookId };
  }
  if (value.startsWith(EXPORT_CHAPTER_LIST_PREFIX)) {
    const bookId = uuidOrNull(value.slice(EXPORT_CHAPTER_LIST_PREFIX.length));
    return bookId === null ? null : { kind: "export-chapter-list", bookId };
  }
  if (value.startsWith(EXPORT_SELECT_CHAPTER_PREFIX)) {
    const chapterId = uuidOrNull(value.slice(EXPORT_SELECT_CHAPTER_PREFIX.length));
    return chapterId === null ? null : { kind: "export-chapter", chapterId };
  }
  if (value.startsWith(EXPORT_FORMAT_PREFIX)) {
    const parts = value.slice(EXPORT_FORMAT_PREFIX.length).split(":");
    if (parts.length !== 3) {
      return null;
    }
    const [scopeMarker, rawTargetId, formatMarker] = parts;
    if (scopeMarker !== "b" && scopeMarker !== "c") {
      return null;
    }
    const targetId = rawTargetId === undefined ? null : uuidOrNull(rawTargetId);
    const format = formatMarker === undefined ? undefined : FORMAT_MARKERS.get(formatMarker);
    if (targetId === null || format === undefined) {
      return null;
    }
    return {
      kind: "export-format",
      scope: scopeMarker === "b" ? "book" : "chapter",
      targetId,
      format,
    };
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
