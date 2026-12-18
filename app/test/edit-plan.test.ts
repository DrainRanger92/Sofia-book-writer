import { describe, expect, it, vi } from "vitest";
import {
  EditPlanApplicationError,
  MAX_EDIT_OPERATIONS,
  applyEditOperations,
  buildEditPlan,
  chapterHash,
  parseModelEditPlan,
  parseStoredEditPlan,
  splitParagraphs,
  validateEditParagraphScope,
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

  it("нормализует все четыре однозначные обёртки операций", () => {
    const wrapped = {
      summary: "Правка главы",
      operations: [
        { shorten_paragraph: { paragraphIndex: 1, text: "Второй коротко." } },
        { move_block: { from: 0, to: 2 } },
        { delete_last: {} },
        { replace_text: { find: "река", replace: "море" } },
      ],
    };
    const expected = {
      summary: "Правка главы",
      operations: [
        { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." },
        { type: "move_block", from: 0, to: 2 },
        { type: "delete_last" },
        { type: "replace_text", find: "река", replace: "море" },
      ],
    };

    expect(parseModelEditPlan(JSON.stringify(wrapped))).toEqual({
      kind: "ok",
      plan: expected,
    });
    expect(parseModelEditPlan("```json\n" + JSON.stringify(wrapped) + "\n```")).toEqual({
      kind: "ok",
      plan: expected,
    });
  });

  it("принимает смешанный список обычных операций и обёрток", () => {
    const parsed = parseModelEditPlan(
      JSON.stringify({
        summary: "Смешанный план",
        operations: [
          { type: "delete_last" },
          { shorten_paragraph: { paragraphIndex: 0, text: "Первый." } },
          { type: "move_block", from: 1, to: 0 },
          { replace_text: { find: "а", replace: "б" } },
        ],
      }),
    );

    expect(parsed).toEqual({
      kind: "ok",
      plan: {
        summary: "Смешанный план",
        operations: [
          { type: "delete_last" },
          { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый." },
          { type: "move_block", from: 1, to: 0 },
          { type: "replace_text", find: "а", replace: "б" },
        ],
      },
    });
  });

  it("не нормализует summary и поля верхнего уровня", () => {
    expect(
      parseModelEditPlan(
        JSON.stringify({ summary: "Итог", delete_last: {} }),
      ).kind,
    ).toBe("invalid-schema");
    expect(
      parseModelEditPlan(
        JSON.stringify({
          summary: { delete_last: {} },
          operations: [{ delete_last: {} }],
        }),
      ).kind,
    ).toBe("invalid-schema");
    expect(
      parseModelEditPlan(
        JSON.stringify({
          summary: "Итог",
          operations: [{ delete_last: {} }],
          shorten_paragraph: { paragraphIndex: 0, text: "Не операция." },
        }),
      ),
    ).toEqual({
      kind: "ok",
      plan: { summary: "Итог", operations: [{ type: "delete_last" }] },
    });
  });

  it.each([
    ["неизвестный тип", { rewrite_all: {} }],
    [
      "несколько ключей",
      { shorten_paragraph: { paragraphIndex: 0, text: "x" }, delete_last: {} },
    ],
    ["лишний ключ рядом с обёрткой", { delete_last: {}, note: "x" }],
    ["значение null", { delete_last: null }],
    ["значение массив", { shorten_paragraph: [] }],
    ["значение строка", { move_block: "0-1" }],
    ["значение число", { replace_text: 5 }],
    [
      "type внутри значения",
      { shorten_paragraph: { type: "delete_last", paragraphIndex: 0, text: "x" } },
    ],
    [
      "имя операции внутри значения",
      { shorten_paragraph: { paragraphIndex: 0, text: "x", move_block: {} } },
    ],
    ["вложенная обёртка", { delete_last: { delete_last: {} } }],
    ["нет обязательного поля", { shorten_paragraph: { paragraphIndex: 0 } }],
    [
      "неверный тип значения поля",
      { shorten_paragraph: { paragraphIndex: "0", text: "x" } },
    ],
    ["нет поля replace", { replace_text: { find: "a" } }],
    ["неверный тип to", { move_block: { from: 0, to: "1" } }],
  ])("отклоняет неоднозначную или невалидную обёртку: %s", (_name, operation) => {
    const parsed = parseModelEditPlan(
      JSON.stringify({ summary: "Итог", operations: [operation] }),
    );

    expect(parsed.kind).toBe("invalid-schema");
  });

  it("отклоняет больше MAX_EDIT_OPERATIONS операций, в том числе в обёртках", () => {
    const plain = Array.from({ length: MAX_EDIT_OPERATIONS + 1 }, () => ({
      type: "delete_last",
    }));
    const wrapped = Array.from({ length: MAX_EDIT_OPERATIONS + 1 }, () => ({
      delete_last: {},
    }));

    expect(
      parseModelEditPlan(JSON.stringify({ summary: "Итог", operations: plain })).kind,
    ).toBe("invalid-schema");
    expect(
      parseModelEditPlan(JSON.stringify({ summary: "Итог", operations: wrapped })).kind,
    ).toBe("invalid-schema");
  });

  it("не мутирует входной payload при нормализации обёрток", () => {
    const fields = Object.freeze({ paragraphIndex: 0, text: "Текст." });
    const operation = Object.freeze({ shorten_paragraph: fields });
    const payload = Object.freeze({
      summary: "Итог",
      operations: Object.freeze([operation]),
    });
    const parseSpy = vi.spyOn(JSON, "parse").mockReturnValueOnce(payload);
    let parsed: ReturnType<typeof parseModelEditPlan>;
    try {
      parsed = parseModelEditPlan("{}");
    } finally {
      parseSpy.mockRestore();
    }

    expect(parsed).toEqual({
      kind: "ok",
      plan: {
        summary: "Итог",
        operations: [{ type: "shorten_paragraph", paragraphIndex: 0, text: "Текст." }],
      },
    });
    expect(operation).toEqual({ shorten_paragraph: { paragraphIndex: 0, text: "Текст." } });
    expect(payload.operations).toEqual([{ shorten_paragraph: { paragraphIndex: 0, text: "Текст." } }]);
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

describe("EditPlan: область правки абзаца", () => {
  function reasonOf(action: () => unknown): string {
    try {
      action();
    } catch (error) {
      expect(error).toBeInstanceOf(EditPlanApplicationError);
      return (error as EditPlanApplicationError).reason;
    }
    throw new Error("ожидалась ошибка применения плана");
  }

  it("сокращает только выбранный абзац и даёт детерминированный previewText/baseHash", () => {
    const operations = [
      { type: "shorten_paragraph" as const, paragraphIndex: 1, text: "Второй коротко." },
    ];

    const plan = buildEditPlan({
      summary: "Сократить второй абзац",
      operations,
      chapterText: CHAPTER,
      paragraphIndex: 1,
    });

    expect(plan.previewText).toBe(
      ["Первый абзац.", "Второй коротко.", "Третий абзац."].join("\n\n"),
    );
    expect(plan.baseHash).toBe(chapterHash(CHAPTER));
    expect(plan.operations).toEqual(operations);
  });

  it("принимает replace_text внутри выбранного абзаца и сохраняет структуру", () => {
    const plan = buildEditPlan({
      summary: "Заменить слово во втором абзаце",
      operations: [
        { type: "replace_text", find: "Второй", replace: "Другой" },
      ],
      chapterText: CHAPTER,
      paragraphIndex: 1,
    });

    expect(plan.previewText).toBe(
      ["Первый абзац.", "Другой абзац.", "Третий абзац."].join("\n\n"),
    );
    expect(plan.baseHash).toBe(chapterHash(CHAPTER));
  });

  it("принимает несколько допустимых операций внутри выбранного абзаца по порядку", () => {
    const plan = buildEditPlan({
      summary: "Сократить и поправить второй абзац",
      operations: [
        { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй абзац про реку." },
        { type: "replace_text", find: "реку", replace: "озеро" },
      ],
      chapterText: CHAPTER,
      paragraphIndex: 1,
    });

    expect(plan.previewText).toBe(
      ["Первый абзац.", "Второй абзац про озеро.", "Третий абзац."].join("\n\n"),
    );
  });

  it.each([0, 2])("принимает граничный абзац [%i]", (paragraphIndex) => {
    const plan = buildEditPlan({
      summary: "Правка граничного абзаца",
      operations: [
        {
          type: "shorten_paragraph",
          paragraphIndex,
          text: `Абзац ${paragraphIndex} коротко.`,
        },
      ],
      chapterText: CHAPTER,
      paragraphIndex,
    });

    expect(splitParagraphs(plan.previewText)).toHaveLength(3);
    expect(splitParagraphs(plan.previewText)[paragraphIndex]).toBe(
      `Абзац ${paragraphIndex} коротко.`,
    );
  });

  it.each([
    [
      "несуществующий индекс абзаца",
      3,
      [{ type: "shorten_paragraph", paragraphIndex: 3, text: "Текст." }],
    ],
    ["отрицательный индекс", -1, [{ type: "delete_last" }]],
    [
      "дробный индекс",
      1.5,
      [{ type: "shorten_paragraph", paragraphIndex: 1, text: "Текст." }],
    ],
  ] as const)("индекс области вне 0…N-1 (%s) — scope-violation", (_name, paragraphIndex, operations) => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [...operations],
          chapterText: CHAPTER,
          paragraphIndex,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("пустая глава при заданной области — scope-violation", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [{ type: "shorten_paragraph", paragraphIndex: 0, text: "Текст." }],
          chapterText: "  \n\n ",
          paragraphIndex: 0,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("move_block запрещён даже внутри выбранного абзаца", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Переставить абзац",
          operations: [{ type: "move_block", from: 1, to: 0 }],
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("delete_last запрещён, даже если выбран последний абзац", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Удалить последний абзац",
          operations: [{ type: "delete_last" }],
          chapterText: CHAPTER,
          paragraphIndex: 2,
        }),
      ),
    ).toBe("scope-violation");
  });

  it.each([
    [
      "другой абзац",
      [{ type: "shorten_paragraph" as const, paragraphIndex: 0, text: "Первый коротко." }],
    ],
    [
      "многоабзацная замена",
      [
        {
          type: "shorten_paragraph" as const,
          paragraphIndex: 1,
          text: "Второй.\n\nЕщё один.",
        },
      ],
    ],
    [
      "пустая замена абзаца",
      [{ type: "shorten_paragraph" as const, paragraphIndex: 1, text: "   " }],
    ],
  ])("shorten_paragraph выбранного абзаца запрещён: %s", (_name, operations) => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations,
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("replace_text с первым вхождением вне выбранного абзаца — scope-violation", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Заменить в первом абзаце",
          operations: [{ type: "replace_text", find: "Первый", replace: "Другой" }],
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("replace_text через границу абзацев — scope-violation", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Заменить через границу",
          operations: [
            { type: "replace_text", find: "абзац.\n\nВторой", replace: "абзац. Второй" },
          ],
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("replace_text использует первое вхождение по всей главе, а не только по абзацу", () => {
    const repeated = [
      "Повтор первый.",
      "Повтор второй.",
      "Третий абзац.",
    ].join("\n\n");

    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Заменить повтор",
          operations: [{ type: "replace_text", find: "Повтор", replace: "Новый" }],
          chapterText: repeated,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it.each([
    [
      "разбивает абзац на два",
      { type: "replace_text" as const, find: "Второй абзац.", replace: "Второй.\n\nЕщё один." },
    ],
    [
      "удаляет выбранный абзац пустой заменой",
      { type: "replace_text" as const, find: "Второй абзац.", replace: "" },
    ],
  ])("replace_text, меняющий число абзацев (%s), — scope-violation", (_name, operation) => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [operation],
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("scope-violation");
  });

  it("отсутствие вхождения replace_text в области сохраняет прежнюю причину not-found", () => {
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Заменить несуществующее",
          operations: [{ type: "replace_text", find: "нет такого", replace: "x" }],
          chapterText: CHAPTER,
          paragraphIndex: 1,
        }),
      ),
    ).toBe("not-found");
  });

  it("validateEditParagraphScope — чистая проверка без изменения текста и операций", () => {
    const operations = Object.freeze([
      Object.freeze({
        type: "replace_text" as const,
        find: "Второй",
        replace: "Другой",
      }),
    ]);

    expect(() =>
      validateEditParagraphScope(CHAPTER, operations, 1),
    ).not.toThrow();
    expect(operations).toEqual([
      { type: "replace_text", find: "Второй", replace: "Другой" },
    ]);
    expect(() => validateEditParagraphScope(CHAPTER, operations, 5)).toThrow(
      EditPlanApplicationError,
    );
  });

  it("без paragraphIndex свободный режим сохраняет прежние операции и причины отказов", () => {
    const allowed = buildEditPlan({
      summary: "Свободная правка",
      operations: [
        { type: "move_block", from: 0, to: 2 },
        { type: "delete_last" },
      ],
      chapterText: CHAPTER,
    });
    expect(allowed.previewText).toBe(
      ["Второй абзац.", "Третий абзац."].join("\n\n"),
    );

    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [{ type: "shorten_paragraph", paragraphIndex: 9, text: "x" }],
          chapterText: CHAPTER,
        }),
      ),
    ).toBe("paragraph-out-of-range");
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [{ type: "shorten_paragraph", paragraphIndex: 1, text: "  " }],
          chapterText: CHAPTER,
        }),
      ),
    ).toBe("empty-paragraph");
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [{ type: "replace_text", find: "нет", replace: "x" }],
          chapterText: CHAPTER,
        }),
      ),
    ).toBe("not-found");
    expect(
      reasonOf(() =>
        buildEditPlan({
          summary: "Правка",
          operations: [{ type: "delete_last" }],
          chapterText: "Единственный абзац.",
        }),
      ),
    ).toBe("empty-result");
  });
});
