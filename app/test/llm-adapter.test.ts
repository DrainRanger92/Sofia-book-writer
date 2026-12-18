import { describe, expect, it } from "vitest";
import { GEMINI_LLM_DEFAULT_MODEL, GEMINI_LLM_ENDPOINT_BASE } from "../src/adapters/gemini/llm.js";
import type { FetchLike } from "../src/adapters/http.js";
import { createLlmAdapter } from "../src/adapters/llm.js";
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
 * LLM-адаптер проверяется фейковым `fetch`: сеть, ключи и `.env` не нужны.
 * Каждый тест утверждает контракт запроса (URL, заголовок, body), поведение
 * деградации (повтор/таймаут/бюджет), валидацию плана `zod` и приватность логов.
 */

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

/** Фейковый `fetch`: отвечает по очереди и записывает запросы без сети. */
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

/** Ответ `generateContent` с одним текстовым кандидатом. */
function geminiText(text: string): Response {
  return jsonResponse(200, {
    candidates: [{ content: { parts: [{ text }] } }],
  });
}

/** Ответ с JSON-планом в тексте кандидата. */
function geminiPlan(plan: unknown, fenced = false): Response {
  const json = typeof plan === "string" ? plan : JSON.stringify(plan);
  return geminiText(fenced ? `\`\`\`json\n${json}\n\`\`\`` : json);
}

interface GeminiBody {
  systemInstruction: { parts: { text: string }[] };
  contents: { role: string; parts: { text: string }[] }[];
  generationConfig: {
    responseMimeType?: string;
    responseSchema?: {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    temperature?: number;
  };
}

function geminiBody(init: RequestInit): GeminiBody {
  return JSON.parse(String(init.body)) as GeminiBody;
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
  geminiApiKey?: string | undefined;
  model?: string;
  timeoutMs?: number;
  p95BudgetMs?: number;
  random?: () => number;
  now?: () => number;
  logger?: CapturingLogger;
}

interface BuiltAdapter {
  llm: ReturnType<typeof createLlmAdapter>;
  fake: FakeFetch;
  logger: CapturingLogger;
  sleeps: number[];
}

/** Адаптер с конфигом из значений, но без реального env и сети. */
function buildAdapter(options: AdapterOptions): BuiltAdapter {
  const fake = createFakeFetch(options.responders);
  const logger = options.logger ?? createCapturingLogger();
  const sleeps: number[] = [];
  const llm = createLlmAdapter({
    config: {
      // Старые сценарии проверяют явный LLM_PROVIDER=gemini; opencode-go по
      // умолчанию проверяется отдельным файлом test/opencode-llm.test.ts.
      llmProvider: "gemini",
      geminiApiKey: options.geminiApiKey,
      geminiLlmModel: options.model ?? GEMINI_LLM_DEFAULT_MODEL,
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

describe("LlmPort: форматирование расшифровки", () => {
  it("возвращает русский текст с пунктуацией и абзацами", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [() => geminiText(FORMATTED)],
      geminiApiKey: GEMINI_KEY,
    });

    const result = await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(result).toBe(FORMATTED);
    expect(result.split("\n\n")).toHaveLength(2);
    expect(result).toContain(".");
    expect(fake.requests).toHaveLength(1);

    const request = fake.requests[0]!;
    expect(request.url).toBe(
      `${GEMINI_LLM_ENDPOINT_BASE}/gemini-4-hydrogen:generateContent`,
    );
    expect(request.url).not.toContain(GEMINI_KEY);
    expect(request.url).not.toContain("key");

    // Ключ — только в заголовке, не в query и не в теле.
    expect(authHeaders(request.init).get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(String(request.init.body)).not.toContain(GEMINI_KEY);

    const body = geminiBody(request.init);
    expect(body.generationConfig.responseMimeType).toBe("text/plain");
    expect(body.contents[0]!.parts[0]!.text).toContain(RAW_TRANSCRIPT);
    expect(body.systemInstruction.parts[0]!.text).toContain("Сохрани авторский смысл");
    expect(body.systemInstruction.parts[0]!.text).toContain("не добавляй новых фактов");
    expect(body.systemInstruction.parts[0]!.text).toContain("слова-заполнители");

    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-4-hydrogen",
      operation: "format",
      inputChars: RAW_TRANSCRIPT.length,
    });
  });

  it("пустой ответ модели — PlanningError, текст главы не создаётся", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => geminiText("   ")],
      geminiApiKey: GEMINI_KEY,
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("empty-response");
    expect(fake.requests).toHaveLength(1);
  });
});

