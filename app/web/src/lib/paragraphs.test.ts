import { describe, expect, it } from "vitest";
import { splitParagraphs as serverSplitParagraphs } from "../../../src/domain/edit-plan.js";
import { splitParagraphs } from "./paragraphs";

/**
 * Паритет помощника абзацев с серверным `splitParagraphs`: экран «Глава»
 * передаёт 0-основанный индекс абзаца в `?paragraph=N`, а сервер проверяет
 * его по тому же разбиению.
 */
describe("абзацы главы: web/src/lib/paragraphs.ts", () => {
  it("разбивает текст по пустой строке и отбрасывает пустые блоки", () => {
    expect(splitParagraphs("")).toEqual([]);
    expect(splitParagraphs("  \n\t \n")).toEqual([]);
    expect(splitParagraphs("Один.")).toEqual(["Один."]);
    expect(splitParagraphs("\n\nПервый.\n\n\n\nВторой.\n\n")).toEqual([
      "Первый.",
      "Второй.",
    ]);
    expect(splitParagraphs("Первая строка.\nВторая строка.")).toEqual([
      "Первая строка.\nВторая строка.",
    ]);
  });

  it("совпадает с серверным splitParagraphs на наборах текстов", () => {
    const samples = [
      "",
      "  \n\t ",
      "Один абзац.",
      "\n\nПервый.\n\n\n\nВторой.\n\n",
      "Первая строка.\nВторая строка.",
      "  Абзац с отступами.  \n \n\tВторой абзац.\t\n",
      "А\n\n\nБ\n \nВ",
      "Текст.\r\n\r\nЕщё текст.",
    ];
    for (const text of samples) {
      expect(splitParagraphs(text), JSON.stringify(text)).toEqual(
        serverSplitParagraphs(text),
      );
    }
  });
});
