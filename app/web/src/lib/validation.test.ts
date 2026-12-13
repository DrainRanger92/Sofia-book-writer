import { describe, expect, it } from "vitest";
import { newIdempotencyKey } from "./uuid";
import {
  BOOK_TITLE_REQUIRED_MESSAGE,
  BOOK_TITLE_TOO_LONG_MESSAGE,
  CHAPTER_TITLE_REQUIRED_MESSAGE,
  CHAPTER_TITLE_SINGLE_LINE_MESSAGE,
  CHAPTER_TITLE_TOO_LONG_MESSAGE,
  EDIT_INSTRUCTION_MAX_LENGTH,
  EDIT_INSTRUCTION_REQUIRED_MESSAGE,
  EDIT_INSTRUCTION_TOO_LONG_MESSAGE,
  TITLE_MAX_LENGTH,
  validateBookTitle,
  validateChapterTitle,
  validateEditInstruction,
} from "./validation";

describe("валидация названия книги", () => {
  it("принимает 1…200 символов после trim", () => {
    expect(validateBookTitle("Моя книга")).toEqual({ ok: true, value: "Моя книга" });
    expect(validateBookTitle("  Моя книга  ")).toEqual({
      ok: true,
      value: "Моя книга",
    });
    expect(validateBookTitle("а".repeat(TITLE_MAX_LENGTH))).toEqual({
      ok: true,
      value: "а".repeat(TITLE_MAX_LENGTH),
    });
  });

  it("не считает пробелы названием и объясняет это по-русски", () => {
    expect(validateBookTitle("")).toEqual({
      ok: false,
      value: "",
      error: BOOK_TITLE_REQUIRED_MESSAGE,
    });
    expect(validateBookTitle("   ")).toEqual({
      ok: false,
      value: "",
      error: BOOK_TITLE_REQUIRED_MESSAGE,
    });
  });

  it("отклоняет название длиннее 200 символов, сохраняя значение", () => {
    const long = "а".repeat(TITLE_MAX_LENGTH + 1);
    expect(validateBookTitle(long)).toEqual({
      ok: false,
      value: long,
      error: BOOK_TITLE_TOO_LONG_MESSAGE,
    });
  });

  it("считает символы, а не единицы UTF-16", () => {
    // Эмодзи занимает две единицы UTF-16; предел — 200 символов.
    expect(validateBookTitle("😀".repeat(TITLE_MAX_LENGTH)).ok).toBe(true);
    expect(validateBookTitle("😀".repeat(TITLE_MAX_LENGTH + 1)).ok).toBe(false);
  });
});

describe("валидация названия главы", () => {
  it("принимает одну строку 1…200 символов после trim", () => {
    expect(validateChapterTitle("Начало")).toEqual({
      ok: true,
      value: "Начало",
    });
    expect(validateChapterTitle("  Глава 1. Начало  ")).toEqual({
      ok: true,
      value: "Глава 1. Начало",
    });
    expect(validateChapterTitle("а".repeat(TITLE_MAX_LENGTH)).ok).toBe(true);
  });

  it("не считает пробелы названием и объясняет это по-русски", () => {
    expect(validateChapterTitle("   ")).toEqual({
      ok: false,
      value: "",
      error: CHAPTER_TITLE_REQUIRED_MESSAGE,
    });
  });

  it("отклоняет перевод строки и сохраняет ввод без потери", () => {
    const raw = "Глава\nвторая";
    expect(validateChapterTitle(raw)).toEqual({
      ok: false,
      value: raw,
      error: CHAPTER_TITLE_SINGLE_LINE_MESSAGE,
    });
    expect(validateChapterTitle("Глава\rвторая").ok).toBe(false);
  });

  it("отклоняет название длиннее 200 символов с русской ошибкой", () => {
    const long = "а".repeat(TITLE_MAX_LENGTH + 1);
    expect(validateChapterTitle(long)).toEqual({
      ok: false,
      value: long,
      error: CHAPTER_TITLE_TOO_LONG_MESSAGE,
    });
    // Эмодзи занимает две единицы UTF-16; предел — 200 символов.
    expect(validateChapterTitle("😀".repeat(TITLE_MAX_LENGTH)).ok).toBe(true);
    expect(validateChapterTitle("😀".repeat(TITLE_MAX_LENGTH + 1)).ok).toBe(false);
  });
});

describe("валидация инструкции правки", () => {
  it("принимает инструкцию 1…2000 символов после trim", () => {
    expect(validateEditInstruction("Сократи первый абзац.")).toEqual({
      ok: true,
      value: "Сократи первый абзац.",
    });
    expect(validateEditInstruction("  переставь финал  ")).toEqual({
      ok: true,
      value: "переставь финал",
    });
    expect(
      validateEditInstruction("а".repeat(EDIT_INSTRUCTION_MAX_LENGTH)).ok,
    ).toBe(true);
  });

  it("не считает пробелы инструкцией и не теряет ввод", () => {
    expect(validateEditInstruction("   ")).toEqual({
      ok: false,
      value: "",
      error: EDIT_INSTRUCTION_REQUIRED_MESSAGE,
    });
  });

  it("отклоняет инструкцию длиннее 2000 символов, сохраняя текст", () => {
    const long = "а".repeat(EDIT_INSTRUCTION_MAX_LENGTH + 1);
    expect(validateEditInstruction(long)).toEqual({
      ok: false,
      value: long,
      error: EDIT_INSTRUCTION_TOO_LONG_MESSAGE,
    });
  });
});

describe("Idempotency-Key", () => {
  it("выдаёт UUID v4 и не повторяется", () => {
    const first = newIdempotencyKey();
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(newIdempotencyKey()).not.toBe(first);
  });
});