describe("LlmPort: план правки", () => {
  it("возвращает EditPlan с summary, previewText, baseHash и операциями", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => geminiPlan(VALID_PLAN)],
      geminiApiKey: GEMINI_KEY,
    });

    const plan = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    });

    expect(plan.summary).toBe(VALID_PLAN.summary);
    expect(plan.operations).toEqual(VALID_PLAN.operations);
    expect(plan.previewText).toBe(EXPECTED_PREVIEW);
    // baseHash считает приложение: SHA-256 исходной главы.
    expect(plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
    expect(plan.baseHash).toMatch(/^[0-9a-f]{64}$/);

    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.url).toBe(
      `${GEMINI_LLM_ENDPOINT_BASE}/gemini-4-hydrogen:generateContent`,
    );
    expect(request.url).not.toContain(GEMINI_KEY);
    expect(authHeaders(request.init).get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(String(request.init.body)).not.toContain(GEMINI_KEY);

    const body = geminiBody(request.init);
    // Structured output: JSON и схема ответа.
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    const schema = body.generationConfig.responseSchema;
    expect(schema?.required).toEqual(["summary", "operations"]);
    expect(Object.keys(schema?.properties ?? {})).toEqual(["summary", "operations"]);

    const userPrompt = body.contents[0]!.parts[0]!.text;
    expect(userPrompt).toContain(INSTRUCTION);
    // Абзацы пронумерованы, чтобы индексы в плане были проверяемыми.
    expect(userPrompt).toContain("[1] Второй абзац про реку и рыбалку.");
    const systemPrompt = body.systemInstruction.parts[0]!.text;
    expect(systemPrompt).toContain("Не добавляй новых фактов");
    // Промпт требует обязательное поле type и плоскую форму операций.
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
  });

  it("принимает JSON в markdown-ограждении", async () => {
    const { llm } = buildAdapter({
      responders: [() => geminiPlan(VALID_PLAN, true)],
      geminiApiKey: GEMINI_KEY,
    });

    const plan = await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });

    expect(plan.previewText).toBe(EXPECTED_PREVIEW);
    expect(plan.operations).toHaveLength(4);
  });

  it("невалидный JSON — PlanningError, план не создаётся", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => geminiPlan("{ это не json")],
      geminiApiKey: GEMINI_KEY,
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
  ])("неверная схема (%s) — PlanningError", async (_case, payload) => {
    const { llm } = buildAdapter({
      responders: [() => geminiPlan(payload)],
      geminiApiKey: GEMINI_KEY,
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
      responders: [() => geminiPlan(inapplicable)],
      geminiApiKey: GEMINI_KEY,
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
      responders: [() => geminiPlan(forgedPlan)],
      geminiApiKey: GEMINI_KEY,
    });

    const plan = await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });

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

  it("без GEMINI_API_KEY не отправляет запрос", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [],
      geminiApiKey: undefined,
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("no-api-key");
    expect(fake.requests).toHaveLength(0);
    expect(logWithStatus(logger, "skipped")?.fields).toMatchObject({
      provider: "gemini",
      reason: "no-api-key",
    });
  });
});

