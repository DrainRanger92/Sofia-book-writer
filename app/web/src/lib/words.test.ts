import { describe, expect, it } from "vitest";
import { wordsLabel } from "./words";

describe("объём в словах", () => {
  it("склоняет «слово» как на сервере: 1 слово, 2 слова, 5 слов", () => {
    expect(wordsLabel(0)).toBe("0 слов");
    expect(wordsLabel(1)).toBe("1 слово");
    expect(wordsLabel(2)).toBe("2 слова");
    expect(wordsLabel(4)).toBe("4 слова");
    expect(wordsLabel(5)).toBe("5 слов");
    expect(wordsLabel(11)).toBe("11 слов");
    expect(wordsLabel(21)).toBe("21 слово");
    expect(wordsLabel(22)).toBe("22 слова");
    expect(wordsLabel(25)).toBe("25 слов");
    expect(wordsLabel(101)).toBe("101 слово");
    expect(wordsLabel(111)).toBe("111 слов");
  });

  it("не показывает отрицательный и дробный объём", () => {
    expect(wordsLabel(-5)).toBe("0 слов");
    expect(wordsLabel(2.9)).toBe("2 слова");
    expect(wordsLabel(Number.NaN)).toBe("0 слов");
  });
});
