import { describe, expect, it } from "vitest";
import {
  GEMINI_LLM_ENDPOINT_BASE,
} from "../src/adapters/gemini/llm.js";
import type { FetchLike } from "../src/adapters/http.js";
import { createLlmAdapter } from "../src/adapters/llm.js";
import {
  OPENCODE_GO_DEFAULT_MODEL,
  OPENCODE_GO_LLM_ENDPOINT,
  createOpenCodeLlmAdapter,
} from "../src/adapters/opencode/llm.js";
import {
  PLAN_EDIT_SYSTEM_PROMPT,
  numberedChapterText,
  planEditUserPrompt,
} from "../src/adapters/llm-prompts.js";
import { loadConfig } from "../src/config.js";
import { chapterHash } from "../src/domain/edit-plan.js";
import { PlanningError } from "../src/domain/errors.js";
import { createCapturingLogger, type CapturingLogger } from "./helpers/messaging.js";

/**
 * opencode-go — основной LLM-провайдер: адаптер проверяется фейковым `fetch`
 * без сети, токенов и `.env`. Тесты покрывают обе операции `LlmPort`, контракт
 * OpenAI-совместимого запроса, все пути отказа, выбор провайдера из env и
 * приватность логов.
 */

const OPENCODE_KEY = "test-opencode-key";
const OPENCODE_SESSION = "test-opencode-session";
const GEMINI_KEY = "test-gemini-key";
const INSTRUCTION = "Сократи второй абзац и переставь первый в конец";
const RAW_TRANSCRIPT = "ну вот значит мы пошли в лес и там было тихо";
const FORMATTED = "Мы пошли в лес и долго шли.\n\nТам было тихо.";
const CHAPTER_TEXT = [
  "Первый абзац про лес и тишину.",
  "Второй абзац про реку и рыбалку.",
  "Третий абзац про горы и ветер.",
  "Четвёртый абзац про город и дорогу.",
].join("\n\n");

interface RecordedRequest {
  url: string;
  init: RequestInit;
}

type Responder = (request: RecordedRequest) => Promise<Response> | Response;

interface FakeFetch {
  fetch: FetchLike;
  requests: RecordedRequest[];
}

function createFakeFetch(responders: readonly Responder[]): FakeFetch {
  const requests: RecordedRequest[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const request = { url, init };
    requests.push(request);
    const responder = responders[requests.length - 1];
    if (responder === undefined) {
      throw new Error(`неожиданный HTTP-запрос №${requests.length}`);
    }
    return responder(request);
  };
  return { fetch: fetchImpl, requests };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Ответ chat/completions с текстом в `choices[0].message.content`. */
function openCodeText(content: unknown): Response {
  return jsonResponse(200, {
    choices: [{ message: { role: "assistant", content } }],
  });
}

function openCodePlan(plan: unknown, fenced = false): Response {
  const json = typeof plan === "string" ? plan : JSON.stringify(plan);
  return openCodeText(fenced ? `\`\`\`json\n${json}\n\`\`\`` : json);
}

/** Gemini-ответ для проверки, что явный gemini идёт прежним путём. */
function geminiText(text: string): Response {
  return jsonResponse(200, {
    candidates: [{ content: { parts: [{ text }] } }],
  });
}

interface OpenCodeBody {
  model: string;
  messages: { role: string; content: string }[];
  response_format?: { type: string };
  temperature?: number;
}

function requestBody(init: RequestInit): OpenCodeBody {
  return JSON.parse(String(init.body)) as OpenCodeBody;
}

function authHeaders(init: RequestInit): Headers {
  return new Headers(init.headers);
}

function logWithStatus(logger: CapturingLogger, status: string) {
  return logger.entries.find((entry) => entry.fields.status === status);
}

/** Детерминированные часы: значения по очереди, последнее повторяется. */
function sequenceNow(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)] ?? 0;
    index += 1;
    return value;
  };
}

