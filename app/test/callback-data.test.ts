import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_DATA_MAX_BYTES,
  EXPORT_CANCEL,
  MENU_BOOKS,
  MENU_CHAPTERS,
  MENU_CHAPTER_NEW,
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
  isCallbackDataValid,
  parseCallbackData,
} from "../src/adapters/telegram/callback-data.js";

describe("callback-данные", () => {
  it("разбирает кнопки меню", () => {
    expect(parseCallbackData(MENU_BOOKS)).toEqual({ kind: "menu", target: "books" });
    expect(parseCallbackData(MENU_HELP)).toEqual({ kind: "menu", target: "help" });
    expect(parseCallbackData(MENU_NEW)).toEqual({ kind: "menu", target: "new" });
    expect(parseCallbackData(MENU_CHAPTERS)).toEqual({
      kind: "menu",
      target: "chapters",
    });
    expect(parseCallbackData(MENU_STRUCTURE)).toEqual({
      kind: "menu",
      target: "structure",
    });
    expect(parseCallbackData(MENU_CHAPTER_NEW)).toEqual({
      kind: "menu",
      target: "chapter-new",
    });
    expect(parseCallbackData(MENU_EDIT)).toEqual({ kind: "menu", target: "edit" });
    expect(parseCallbackData(MENU_EXPORT)).toEqual({ kind: "menu", target: "export" });
  });

  it("разбирает меню экспорта: книга, вся книга, глава, формат и отмена", () => {
    const bookId = randomUUID();
    const chapterId = randomUUID();

    expect(parseCallbackData(EXPORT_CANCEL)).toEqual({ kind: "export-cancel" });
    expect(parseCallbackData(exportBookCallback(bookId))).toEqual({
      kind: "export-book",
      bookId,
    });
    expect(parseCallbackData(exportWholeBookCallback(bookId))).toEqual({
      kind: "export-whole-book",
      bookId,
    });
    expect(parseCallbackData(exportChapterListCallback(bookId))).toEqual({
      kind: "export-chapter-list",
      bookId,
    });
    expect(parseCallbackData(exportChapterCallback(chapterId))).toEqual({
      kind: "export-chapter",
      chapterId,
    });
    expect(parseCallbackData(exportFormatCallback("book", bookId, "markdown"))).toEqual({
      kind: "export-format",
      scope: "book",
      targetId: bookId,
      format: "markdown",
    });
    expect(parseCallbackData(exportFormatCallback("chapter", chapterId, "docx"))).toEqual({
      kind: "export-format",
      scope: "chapter",
      targetId: chapterId,
      format: "docx",
    });
    // UUID нормализуется к нижнему регистру, как и в остальных callback.
    expect(parseCallbackData(`exp:b:${bookId.toUpperCase()}`)).toEqual({
      kind: "export-book",
      bookId,
    });
  });

  it("разбирает решение по правке и нормализует UUID", () => {
    const editId = randomUUID();

    expect(parseCallbackData(editConfirmCallback(editId))).toEqual({
      kind: "edit-confirm",
      editId,
    });
    expect(parseCallbackData(editCancelCallback(editId))).toEqual({
      kind: "edit-cancel",
      editId,
    });
    expect(parseCallbackData(`edit:confirm:${editId.toUpperCase()}`)).toEqual({
      kind: "edit-confirm",
      editId,
    });
  });

  it("разбирает переключение книги и нормализует UUID к нижнему регистру", () => {
    const bookId = randomUUID();
    const data = bookSwitchCallback(bookId);

    expect(parseCallbackData(data)).toEqual({ kind: "book-switch", bookId });
    expect(parseCallbackData(`book:switch:${bookId.toUpperCase()}`)).toEqual({
      kind: "book-switch",
      bookId,
    });
  });

  it("разбирает выбор и перестановку главы, нормализуя UUID", () => {
    const chapterId = randomUUID();

    expect(parseCallbackData(chapterSelectCallback(chapterId))).toEqual({
      kind: "chapter-select",
      chapterId,
    });
    expect(parseCallbackData(chapterMoveCallback(chapterId, "up"))).toEqual({
      kind: "chapter-move",
      chapterId,
      direction: "up",
    });
    expect(parseCallbackData(chapterMoveCallback(chapterId, "down"))).toEqual({
      kind: "chapter-move",
      chapterId,
      direction: "down",
    });
    expect(parseCallbackData(`ch:sel:${chapterId.toUpperCase()}`)).toEqual({
      kind: "chapter-select",
      chapterId,
    });
  });

  it("отклоняет неизвестный формат, лишние поля и невалидный UUID", () => {
    for (const data of [
      "",
      "menu:unknown",
      "book:switch",
      "book:switch:",
      "book:switch:not-a-uuid",
      `book:switch:${randomUUID()}:extra`,
      "chapter:select:not-a-uuid",
      "ch:sel",
      "ch:sel:",
      "ch:sel:not-a-uuid",
      `ch:sel:${randomUUID()}:extra`,
      "ch:xx:00000000-0000-0000-0000-000000000000",
      "edit:confirm",
      "edit:confirm:",
      "edit:confirm:not-a-uuid",
      "edit:cancel:not-a-uuid",
      `edit:confirm:${randomUUID()}:extra`,
      "edit:unknown:00000000-0000-0000-0000-000000000000",
      "exp:",
      "exp:x:extra",
      "exp:b",
      "exp:b:",
      "exp:b:not-a-uuid",
      `exp:b:${randomUUID()}:extra`,
      "exp:cl:not-a-uuid",
      "exp:c:",
      "exp:c:not-a-uuid",
      "exp:f",
      "exp:f:",
      "exp:f:b",
      "exp:f:xb:00000000-0000-4000-8000-000000000000:md",
      "exp:f:b:not-a-uuid:md",
      "exp:f:b:00000000-0000-4000-8000-000000000000",
      "exp:f:b:00000000-0000-4000-8000-000000000000:pdf",
      // Метка формата — недоверенный payload: ключи прототипа не формат (T-015).
      "exp:f:b:00000000-0000-4000-8000-000000000000:constructor",
      "exp:f:b:00000000-0000-4000-8000-000000000000:__proto__",
      "exp:f:c:00000000-0000-4000-8000-000000000000:toString",
      "exp:f:c:00000000-0000-4000-8000-000000000000:hasOwnProperty",
      "exp:f:b:00000000-0000-4000-8000-000000000000:md:extra",
      "menu:exportx",
      "../../etc/passwd",
    ]) {
      expect(parseCallbackData(data), data).toBeNull();
    }
  });

  it("укладывается в лимит Telegram 64 байта", () => {
    const bookData = bookSwitchCallback(randomUUID());

    expect(Buffer.byteLength(bookData, "utf8")).toBeLessThanOrEqual(
      CALLBACK_DATA_MAX_BYTES,
    );
    expect(isCallbackDataValid(bookData)).toBe(true);
    for (const menu of [
      MENU_BOOKS,
      MENU_HELP,
      MENU_NEW,
      MENU_CHAPTERS,
      MENU_STRUCTURE,
      MENU_CHAPTER_NEW,
      MENU_EDIT,
      MENU_EXPORT,
      EXPORT_CANCEL,
    ]) {
      expect(isCallbackDataValid(menu)).toBe(true);
    }
    for (const chapterData of [
      chapterSelectCallback(randomUUID()),
      chapterMoveCallback(randomUUID(), "up"),
      chapterMoveCallback(randomUUID(), "down"),
    ]) {
      expect(Buffer.byteLength(chapterData, "utf8")).toBeLessThanOrEqual(
        CALLBACK_DATA_MAX_BYTES,
      );
      expect(isCallbackDataValid(chapterData)).toBe(true);
    }
    for (const editData of [
      editConfirmCallback(randomUUID()),
      editCancelCallback(randomUUID()),
    ]) {
      expect(Buffer.byteLength(editData, "utf8")).toBeLessThanOrEqual(
        CALLBACK_DATA_MAX_BYTES,
      );
      expect(isCallbackDataValid(editData)).toBe(true);
    }
    // Все шаги меню экспорта: книга, вся книга, глава, оба формата (T-014).
    const exportValues = [
      exportBookCallback(randomUUID()),
      exportWholeBookCallback(randomUUID()),
      exportChapterListCallback(randomUUID()),
      exportChapterCallback(randomUUID()),
      exportFormatCallback("book", randomUUID(), "markdown"),
      exportFormatCallback("book", randomUUID(), "docx"),
      exportFormatCallback("chapter", randomUUID(), "markdown"),
      exportFormatCallback("chapter", randomUUID(), "docx"),
    ];
    for (const exportData of exportValues) {
      expect(Buffer.byteLength(exportData, "utf8")).toBeLessThanOrEqual(
        CALLBACK_DATA_MAX_BYTES,
      );
      expect(isCallbackDataValid(exportData), exportData).toBe(true);
    }
    expect(isCallbackDataValid("book:switch:not-a-uuid")).toBe(false);
    expect(isCallbackDataValid("ch:sel:not-a-uuid")).toBe(false);
    expect(isCallbackDataValid("edit:confirm:not-a-uuid")).toBe(false);
    expect(isCallbackDataValid("exp:f:b:not-a-uuid:md")).toBe(false);
  });
});
