/**
 * Детерминированный предпросмотр правки (T-011, `domain/edit-preview.ts`).
 *
 * Проверяются все четыре операции плана, безопасный фрагмент при отсутствии
 * затронутого абзаца и повторяемость: один и тот же текст и план всегда дают
 * один и тот же фрагмент, поэтому `GET /api/edits/:editId` после перезагрузки
 * страницы совпадает с ответом `POST`. Сеть, БД и токены не нужны.
 */
import { describe, expect, it } from "vitest";
import {
  computeEditPreview,
  editPreviewFragmentSchema,
} from "../src/domain/edit-preview.js";
import type { EditOperation } from "../src/domain/types.js";

const CHAPTER = "Первый абзац.\n\nВторой абзац длинный.\n\nТретий абзац.";

describe("предпросмотр правки (T-011)", () => {
  it("shorten_paragraph: показывает заменяемый абзац и его новую версию", () => {
    const operations: EditOperation[] = [
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
    ];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    // Схема контракта принимает результат как есть.
    expect(
      editPreviewFragmentSchema.parse(computeEditPreview(CHAPTER, operations)),
    ).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
  });

  it("move_block: показывает, что встало на новое место", () => {
    const operations: EditOperation[] = [{ type: "move_block", from: 2, to: 0 }];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Третий абзац.",
    });
  });

  it("delete_last: возвращает удалённый абзац и пустое «стало», не теряя текст", () => {
    expect(computeEditPreview(CHAPTER, [{ type: "delete_last" }])).toEqual({
      paragraphIndex: 2,
      before: "Третий абзац.",
      after: "",
    });
  });

  it("replace_text: показывает абзац целиком, в котором прошла замена", () => {
    const operations: EditOperation[] = [
      { type: "replace_text", find: "Второй абзац", replace: "Средний абзац" },
    ];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Средний абзац длинный.",
    });
  });

  it("replace_text с пустой заменой: абзац остаётся, но без удалённой части", () => {
    const operations: EditOperation[] = [
      { type: "replace_text", find: " длинный", replace: "" },
    ];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй абзац.",
    });
  });

  it("несколько операций: фрагмент начинается с первого изменённого абзаца", () => {
    const operations: EditOperation[] = [
      { type: "shorten_paragraph", paragraphIndex: 0, text: "Коротко." },
      { type: "delete_last" },
    ];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Коротко.",
    });
  });

  it("shorten_paragraph на несколько абзацев: показывает первый из них", () => {
    const operations: EditOperation[] = [
      { type: "shorten_paragraph", paragraphIndex: 0, text: "Раз.\n\nДва." },
    ];

    expect(computeEditPreview(CHAPTER, operations)).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Раз.",
    });
  });

  it("план без видимого изменения даёт безопасный фрагмент первого абзаца", () => {
    // `move_block` на то же место ничего не меняет: фрагмент не пустой и не
    // теряет текст — автор видит первый абзац без изменений.
    expect(computeEditPreview(CHAPTER, [{ type: "move_block", from: 0, to: 0 }])).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Первый абзац.",
    });
    expect(
      computeEditPreview(CHAPTER, [{ type: "replace_text", find: "Первый", replace: "Первый" }]),
    ).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Первый абзац.",
    });
  });

  it("неприменимый план и пустая глава дают безопасный фрагмент без исключения", () => {
    expect(
      computeEditPreview(CHAPTER, [
        { type: "shorten_paragraph", paragraphIndex: 9, text: "Нет такого." },
      ]),
    ).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Первый абзац.",
    });

    for (const chapterText of ["", "   "]) {
      expect(computeEditPreview(chapterText, [{ type: "delete_last" }])).toEqual({
        paragraphIndex: 0,
        before: "",
        after: "",
      });
    }
  });

  it("детерминирован: повторный вызов с теми же входными данными даёт тот же фрагмент", () => {
    const operations: EditOperation[] = [
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
      { type: "delete_last" },
    ];
    const first = computeEditPreview(CHAPTER, operations);
    // Новый массив операций и та же глава: кэша и состояния нет.
    const second = computeEditPreview(CHAPTER, [...operations]);

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });
});