interface AdapterOptions {
  responders: readonly Responder[];
  apiKey?: string | undefined;
  model?: string;
  session?: string | undefined;
  timeoutMs?: number;
  p95BudgetMs?: number;
  random?: () => number;
  now?: () => number;
  logger?: CapturingLogger;
}

interface BuiltAdapter {
  llm: ReturnType<typeof createOpenCodeLlmAdapter>;
  fake: FakeFetch;
  logger: CapturingLogger;
  sleeps: number[];
}

/** opencode-go адаптер с конфигом из значений, но без env и сети. */
function buildAdapter(options: AdapterOptions): BuiltAdapter {
  const fake = createFakeFetch(options.responders);
  const logger = options.logger ?? createCapturingLogger();
  const sleeps: number[] = [];
  const llm = createOpenCodeLlmAdapter({
    config: {
      opencodeGoApiKey:
        "apiKey" in options ? options.apiKey : OPENCODE_KEY,
      opencodeGoModel: options.model ?? OPENCODE_GO_DEFAULT_MODEL,
      opencodeGoSession: options.session,
      llmTimeoutMs: options.timeoutMs ?? 12_000,
    },
    fetch: fake.fetch,
    logger,
    p95BudgetMs: options.p95BudgetMs ?? 60_000,
    random: options.random ?? (() => 0.5),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: options.now ?? (() => 0),
  });
  return { llm, fake, logger, sleeps };
}

