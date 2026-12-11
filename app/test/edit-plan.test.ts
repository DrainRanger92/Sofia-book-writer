import { describe, expect, it } from "vitest";
import {
  EditPlanApplicationError,
  applyEditOperations,
  buildEditPlan,
  chapterHash,
  parseModelEditPlan,
  parseStoredEditPlan,
  splitParagraphs,
} from "../src/domain/edit-plan.js";
import type { EditPlan } from "../src/ports/llm.js";

/**
 * Детерминированное применение плана и разбор ответа модели проверяются без
 * сети: это контракт, на который опираются LLM-адаптер (T-008) и сервис правок
 * (T-010).
 */

const CHAPTER = [
  "Первый абзац.",
  "Второй абзац.",
  "Третий абзац.",
].join("\n\n");

describe("EditPlan: разбор ответа модели", () => {
  it("принимает JSON и снимает markdown-ограждение", () => {
    const plan = { summary: "Убрать последний абзац", operations: [{ type: "delete_last" }] };

    const plain = parseModelEditPlan(JSON.stringify(plan));
    const fenced = parseModelEditPlan("```json\n" + JSON.stringify(plan) + "\n```");

    expect(plain).toEqual({ kind: "ok", plan });
    expect(fenced).toEqual({ kind: "ok", plan });
  });

  it.each([
    ["", "empty"],
    ["   \n", "empty"],
    ["{ не json", "invalid-json"],
    ["[]", "invalid-schema"],
    [JSON.stringify({ summary: "x", operations: [] }), "invalid-schema"],
    [
      JSON.stringify({ summary: "x", operations: [{ type: "unknown" }] }),
      "invalid-schema",
    ],
    [
      JSON.stringify({ summary: "x", operations: [{ type: "replace_text", find: "" }] }),
      "invalid-schema",
    ],
  ])("различает пустой ответ, JSON и схему (%s)", (raw, kind) => {
    expect(parseModelEditPlan(raw).kind).toBe(kind);
  });

  it("отбрасывает поля baseHash и previewText от модели", () => {
    const parsed = parseModelEditPlan(
      JSON.stringify({
        summary: "Убрать последний абзац",
        operations: [{ type: "delete_last" }],
        baseHash: "model-hash",
        previewText: "модель придумала предпросмотр",
      }),
    );

    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") {
      expect(parsed.plan).not.toHaveProperty("baseHash");
      expect(parsed.plan).not.toHaveProperty("previewText");
    }
  });
});

describe("EditPlan: детерминированное применение", () => {
  it("применяет операции по порядку, каждая видит результат предыдущих", () => {
    const result = applyEditOperations(CHAPTER, [
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." },
      { type: "move_block", from: 0, to: 2 },
      { type: "delete_last" },
    ]);

    expect(result).toBe(["Второй коротко.", "Третий абзац."].join("\n\n"));
  });

  it("replace_text заменяет только первое вхождение", () => {
    const result = applyEditOperations("река и река", [
      { type: "replace_text", find: "река", replace: "море" },
    ]);

    expect(result).toBe("море и река");
  });

  it.each([
    [{ type: "shorten_paragraph", paragraphIndex: 5, text: "Текст." }, "paragraph-out-of-range"],
    [{ type: "move_block", from: 0, to: 5 }, "block-out-of-range"],
    [{ type: "replace_text", find: "нет такого", replace: "x" }, "not-found"],
    [{ type: "delete_last" }, "empty-result"],
  ] as const)("неприменимая операция %o даёт %s", (operation, reason) => {
    const text = operation.type === "delete_last" ? "Единственный абзац." : CHAPTER;

    expect(() => applyEditOperations(text, [operation])).toThrow(EditPlanApplicationError);
    try {
      applyEditOperations(text, [operation]);
    } catch (error) {
      expect((error as EditPlanApplicationError).reason).toBe(reason);
    }
  });

  it("parseStoredEditPlan принимает только план с baseHash и previewText приложения", () => {
    const base = { summary: "Убрать последний абзац", operations: [{ type: "delete_last" as const }] };

    expect(parseStoredEditPlan(base)).toBeNull();
    expect(
      parseStoredEditPlan({ ...base, previewText: "Первый.", baseHash: "не-хеш" }),
    ).toBeNull();
    const stored = parseStoredEditPlan({
      ...base,
      previewText: "Первый абзац.\n\nВторой абзац.",
      baseHash: chapterHash(CHAPTER),
    });
    expect(stored?.baseHash).toBe(chapterHash(CHAPTER));
    expect(stored?.operations).toEqual(base.operations);
  });

  it("buildEditPlan считает baseHash и previewText сам", () => {
    // Тип плана приходит из порта LLM: сервис правок (T-010) не зависит от адаптера.
    const plan: EditPlan = buildEditPlan({
      summary: "Убрать последний абзац",
      operations: [{ type: "delete_last" }],
      chapterText: CHAPTER,
    });

    expect(plan.previewText).toBe(["Первый абзац.", "Второй абзац."].join("\n\n"));
    expect(plan.baseHash).toBe(chapterHash(CHAPTER));
    expect(plan.baseHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("shorten_paragraph раскладывает многоабзацную замену и сохраняет индексы", () => {
    // Регресс из ревью: замена с пустой строкой не должна оставлять «слипшийся»
    // абзац, иначе индексы следующих операций расходятся с итоговым текстом.
    const result = applyEditOperations(CHAPTER, [
      { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый.\n\nВторой новый." },
      { type: "delete_last" },
    ]);

    expect(result).toBe(
      ["Первый.", "Второй новый.", "Второй абзац."].join("\n\n"),
    );
  });

  it.each([
    [{ type: "shorten_paragraph", paragraphIndex: -1, text: "x" }, "paragraph-out-of-range"],
    [{ type: "move_block", from: -1, to: 0 }, "block-out-of-range"],
    [{ type: "move_block", from: 0, to: -1 }, "block-out-of-range"],
  ] as const)("отрицательный индекс в операции %o не применяется", (operation, reason) => {
    try {
      applyEditOperations(CHAPTER, [operation]);
      throw new Error("ожидалась ошибка применения плана");
    } catch (error) {
      expect(error).toBeInstanceOf(EditPlanApplicationError);
      expect((error as EditPlanApplicationError).reason).toBe(reason);
    }
  });

  it("splitParagraphs отбрасывает пустые блоки", () => {
    expect(splitParagraphs("\n\nПервый.\n\n\n\nВторой.\n\n")).toEqual(["Первый.", "Второй."]);
  });
});
