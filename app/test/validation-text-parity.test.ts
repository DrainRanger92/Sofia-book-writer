/**
 * Паритет текстов валидации UI и API (T-015).
 *
 * `web/src/lib/validation.ts` намеренно не импортирует `src/api/contracts.ts`:
 * UI не должен тянуть `zod` в клиентский бандл. Поэтому пределы и русские
 * тексты продублированы, а этот тест ловит их расхождение до того, как автор
 * увидит две разные формулировки одной ошибки.
 */
import { describe, expect, it } from "vitest";
import {
  BOOK_TITLE_MAX_LENGTH,
  BOOK_TITLE_REQUIRED_MESSAGE,
  BOOK_TITLE_TOO_LONG_MESSAGE,
  CHAPTER_TITLE_REQUIRED_MESSAGE,
  CHAPTER_TITLE_SINGLE_LINE_MESSAGE,
  CHAPTER_TITLE_TOO_LONG_MESSAGE,
  EDIT_INSTRUCTION_MAX_LENGTH,
  EDIT_INSTRUCTION_REQUIRED_MESSAGE,
  EDIT_INSTRUCTION_TOO_LONG_MESSAGE,
} from "../src/api/contracts.js";
import {
  BOOK_TITLE_REQUIRED_MESSAGE as UI_BOOK_TITLE_REQUIRED_MESSAGE,
  BOOK_TITLE_TOO_LONG_MESSAGE as UI_BOOK_TITLE_TOO_LONG_MESSAGE,
  CHAPTER_TITLE_REQUIRED_MESSAGE as UI_CHAPTER_TITLE_REQUIRED_MESSAGE,
  CHAPTER_TITLE_SINGLE_LINE_MESSAGE as UI_CHAPTER_TITLE_SINGLE_LINE_MESSAGE,
  CHAPTER_TITLE_TOO_LONG_MESSAGE as UI_CHAPTER_TITLE_TOO_LONG_MESSAGE,
  EDIT_INSTRUCTION_MAX_LENGTH as UI_EDIT_INSTRUCTION_MAX_LENGTH,
  EDIT_INSTRUCTION_REQUIRED_MESSAGE as UI_EDIT_INSTRUCTION_REQUIRED_MESSAGE,
  EDIT_INSTRUCTION_TOO_LONG_MESSAGE as UI_EDIT_INSTRUCTION_TOO_LONG_MESSAGE,
  TITLE_MAX_LENGTH,
} from "../web/src/lib/validation.js";

describe("тексты валидации UI совпадают с контрактом API", () => {
  it("держит общий предел названия книги и главы", () => {
    expect(TITLE_MAX_LENGTH).toBe(BOOK_TITLE_MAX_LENGTH);
    expect(TITLE_MAX_LENGTH).toBe(200);
  });

  it("не расходится в русских сообщениях о названии книги", () => {
    expect(UI_BOOK_TITLE_REQUIRED_MESSAGE).toBe(BOOK_TITLE_REQUIRED_MESSAGE);
    expect(UI_BOOK_TITLE_TOO_LONG_MESSAGE).toBe(BOOK_TITLE_TOO_LONG_MESSAGE);
  });

  it("не расходится в русских сообщениях о названии главы", () => {
    expect(UI_CHAPTER_TITLE_REQUIRED_MESSAGE).toBe(CHAPTER_TITLE_REQUIRED_MESSAGE);
    expect(UI_CHAPTER_TITLE_SINGLE_LINE_MESSAGE).toBe(
      CHAPTER_TITLE_SINGLE_LINE_MESSAGE,
    );
    expect(UI_CHAPTER_TITLE_TOO_LONG_MESSAGE).toBe(CHAPTER_TITLE_TOO_LONG_MESSAGE);
  });

  it("держит общий предел и тексты инструкции правки", () => {
    expect(UI_EDIT_INSTRUCTION_MAX_LENGTH).toBe(EDIT_INSTRUCTION_MAX_LENGTH);
    expect(UI_EDIT_INSTRUCTION_REQUIRED_MESSAGE).toBe(
      EDIT_INSTRUCTION_REQUIRED_MESSAGE,
    );
    expect(UI_EDIT_INSTRUCTION_TOO_LONG_MESSAGE).toBe(
      EDIT_INSTRUCTION_TOO_LONG_MESSAGE,
    );
  });
});