describe("LlmPort: область правки абзаца", () => {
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
      responders: [() => geminiPlan(SCOPED_PLAN)],
      geminiApiKey: GEMINI_KEY,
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

    const body = geminiBody(fake.requests[0]!.init);
    expect(body.systemInstruction.parts[0]!.text).toBe(PLAN_EDIT_SYSTEM_PROMPT);
    const userPrompt = body.contents[0]!.parts[0]!.text;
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
      provider: "gemini",
      paragraphIndex: 1,
      status: "ok",
    });
    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(GEMINI_KEY);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT);
    expect(serialized).not.toContain(SCOPED_PLAN.summary);
  });

  it("без paragraphIndex промпт свободной правки не содержит блока ограничения", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => geminiPlan(SCOPED_PLAN)],
      geminiApiKey: GEMINI_KEY,
    });

    await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });

    const userPrompt = geminiBody(fake.requests[0]!.init).contents[0]!.parts[0]!.text;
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
      responders: [() => geminiPlan(outOfScope)],
      geminiApiKey: GEMINI_KEY,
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
      provider: "gemini",
      operation: "plan",
      status: "scope-violation",
      reason: "scope-violation",
      paragraphIndex: 1,
    });

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(GEMINI_KEY);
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
      responders: [() => geminiPlan(notFoundPlan)],
      geminiApiKey: GEMINI_KEY,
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

describe("LlmPort: повтор и таймаут", () => {
  it.each([429, 500, 503])("на %i делает один повтор с jitter", async (status) => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [() => jsonResponse(status, { error: "temporary" }), () => geminiText(FORMATTED)],
      geminiApiKey: GEMINI_KEY,
      random: () => 0.5,
    });

    const result = await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(result).toBe(FORMATTED);
    expect(fake.requests).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(sleeps[0]).toBeLessThan(500);
    expect(logWithStatus(logger, "retry")?.fields).toMatchObject({
      model: "gemini-4-hydrogen",
      httpStatus: status,
    });
  });

  it("после повтора 5xx отдаёт PlanningError и не создаёт план", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => jsonResponse(503, {}), () => jsonResponse(503, {})],
      geminiApiKey: GEMINI_KEY,
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("provider-unavailable");
    expect(fake.requests).toHaveLength(2);
  });

  it("не повторяет, если бюджет p95 не оставляет места второй попытке", async () => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [() => jsonResponse(503, {}), () => geminiText(FORMATTED)],
      geminiApiKey: GEMINI_KEY,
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
      httpStatus: 503,
      budgetMs: 60_000,
    });
  });

  it("не повторяет 4xx авторизации/валидации", async () => {
    const { llm, fake } = buildAdapter({
      responders: [() => jsonResponse(401, {}), () => geminiText(FORMATTED)],
      geminiApiKey: GEMINI_KEY,
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("provider-unavailable");
    expect(fake.requests).toHaveLength(1);
  });

  it("таймаут не повторяется и даёт PlanningError", async () => {
    const { llm, fake, logger } = buildAdapter({
      responders: [
        () => new Promise<Response>(() => undefined),
        () => geminiText(FORMATTED),
      ],
      geminiApiKey: GEMINI_KEY,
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
      provider: "gemini",
      operation: "plan",
    });
  });
});

describe("LlmPort: конфигурация из env (явный LLM_PROVIDER=gemini)", () => {
  it("использует gemini-4-hydrogen и таймаут 12 с", async () => {
    const config = loadConfig({ LLM_PROVIDER: "gemini", GEMINI_API_KEY: GEMINI_KEY });
    expect(config.geminiLlmModel).toBe("gemini-4-hydrogen");
    expect(config.llmTimeoutMs).toBe(12_000);

    const fake = createFakeFetch([() => geminiText(FORMATTED)]);
    const llm = createLlmAdapter({
      config,
      fetch: fake.fetch,
      logger: createCapturingLogger(),
    });

    await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(fake.requests[0]!.url).toBe(
      `${GEMINI_LLM_ENDPOINT_BASE}/gemini-4-hydrogen:generateContent`,
    );
  });

  it("переопределяет модель и таймаут через GEMINI_LLM_MODEL и LLM_TIMEOUT_MS", async () => {
    const config = loadConfig({
      LLM_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      GEMINI_LLM_MODEL: "llm-custom-model",
      LLM_TIMEOUT_MS: "9000",
    });
    expect(config.llmTimeoutMs).toBe(9_000);

    const fake = createFakeFetch([() => geminiText(FORMATTED)]);
    const llm = createLlmAdapter({
      config,
      fetch: fake.fetch,
      logger: createCapturingLogger(),
    });

    await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(fake.requests[0]!.url).toBe(
      `${GEMINI_LLM_ENDPOINT_BASE}/llm-custom-model:generateContent`,
    );
  });
});

