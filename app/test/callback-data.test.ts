import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_DATA_MAX_BYTES,
  MENU_BOOKS,
  MENU_HELP,
  MENU_NEW,
  bookSwitchCallback,
  isCallbackDataValid,
  parseCallbackData,
} from "../src/adapters/telegram/callback-data.js";

describe("callback-данные", () => {
  it("разбирает кнопки меню", () => {
    expect(parseCallbackData(MENU_BOOKS)).toEqual({ kind: "menu", target: "books" });
    expect(parseCallbackData(MENU_HELP)).toEqual({ kind: "menu", target: "help" });
    expect(parseCallbackData(MENU_NEW)).toEqual({ kind: "menu", target: "new" });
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

  it("отклоняет неизвестный формат, лишние поля и невалидный UUID", () => {
    for (const data of [
      "",
      "menu:unknown",
      "book:switch",
      "book:switch:",
      "book:switch:not-a-uuid",
      `book:switch:${randomUUID()}:extra`,
      `chapter:select:${randomUUID()}`,
      "../../etc/passwd",
    ]) {
      expect(parseCallbackData(data), data).toBeNull();
    }
  });

  it("укладывается в лимит Telegram 64 байта", () => {
    const data = bookSwitchCallback(randomUUID());

    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(
      CALLBACK_DATA_MAX_BYTES,
    );
    expect(isCallbackDataValid(data)).toBe(true);
    for (const menu of [MENU_BOOKS, MENU_HELP, MENU_NEW]) {
      expect(isCallbackDataValid(menu)).toBe(true);
    }
    expect(isCallbackDataValid("book:switch:not-a-uuid")).toBe(false);
  });
});
