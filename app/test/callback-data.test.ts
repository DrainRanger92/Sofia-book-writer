import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_DATA_MAX_BYTES,
  MENU_BOOKS,
  MENU_CHAPTERS,
  MENU_CHAPTER_NEW,
  MENU_HELP,
  MENU_NEW,
  MENU_STRUCTURE,
  bookSwitchCallback,
  chapterMoveCallback,
  chapterSelectCallback,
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
    expect(isCallbackDataValid("book:switch:not-a-uuid")).toBe(false);
    expect(isCallbackDataValid("ch:sel:not-a-uuid")).toBe(false);
  });
});