describe("LlmPort: приватность логов", () => {
  it("пишет модель, операцию и статус, но не ключ, текст главы, инструкцию и расшифровку", async () => {
    const logger = createCapturingLogger();
    const { llm } = buildAdapter({
      responders: [
        () => geminiText(FORMATTED),
        () => geminiPlan(VALID_PLAN),
        () => jsonResponse(503, {}),
        () => geminiText(FORMATTED),
      ],
      geminiApiKey: GEMINI_KEY,
      logger,
    });

    await llm.formatTranscript(RAW_TRANSCRIPT);
    await llm.planEdit({ instruction: INSTRUCTION, chapterText: CHAPTER_TEXT });
    await llm.formatTranscript(RAW_TRANSCRIPT);

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(GEMINI_KEY);
    expect(serialized).not.toContain(RAW_TRANSCRIPT);
    expect(serialized).not.toContain(FORMATTED);
    expect(serialized).not.toContain(CHAPTER_TEXT);
    expect(serialized).not.toContain(INSTRUCTION);
    expect(serialized).not.toContain(CHAPTER_TEXT.split("\n\n")[0]!);

    expect(logger.entries.length).toBeGreaterThan(0);
    for (const entry of logger.entries) {
      expect(entry.fields.model).toBe("gemini-4-hydrogen");
      expect(entry.fields.operation === "format" || entry.fields.operation === "plan").toBe(
        true,
      );
      expect(entry.fields.status).toBeTruthy();
      expect(entry.fields.inputChars).toBeTypeOf("number");
    }
  });
});

describe("LlmPort: исчерпанная дневная квота Gemini (T-034)", () => {
  const QUOTA_MARKER = "generate_content_free_tier_requests";
  const quotaBody = {
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      details: [{ violations: [{ quotaMetric: QUOTA_MARKER }] }],
    },
  };
  const resourceExhaustedBody = {
    error: { code: 429, status: "RESOURCE_EXHAUSTED" },
  };

  it("429 с маркером квоты даёт quota-exhausted без повтора", async () => {
    const { llm, fake, logger, sleeps } = buildAdapter({
      responders: [
        () => jsonResponse(429, quotaBody),
        () => geminiText(FORMATTED),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    const error = await llm.formatTranscript(RAW_TRANSCRIPT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("quota-exhausted");
    expect(fake.requests).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    const failure = logWithStatus(logger, "quota-exhausted");
    expect(failure?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-4-hydrogen",
      operation: "format",
      httpStatus: 429,
    });
    // Тело ошибки провайдера не попадает в логи.
    expect(JSON.stringify(logger.entries)).not.toContain(QUOTA_MARKER);
  });

  it("RESOURCE_EXHAUSTED без маркера — временный 429, один повтор и успех", async () => {
    const { llm, fake, sleeps } = buildAdapter({
      responders: [
        () => jsonResponse(429, resourceExhaustedBody),
        () => geminiText(FORMATTED),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    const result = await llm.formatTranscript(RAW_TRANSCRIPT);

    expect(result).toBe(FORMATTED);
    expect(fake.requests).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it("повторный 429 после единственного повтора — quota-exhausted, план не создан", async () => {
    const { llm, fake, sleeps, logger } = buildAdapter({
      responders: [
        () => jsonResponse(429, resourceExhaustedBody),
        () => jsonResponse(429, resourceExhaustedBody),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    const error = await llm.planEdit({
      instruction: INSTRUCTION,
      chapterText: CHAPTER_TEXT,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlanningError);
    expect((error as PlanningError).reason).toBe("quota-exhausted");
    expect(fake.requests).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(logWithStatus(logger, "quota-exhausted")?.fields.httpStatus).toBe(429);
  });
});