/** Валидный план из всех четырёх операций: применяется к `CHAPTER_TEXT`. */
const VALID_PLAN = {
  summary: "Сократить второй абзац, поправить горы и убрать последний абзац",
  operations: [
    { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй абзац коротко." },
    { type: "replace_text", find: "про горы", replace: "про холмы" },
    { type: "move_block", from: 0, to: 2 },
    { type: "delete_last" },
  ],
};

const EXPECTED_PREVIEW = [
  "Второй абзац коротко.",
  "Третий абзац про холмы и ветер.",
  "Первый абзац про лес и тишину.",
].join("\n\n");

describe("opencode-go: форматирование расшифровки", () => {
  it("возвращает непустой текст из choices[0].message.content и шлёт OpenAI-совместимый запрос", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [() => openCodeText(FORMATTED)],
    });

    const result = await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(result).toBe(FORMATTED);
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.url).toBe(OPENCODE_GO_LLM_ENDPOINT);
    expect(request.url).not.toContain(OPENCODE_KEY);
    expect(request.url).not.toContain(OPENCODE_SESSION);

    const headers = authHeaders(request.init);
    expect(request.init.method).toBe("POST");
    expect(headers.get("authorization")).toBe(`Bearer ${OPENCODE_KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    // Пустая сессия — заголовка нет.
    expect(headers.get("x-opencode-session")).toBeNull();

    const body = requestBody(request.init);
    expect(body.model).toBe(OPENCODE_GO_DEFAULT_MODEL);
    expect(body.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(body.messages[0]!.content).toContain("Сохрани авторский смысл");
    expect(body.messages[0]!.content).toContain("не добавляй новых фактов");
    expect(body.messages[1]!.content).toContain(RAW_TRANSCRIPT);
    expect(body.response_format).toBeUndefined();
    // Ключ и сессия не попадают в тело запроса.
    expect(String(request.init.body)).not.toContain(OPENCODE_KEY);
    expect(String(request.init.body)).not.toContain(OPENCODE_SESSION);

    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "opencode-go",
      model: OPENCODE_GO_DEFAULT_MODEL,
      operation: "format",
      status: "ok",
      inputChars: RAW_TRANSCRIPT.length,
    });
  });

  it("принимает массив текстовых частей content и склеивает их", async () => {
    const { llm } = buildAdapter({
      responders: [
        () =>
          openCodeText([
            { type: "text", text: "Первый абзац." },
            { type: "text", text: "Второй абзац." },
          ]),
      ],
    });

    await expect(llm.formatTranscript(RAW_TRANSCRIPT)).resolves.toBe(
      "Первый абзац.\nВторой абзац.",
    );
  });

  it.each([
    ["пустая строка", ""],
    ["пробелы", "   \n  "],
    ["пустой массив частей", []],
    ["массив без текстовых частей", [{ type: "image", url: "x" }]],
    ["content = null", null],
  ])("пустой ответ модели (%s) — PlanningError empty-response", async (_name, content) => {
    const { llm, fake } = buildAdapter({
      responders: [() => openCodeText(content)],
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("empty-response");
    expect(fake.requests).toHaveLength(1);
  });

  it("ставит x-opencode-session только при непустой сессии", async () => {
    const withSession = buildAdapter({
      responders: [() => openCodeText(FORMATTED)],
      session: OPENCODE_SESSION,
    });
    await withSession.llm.formatTranscript(RAW_TRANSCRIPT);
    const headers = authHeaders(withSession.fake.requests[0]!.init);
    expect(headers.get("x-opencode-session")).toBe(OPENCODE_SESSION);
    expect(withSession.fake.requests[0]!.url).not.toContain(OPENCODE_SESSION);
    expect(String(withSession.fake.requests[0]!.init.body)).not.toContain(
      OPENCODE_SESSION,
    );

    for (const session of [undefined, "", "   "]) {
      const withoutSession = buildAdapter({
        responders: [() => openCodeText(FORMATTED)],
        session,
      });
      await withoutSession.llm.formatTranscript(RAW_TRANSCRIPT);
      expect(
        authHeaders(withoutSession.fake.requests[0]!.init).get("x-opencode-session"),
      ).toBeNull();
    }
  });
});

describe("opencode-go: план правки", () => {
  it("возвращает EditPlan с summary, previewText, baseHash и операциями, просит JSON", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [() => openCodePlan(VALID_PLAN)],
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });

    expect(plan.summary).toBe(VALID_PLAN.summary);
    expect(plan.operations).toEqual(VALID_PLAN.operations);
    expect(plan.previewText).toBe(EXPECTED_PREVIEW);
    // baseHash и previewText считает приложение, а не модель.
    expect(plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
    expect(plan.baseHash).toMatch(/^[0-9a-f]{64}$/);

    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.url).toBe(OPENCODE_GO_LLM_ENDPOINT);
    expect(authHeaders(request.init).get("authorization")).toBe(
      `Bearer ${OPENCODE_KEY}`,
    );
    expect(String(request.init.body)).not.toContain(OPENCODE_KEY);

    const body = requestBody(request.init);
    expect(body.model).toBe(OPENCODE_GO_DEFAULT_MODEL);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(body.messages[0]!.content).toContain("Не добавляй новых фактов");
    expect(body.messages[0]!.content).toContain("Верни только JSON");
    // Промпт требует обязательное поле type и плоскую форму операций:
    // модель в JSON-режиме не должна отдавать обёртку {"<тип>": {…}}.
    const systemPrompt = body.messages[0]!.content;
    expect(systemPrompt).toContain('обязательным полем "type"');
    expect(systemPrompt).toContain('Не оборачивай операцию в {"<тип>": { … }}');
    expect(systemPrompt).toContain(
      '{"type":"shorten_paragraph","paragraphIndex":…,"text":…}',
    );
    expect(systemPrompt).toContain('{"type":"move_block","from":…,"to":…}');
    expect(systemPrompt).toContain('{"type":"delete_last"}');
    expect(systemPrompt).toContain(
      '{"type":"replace_text","find":…,"replace":…}',
    );
    expect(systemPrompt).toContain(
      '{ "summary": string, "operations": [ { "type": "…", … } ] }',
    );
    const userPrompt = body.messages[1]!.content;
    expect(userPrompt).toContain(INSTRUCTION);
    expect(userPrompt).toContain("[1] Второй абзац про реку и рыбалку.");

    const planLog = logger.entries.find(
      (entry) => entry.fields.status === "ok" && entry.fields.operations === 4,
    );
    expect(planLog?.fields).toMatchObject({
      provider: "opencode-go",
      model: OPENCODE_GO_DEFAULT_MODEL,
      operation: "plan",
      status: "ok",
      operations: 4,
    });
  });

  it("принимает JSON в markdown-ограждении (stripMarkdownFence)", async () => {
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(VALID_PLAN, true)],
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });

    expect(plan.previewText).toBe(EXPECTED_PREVIEW);
    expect(plan.operations).toHaveLength(4);
  });

  it("принимает однозначную обёртку операций и возвращает валидный EditPlan", async () => {
    const wrappedPlan = {
      summary: VALID_PLAN.summary,
      operations: [
        { shorten_paragraph: { paragraphIndex: 1, text: "Второй абзац коротко." } },
        { replace_text: { find: "про горы", replace: "про холмы" } },
        { move_block: { from: 0, to: 2 } },
        { delete_last: {} },
      ],
    };
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(wrappedPlan)],
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });

    expect(plan.summary).toBe(VALID_PLAN.summary);
    expect(plan.operations).toEqual(VALID_PLAN.operations);
    expect(plan.previewText).toBe(EXPECTED_PREVIEW);
    expect(plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
  });

  it("невалидная обёртка — PlanningError invalid-schema без текста промпта, ответа и ключа в логе", async () => {
    const responseMarker = "МАРКЕР_НЕВАЛИДНОГО_ОТВЕТА_МОДЕЛИ";
    const invalidPlan = {
      summary: responseMarker,
      operations: [{ shorten_paragraph: { paragraphIndex: 0, text: "" } }],
    };
    const logger = createCapturingLogger();
    const { llm, fake } = buildAdapter({
      responders: [() => openCodePlan(invalidPlan)],
      logger,
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("invalid-schema");
    expect(fake.requests).toHaveLength(1);
    expect(logWithStatus(logger, "invalid-plan")?.fields).toMatchObject({
      provider: "opencode-go",
      operation: "plan",
      reason: "invalid-schema",
    });
    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(OPENCODE_KEY);
    expect(serialized).not.toContain(responseMarker);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT);
  });

  it("невалидный JSON — PlanningError invalid-json, план не создаётся", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => openCodePlan("{ это не json")],
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("invalid-json");
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    ["нет полей", {}],
    ["пустой список операций", { summary: "Итог", operations: [] }],
    ["неизвестная операция", { summary: "Итог", operations: [{ type: "rewrite_all" }] }],
    ["пустой summary", { summary: "   ", operations: [{ type: "delete_last" }] }],
    [
      "неполная операция",
      { summary: "Итог", operations: [{ type: "shorten_paragraph", paragraphIndex: 0 }] },
    ],
  ])("неверная схема (%s) — PlanningError invalid-schema", async (_case, payload) => {
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(payload)],
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("invalid-schema");
  });

  it("неприменимый к главе план отклоняется: глава не меняется", async () => {
    const inapplicable = {
      summary: "Сократить несуществующий абзац",
      operations: [
        { type: "shorten_paragraph", paragraphIndex: 9, text: "Текст." },
      ],
    };
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(inapplicable)],
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("inapplicable-plan");
  });

  it("не доверяет baseHash и previewText от модели: считает их сам", async () => {
    const forgedPlan = {
      summary: "Удалить последний абзац",
      operations: [{ type: "delete_last" }],
      previewText: "Подменённый предпросмотр",
      baseHash: "model-hash",
    };
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(forgedPlan)],
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });

    expect(plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
    expect(plan.previewText).not.toBe("Подменённый предпросмотр");
    expect(plan.previewText).toBe(
      [
        "Первый абзац про лес и тишину.",
        "Второй абзац про реку и рыбалку.",
        "Третий абзац про горы и ветер.",
      ].join("\n\n"),
    );
  });
});

describe("opencode-go: область правки абзаца", () => {
  const SCOPED_PLAN = {
    summary: "Поправить второй абзац",
    operations: [
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй абзац про реку." },
      { type: "replace_text", find: "реку", replace: "озеро" },
    ],
  };
  const SCOPED_PREVIEW = [
    "Первый абзац про лес и тишину.",
    "Второй абзац про озеро.",
    "Третий абзац про горы и ветер.",
    "Четвёртый абзац про город и дорогу.",
  ].join("\n\n");

  it("передаёт paragraphIndex в промпт ограничения и принимает валидный план в области", async () => {
    const logger = createCapturingLogger();
    const { llm, fake } = buildAdapter({
      responders: [() => openCodePlan(SCOPED_PLAN)],
      logger,
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
      paragraphIndex: 1,
    });

    expect(plan.summary).toBe(SCOPED_PLAN.summary);
    expect(plan.operations).toEqual(SCOPED_PLAN.operations);
    expect(plan.previewText).toBe(SCOPED_PREVIEW);
    expect(plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
    expect(fake.requests).toHaveLength(1);

    const body = requestBody(fake.requests[0]!.init);
    expect(body.messages[0]!.content).toBe(PLAN_EDIT_SYSTEM_PROMPT);
    const userPrompt = body.messages[1]!.content;
    expect(userPrompt).toContain("Ограничение области правки");
    expect(userPrompt).toContain("правка только абзаца [1]");
    expect(userPrompt).toContain("shorten_paragraph с paragraphIndex = 1");
    expect(userPrompt).toContain("один непустой абзац");
    expect(userPrompt).toContain("replace_text");
    expect(userPrompt).toContain("Запрещены move_block, delete_last");
    expect(userPrompt).toContain(numberedChapterText(CHAPTER_TEXT));
    expect(userPrompt).not.toContain("[4]");

    expect(
      logger.entries.find(
        (entry) =>
          entry.fields.operation === "plan" &&
          entry.fields.status === "ok" &&
          entry.fields.paragraphIndex === 1,
      )?.fields,
    ).toMatchObject({
      provider: "opencode-go",
      paragraphIndex: 1,
      status: "ok",
    });
    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(OPENCODE_KEY);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT);
    expect(serialized).not.toContain(SCOPED_PLAN.summary);
  });

  it("без paragraphIndex промпт свободной правки не содержит блока ограничения", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => openCodePlan(SCOPED_PLAN)],
    });

    await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });

    const userPrompt = requestBody(fake.requests[0]!.init).messages[1]!.content;
    expect(userPrompt).not.toContain("Ограничение области правки");
    expect(userPrompt).toBe(
      planEditUserPrompt({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT }),
    );
  });

  it("план вне области даёт PlanningError scope-violation без утечек в лог", async () => {
    const responseMarker = "МАРКЕР_ОТВЕТА_МОДЕЛИ_ВНЕ_ОБЛАСТИ";
    const outOfScope = {
      summary: responseMarker,
      operations: [{ type: "move_block", from: 0, to: 2 }],
    };
    const logger = createCapturingLogger();
    const { llm, fake } = buildAdapter({
      responders: [() => openCodePlan(outOfScope)],
      logger,
    });

    const error = await llm
      .planEdit({
        instruction: INSTRUCTION,
        chapterText: CHAPTER_TEXT,
        paragraphIndex: 1,
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("scope-violation");
    expect(fake.requests).toHaveLength(1);
    const failure = logger.entries.find(
      (entry) => entry.fields.status === "scope-violation",
    );
    expect(failure?.fields).toMatchObject({
      provider: "opencode-go",
      operation: "plan",
      status: "scope-violation",
      reason: "scope-violation",
      paragraphIndex: 1,
    });

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(OPENCODE_KEY);
    expect(serialized).not.toContain(OPENCODE_SESSION);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT);
    expect(serialized).not.toContain(responseMarker);
    expect(serialized).not.toContain("move_block");
    expect(serialized).not.toContain("Ограничение области правки");
  });

  it("неприменимый план в области без нарушения области остаётся inapplicable-plan", async () => {
    const notFoundPlan = {
      summary: "Заменить несуществующее",
      operations: [{ type: "replace_text", find: "нет такого", replace: "x" }],
    };
    const { llm } = buildAdapter({
      responders: [() => openCodePlan(notFoundPlan)],
    });

    const error = await llm
      .planEdit({
        instruction: INSTRUCTION,
        chapterText: CHAPTER_TEXT,
        paragraphIndex: 1,
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("inapplicable-plan");
  });
});

describe("opencode-go: пути отказа, повтор и таймаут", () => {
  it("без OPENCODE_GO_API_KEY не отправляет запрос и даёт PlanningError no-api-key", async () => {
    for (const operation of ["format", "plan"] as const) {
      const { llm, fake, logger } = buildAdapter({
        responders: [],
        apiKey: undefined,
      });

      const error = await (
        operation === "format"
          ? llm.formatTranscript(RAW_TRANSCRIPT)
          : llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT })
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PlanningError);
      expect((error as PlanningError).reason).toBe("no-api-key");
      expect(fake.requests).toHaveLength(0);
      expect(logWithStatus(logger, "skipped")?.fields).toMatchObject({
        provider: "opencode-go",
        reason: "no-api-key",
        operation,
      });
    }
  });

  it.each([400, 401, 403, 404])("на 4xx (%i) не повторяет и даёт PlanningError", async (status) => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [() => jsonResponse(status, { error: "denied" })],
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("provider-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    expect(logWithStatus(logger, "fatal")?.fields).toMatchObject({
      provider: "opencode-go",
      httpStatus: status,
      reason: `http-${status}`,
    });
  });

  it.each([429, 500, 503])("на %i делает один повтор с jitter", async (status) => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [
        () => jsonResponse(status, { error: "temporary" }),
        () => openCodeText(FORMATTED),
      ],
      random: () => 0.5,
    });

    const result = await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(result).toBe(FORMATTED);
    expect(fake.requests).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(sleeps[0]).toBeLessThan(500);
    expect(logWithStatus(logger, "retry")?.fields).toMatchObject({
      provider: "opencode-go",
      model: OPENCODE_GO_DEFAULT_MODEL,
      httpStatus: status,
    });
  });

  it("после повтора 429/5xx отдаёт PlanningError provider-unavailable и не создаёт план", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [
        () => jsonResponse(503, {}),
        () => jsonResponse(429, { error: { message: "RESOURCE_EXHAUSTED" } }),
      ],
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    // Для opencode-go поведение квоты Gemini T-034/T-035 не используется.
    expect((error as PlanningError).reason).toBe("provider-unavailable");
    expect(fake.requests).toHaveLength(2);
    expect(logWithStatus(logger, "retryable")?.fields).toMatchObject({
      provider: "opencode-go",
      httpStatus: 429,
    });
  });

  it("не повторяет, если бюджет p95 не оставляет места второй попытке", async () => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [
        () => jsonResponse(503, {}),
        () => openCodeText(FORMATTED),
      ],
      timeoutMs: 12_000,
      p95BudgetMs: 60_000,
      // 50 с уже потрачено: 50 + 12 (+ jitter) > 60 → повтор запрещён.
      now: sequenceNow([0, 50_000]),
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("provider-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    expect(logWithStatus(logger, "retry-skipped")?.fields).toMatchObject({
      provider: "opencode-go",
      httpStatus: 503,
      budgetMs: 60_000,
    });
  });

  it("таймаут не повторяется и даёт PlanningError timeout", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [
        () => new Promise<Response>(() => undefined),
        () => openCodeText(FORMATTED),
      ],
      timeoutMs: 10,
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("timeout");
    expect(fake.requests).toHaveLength(1);
    expect(logWithStatus(logger, "timeout")?.fields).toMatchObject({
      provider: "opencode-go",
      operation: "plan",
    });
  });

  it("невалидный JSON в ответе 200 — PlanningError invalid-json без повтора", async () => {
    const { llm, fake, sleeps } = buildAdapter({
      responders: [
        () =>
          new Response("{ не json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ],
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("invalid-json");
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it("ответ без choices/текста — PlanningError empty-response без повтора", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => jsonResponse(200, { choices: [] })],
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("empty-response");
    expect(fake.requests).toHaveLength(1);
  });
});

describe("opencode-go: приватность логов", () => {
  it("пишет провайдера, модель, операцию и статус, но не ключ, сессию и тексты", async () => {
    const logger = createCapturingLogger();
    const { llm } = buildAdapter({
      responders: [
        () => openCodeText(FORMATTED),
        () => openCodePlan(VALID_PLAN),
        () => jsonResponse(503, {}),
        () => openCodeText(FORMATTED),
      ],
      session: OPENCODE_SESSION,
      logger,
    });

    await llm.formatTranscript(RAW_TRANSCRIPT);
    await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });
    await llm.formatTranscript(RAW_TRANSCRIPT);

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(OPENCODE_KEY);
    expect(serialized).not.toContain(OPENCODE_SESSION);
    expect(serialized).not.toContain(RAW_TRANSCRIPT);
    expect(serialized).not.toContain(FORMATTED);
    expect(serialized).not.toContain(CHAPTER_TEXT);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT.split("\n\n")[0]!);

    expect(logger.entries.length).toBeGreaterThan(0);
    for (const entry of logger.entries) {
      expect(entry.fields.provider).toBe("opencode-go");
      expect(entry.fields.model).toBe(OPENCODE_GO_DEFAULT_MODEL);
      expect(entry.fields.operation === "format" || entry.fields.operation === "plan").toBe(
        true,
      );
      expect(entry.fields.status).toBeTruthy();
      expect(entry.fields.inputChars).toBeTypeOf("number");
    }
  });
});

describe("opencode-go: конфигурация из env и выбор провайдера", () => {
  it("по умолчанию (LLM_PROVIDER пуст) loadConfig создаёт opencode-go и не зовёт Gemini", async () => {
    const config = loadConfig({
      OPENCODE_GO_API_KEY: OPENCODE_KEY,
      GEMINI_API_KEY: GEMINI_KEY,
    });
    expect(config.llmProvider).toBe("opencode-go");
    expect(config.opencodeGoModel).toBe(OPENCODE_GO_DEFAULT_MODEL);

    const fake = createFakeFetch([
      () => openCodeText(FORMATTED),
      () => openCodePlan(VALID_PLAN),
    ]);
    const logger = createCapturingLogger();
    const llm = createLlmAdapter({ config, fetch: fake.fetch, logger });

    await expect(llm.formatTranscript(RAW_TRANSCRIPT)).resolves.toBe(FORMATTED);
    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });
    expect(plan.previewText).toBe(EXPECTED_PREVIEW);

    expect(fake.requests).toHaveLength(2);
    for (const request of fake.requests) {
      expect(request.url).toBe(OPENCODE_GO_LLM_ENDPOINT);
      expect(request.url).not.toContain("googleapis.com");
      expect(authHeaders(request.init).get("authorization")).toBe(
        `Bearer ${OPENCODE_KEY}`,
      );
      expect(authHeaders(request.init).get("x-goog-api-key")).toBeNull();
      expect(requestBody(request.init).model).toBe(OPENCODE_GO_DEFAULT_MODEL);
    }
    expect(fake.requests.some((request) => request.url.includes("googleapis.com"))).toBe(
      false,
    );
    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "opencode-go",
      model: OPENCODE_GO_DEFAULT_MODEL,
    });
  });

  it("пустой LLM_PROVIDER и LLM_PROVIDER=opencode-go работают без GEMINI_API_KEY", async () => {
    for (const env of [
      { LLM_PROVIDER: "", OPENCODE_GO_API_KEY: OPENCODE_KEY },
      { LLM_PROVIDER: "opencode-go", OPENCODE_GO_API_KEY: OPENCODE_KEY },
    ]) {
      const config = loadConfig(env);
      expect(config.llmProvider).toBe("opencode-go");
      const fake = createFakeFetch([() => openCodeText(FORMATTED)]);
      const llm = createLlmAdapter({
        config,
        fetch: fake.fetch,
        logger: createCapturingLogger(),
      });

      await llm.formatTranscript(RAW_TRANSCRIPT);

      expect(fake.requests.map((request) => request.url)).toEqual([
        OPENCODE_GO_LLM_ENDPOINT,
      ]);
    }
  });

  it("переопределяет модель, сессию и таймаут через OPENCODE_GO_MODEL, OPENCODE_GO_SESSION и LLM_TIMEOUT_MS", async () => {
    const config = loadConfig({
      OPENCODE_GO_API_KEY: OPENCODE_KEY,
      OPENCODE_GO_MODEL: "custom-opencode-model",
      OPENCODE_GO_SESSION: OPENCODE_SESSION,
      LLM_TIMEOUT_MS: "9000",
    });
    expect(config.opencodeGoModel).toBe("custom-opencode-model");
    expect(config.opencodeGoSession).toBe(OPENCODE_SESSION);
    expect(config.llmTimeoutMs).toBe(9_000);

    const fake = createFakeFetch([() => openCodeText(FORMATTED)]);
    const llm = createLlmAdapter({
      config,
      fetch: fake.fetch,
      logger: createCapturingLogger(),
    });
    await llm.formatTranscript(RAW_TRANSCRIPT);

    const request = fake.requests[0]!;
    expect(requestBody(request.init).model).toBe("custom-opencode-model");
    expect(authHeaders(request.init).get("x-opencode-session")).toBe(
      OPENCODE_SESSION,
    );
  });

  it("без OPENCODE_GO_API_KEY по умолчанию сетевых вызовов нет и GEMINI_API_KEY не требуется", async () => {
    const config = loadConfig({ GEMINI_API_KEY: GEMINI_KEY });
    expect(config.opencodeGoApiKey).toBeUndefined();
    const fake = createFakeFetch([]);
    const llm = createLlmAdapter({
      config,
      fetch: fake.fetch,
      logger: createCapturingLogger(),
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("no-api-key");
    expect(fake.requests).toHaveLength(0);
  });

  it("явный LLM_PROVIDER=gemini сохраняет Gemini-адаптер, даже если задан OPENCODE_GO_API_KEY", async () => {
    const config = loadConfig({
      LLM_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      OPENCODE_GO_API_KEY: OPENCODE_KEY,
    });
    expect(config.llmProvider).toBe("gemini");

    const fake = createFakeFetch([() => geminiText(FORMATTED)]);
    const logger = createCapturingLogger();
    const llm = createLlmAdapter({ config, fetch: fake.fetch, logger });

    await expect(llm.formatTranscript(RAW_TRANSCRIPT)).resolves.toBe(FORMATTED);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(
      `${GEMINI_LLM_ENDPOINT_BASE}/gemini-4-hydrogen:generateContent`,
    );
    expect(authHeaders(fake.requests[0]!.init).get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(fake.requests.some((request) => request.url === OPENCODE_GO_LLM_ENDPOINT)).toBe(
      false,
    );
    expect(logWithStatus(logger, "ok")?.fields.provider).toBe("gemini");
  });
});
