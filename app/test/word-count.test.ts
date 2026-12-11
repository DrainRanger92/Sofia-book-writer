import { describe, expect, it } from "vitest";
import { countTotalWords, countWords } from "../src/domain/word-count.js";

describe("объём главы в словах", () => {
  it("считает слова, разделённые пробелами и знаками препинания", () => {
    expect(countWords("Привет, мир! Как дела?")).toBe(4);
  });

  it("возвращает 0 для пустого и пробельного текста", () => {
    expect(countWords("")).toBe(0);
    expect(countWords(" \n\t ")).toBe(0);
  });

  it("не считает тире и многоточия словами", () => {
    expect(countWords("— … !!!")).toBe(0);
  });

  it("считает дефисное слово и число целыми словами", () => {
    expect(countWords("кто-то 2026 год")).toBe(3);
  });

  it("суммирует объём глав", () => {
    expect(countTotalWords([{ wordCount: 3 }, { wordCount: 0 }, { wordCount: 5 }])).toBe(8);
    expect(countTotalWords([])).toBe(0);
  });
});
