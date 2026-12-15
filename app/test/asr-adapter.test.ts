import { describe, expect, it } from "vitest";
import { createAsrAdapter } from "../src/adapters/asr.js";
import type { FetchLike } from "../src/adapters/asr-http.js";
import {
  GEMINI_ASR_ENDPOINT,
  GEMINI_ASR_DEFAULT_MODEL,
} from "../src/adapters/gemini/asr.js";
import {
  GROQ_ASR_ENDPOINT,
  GROQ_ASR_MODEL,
} from "../src/adapters/groq/asr.js";
import { transcriptionFailedText } from "../src/adapters/telegram/texts.js";
import { loadConfig } from "../src/config.js";
import type { AudioFile } from "../src/domain/audio.js";
import { TranscriptionError } from "../src/domain/errors.js";
import type { AudioFileRepository } from "../src/ports/repositories.js";
import type { TranscribeInput } from "../src/ports/asr.js";
import { createAudioService } from "../src/services/audio.js";
import {
  createCapturingLogger,
  type CapturingLogger,
} from "./helpers/messaging.js";

/**
 * ASR-адаптер проверяется фейковым `fetch`: сеть, ключи и `.env` не нужны.
 * Каждый тест утверждает контракт запроса (URL, заголовки, тело), поведение
 * деградации (повтор/fallback/таймаут) и приватность логов.
 */

const GEMINI_KEY = "test-gemini-key";
const GROQ_KEY = "test-groq-key";
const AUDIO_MARKER = "SECRET-AUDIO-CONTENT";
const AUDIO_BYTES = new TextEncoder().encode(AUDIO_MARKER);
const TRANSCRIPT_MARKER = "Секретная расшифровка автора";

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

function transcribeInput(overrides: Partial<TranscribeInput> = {}): TranscribeInput {
  return {
    data: AUDIO_BYTES,
    mimeType: "audio/ogg",
    durationSec: 60,
    ...overrides,
  };
}

interface AdapterOptions {
  responders: readonly Responder[];
  asrProvider?: "groq" | "gemini";
  geminiApiKey?: string | undefined;
  groqApiKey?: string | undefined;
  timeoutMs?: number;
  p95BudgetMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: CapturingLogger;
}

/** Адаптер с конфигом из env-значений, но без реального конфига и сети. */
function buildAdapter(options: AdapterOptions): {
  asr: ReturnType<typeof createAsrAdapter>;
  fake: FakeFetch;
  logger: CapturingLogger;
} {
  const fake = createFakeFetch(options.responders);
  const logger = options.logger ?? createCapturingLogger();
  const asr = createAsrAdapter({
    config: {
      // Старые сценарии ниже проверяют явный Gemini-режим совместимости;
      // Groq по умолчанию проверяется отдельным блоком и через loadConfig.
      asrProvider: options.asrProvider ?? "gemini",
      geminiApiKey: options.geminiApiKey,
      geminiAsrModel: GEMINI_ASR_DEFAULT_MODEL,
      asrTimeoutMs: options.timeoutMs ?? 5_000,
      groqApiKey: options.groqApiKey,
    },
    fetch: fake.fetch,
    logger,
    p95BudgetMs: options.p95BudgetMs ?? 60_000,
    random: options.random ?? (() => 0.5),
    sleep: options.sleep ?? (async () => undefined),
    now: options.now ?? (() => 0),
  });
  return { asr, fake, logger };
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

interface GeminiBody {
  model: string;
  input: { type: string; mime_type: string; data: string }[];
  generation_config: {
    transcription_config: { language_codes: string[]; mode: string };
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

/** Успешный ответ Gemini в форме `output` — основная форма для тестов. */
function geminiSuccess(text = TRANSCRIPT_MARKER): Response {
  return jsonResponse(200, { output: [{ type: "text", text }] });
}

/** Успешный ответ Groq: OpenAI-совместимый `{ text }`. */
function groqSuccess(text = TRANSCRIPT_MARKER): Response {
  return jsonResponse(200, { text });
}

/** URL резервной формы: тот же ключ и модель, но `generateContent`. */
const GEMINI_GENERATE_CONTENT_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent";

const STEPS_FIRST_SENTENCE = "Синтетическая фраза для контрактной проверки.";
const STEPS_SECOND_SENTENCE = "Вторая синтетическая фраза.";

/**
 * Контрактная фикстура наблюдаемой формы ответа Gemini Transcribe 1: текст
 * лежит в `steps[].content[].text` шага `model_output`, рядом `status` и
 * `usage`, как в реальном ответе `/v1beta/interactions`. Текст синтетический:
 * расшифровки автора, аудио и ключей в фикстуре нет.
 */
const GEMINI_STEPS_RESPONSE = {
  id: "interaction-contract-1",
  status: "completed",
  steps: [
    {
      type: "model_output",
      content: [
        { type: "text", text: STEPS_FIRST_SENTENCE },
        { type: "thought", text: "Служебная мысль модели" },
      ],
    },
    {
      type: "model_output",
      content: [
        { type: "text", text: "   " },
        { type: "text", text: STEPS_SECOND_SENTENCE },
      ],
    },
  ],
  usage: {
    total_input_tokens: 1024,
    total_output_tokens: 32,
    total_tokens: 1056,
  },
} as const;

interface GeminiGenerateContentBody {
  contents: {
    role?: string;
    parts: { inlineData?: { mimeType: string; data: string } }[];
  }[];
  generationConfig: {
    transcriptionConfig: { languageCodes: string[]; mode: string };
  };
}

/** `HTTP 200`, но ни одна известная форма текста не даёт — сбой разбора. */
function geminiUnknownShape(): Response {
  return jsonResponse(200, {
    id: "interaction-contract-2",
    status: "completed",
    steps: [{ type: "model_output", content: [{ type: "image" }] }],
    usage: { total_tokens: 0 },
  });
}

describe("AsrPort: Groq по умолчанию (без резерва Gemini)", () => {
  it("отправляет только Groq с multipart-аудио, моделью, языком ru и Bearer", async () => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [() => groqSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const result = await asr.transcribe(transcribeInput());

    expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: GROQ_ASR_MODEL });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.url).toBe(GROQ_ASR_ENDPOINT);
    expect(request.url).not.toContain(GROQ_KEY);
    expect(authHeaders(request.init).get("authorization")).toBe(`Bearer ${GROQ_KEY}`);

    const form = request.init.body;
    expect(form).toBeInstanceOf(FormData);
    const data = form as FormData;
    expect(data.get("model")).toBe(GROQ_ASR_MODEL);
    expect(data.get("language")).toBe("ru");
    expect(data.get("response_format")).toBe("json");
    const file = data.get("file");
    expect(file).toBeInstanceOf(Blob);
    expect((file as Blob).type).toBe("audio/ogg");
    expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(AUDIO_BYTES);

    const ok = logWithStatus(logger, "ok");
    expect(ok?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      status: "ok",
      durationSec: 60,
      sizeBytes: AUDIO_BYTES.byteLength,
    });
    expect(typeof ok?.fields.elapsedMs).toBe("number");
    expect(JSON.stringify(logger.entries)).not.toContain(GEMINI_KEY);
  });

  it("без GROQ_API_KEY не делает сетевых вызовов и не зовёт Gemini", async () => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: undefined,
      now: () => 1_234,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(0);
    const skipped = logWithStatus(logger, "skipped");
    expect(skipped?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      reason: "no-api-key",
      durationSec: 60,
      sizeBytes: AUDIO_BYTES.byteLength,
      elapsedMs: 0,
    });
    expect(JSON.stringify(logger.entries)).not.toContain(GROQ_KEY);
    expect(JSON.stringify(logger.entries)).not.toContain(GEMINI_KEY);
  });

  it.each([400, 401, 403])(
    "не повторяет %i и не обращается к Gemini",
    async (status) => {
      const { asr, fake, logger } = buildAdapter({
        asrProvider: "groq",
        responders: [() => jsonResponse(status, { error: "bad-request" })],
        geminiApiKey: GEMINI_KEY,
        groqApiKey: GROQ_KEY,
      });

      const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(TranscriptionError);
      expect((error as TranscriptionError).reason).toBe("providers-unavailable");
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
      expect(logWithStatus(logger, "retry")).toBeUndefined();
      expect(logWithStatus(logger, "retry-skipped")).toBeUndefined();
      const fatal = logWithStatus(logger, "fatal");
      expect(fatal?.fields).toMatchObject({
        provider: "groq",
        model: GROQ_ASR_MODEL,
        httpStatus: status,
      });
      expect(typeof fatal?.fields.elapsedMs).toBe("number");
    },
  );

  it.each([429, 500, 503])(
    "на %i делает один повтор с jitter и может завершиться успехом",
    async (status) => {
      const sleeps: number[] = [];
      const { asr, fake, logger } = buildAdapter({
        asrProvider: "groq",
        responders: [
          () => jsonResponse(status, { error: "temporary" }),
          () => groqSuccess(),
        ],
        geminiApiKey: GEMINI_KEY,
        groqApiKey: GROQ_KEY,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      const result = await asr.transcribe(transcribeInput());

      expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: GROQ_ASR_MODEL });
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests.every((request) => request.url === GROQ_ASR_ENDPOINT)).toBe(true);
      expect(sleeps).toHaveLength(1);
      expect(sleeps[0]).toBeGreaterThanOrEqual(250);
      expect(sleeps[0]).toBeLessThan(500);
      const retry = logWithStatus(logger, "retry");
      expect(retry?.fields).toMatchObject({
        provider: "groq",
        model: GROQ_ASR_MODEL,
        httpStatus: status,
      });
      expect(typeof retry?.fields.elapsedMs).toBe("number");
    },
  );

  it("после второго 429/5xx больше не повторяет и не зовёт Gemini", async () => {
    const { asr, fake } = buildAdapter({
      asrProvider: "groq",
      responders: [() => jsonResponse(503, {}), () => jsonResponse(500, {})],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.every((request) => request.url === GROQ_ASR_ENDPOINT)).toBe(true);
  });

  it("пропускает повтор, если бюджета p95 не хватает", async () => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [() => jsonResponse(503, {})],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
      timeoutMs: 40_000,
      p95BudgetMs: 60_000,
      // 30 с уже потрачено: 30 + 40 (+ jitter) > 60 → повтор запрещён.
      now: sequenceNow([0, 30_000]),
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(logWithStatus(logger, "retry")).toBeUndefined();
    const skipped = logWithStatus(logger, "retry-skipped");
    expect(skipped?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      httpStatus: 503,
      budgetMs: 60_000,
    });
    expect(typeof skipped?.fields.elapsedMs).toBe("number");
  });

  it("не повторяет таймаут и не зовёт Gemini", async () => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [() => new Promise<Response>(() => undefined)],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
      timeoutMs: 10,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
    const timeout = logWithStatus(logger, "timeout");
    expect(timeout?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      reason: "timeout",
    });
    expect(typeof timeout?.fields.elapsedMs).toBe("number");
  });

  it("не повторяет сетевую ошибку и не зовёт Gemini", async () => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [
        () => {
          throw new TypeError("network down");
        },
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(1);
    const fatal = logWithStatus(logger, "fatal");
    expect(fatal?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      reason: "TypeError",
    });
  });

  it.each([
    ["невалидный JSON", () => new Response("not-json", { status: 200 })],
    ["пустой объект", () => jsonResponse(200, {})],
    ["пустой текст", () => jsonResponse(200, { text: "   " })],
    ["не объект", () => jsonResponse(200, [])],
  ])("не повторяет и даёт TranscriptionError: %s", async (_name, responder) => {
    const { asr, fake, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [responder],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(logWithStatus(logger, "retry")).toBeUndefined();
    const fatal = logWithStatus(logger, "fatal");
    expect(fatal?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
      httpStatus: 200,
    });
    expect(fatal?.fields.reason).toBeTruthy();
  });

  it("логи Groq содержат метаданные и не содержат аудио, текста, ключа и Authorization", async () => {
    const { asr, logger } = buildAdapter({
      asrProvider: "groq",
      responders: [() => jsonResponse(503, {}), () => groqSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    await asr.transcribe(transcribeInput());

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(GROQ_KEY);
    expect(serialized).not.toContain(GEMINI_KEY);
    expect(serialized).not.toContain(TRANSCRIPT_MARKER);
    expect(serialized).not.toContain(AUDIO_MARKER);
    expect(serialized).not.toContain(Buffer.from(AUDIO_BYTES).toString("base64"));
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("Bearer");

    expect(logger.entries.length).toBeGreaterThan(0);
    for (const entry of logger.entries) {
      expect(entry.fields.provider).toBe("groq");
      expect(entry.fields.model).toBe(GROQ_ASR_MODEL);
      expect(entry.fields.status).toBeTruthy();
      expect(entry.fields.durationSec).toBe(60);
      expect(entry.fields.sizeBytes).toBe(AUDIO_BYTES.byteLength);
      expect(typeof entry.fields.elapsedMs).toBe("number");
    }
  });
});

describe("AsrPort: явный ASR_PROVIDER=gemini (совместимость)", () => {
  it("при наличии GROQ_API_KEY запрос всё равно уходит в Gemini", async () => {
    const { asr, fake } = buildAdapter({
      asrProvider: "gemini",
      responders: [() => geminiSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    await asr.transcribe(transcribeInput());

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
  });
});

describe("AsrPort: успех Gemini", () => {
  it("возвращает текст и модель, отправляя inline-аудио с ru-RU", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [() => geminiSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const result = await asr.transcribe(transcribeInput());

    expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: "gemini-transcribe-1" });
    expect(fake.requests).toHaveLength(1);

    const request = fake.requests[0]!;
    expect(request.url).toBe(GEMINI_ASR_ENDPOINT);
    expect(request.url).not.toContain("key");
    expect(request.url).not.toContain(GEMINI_KEY);

    // Ключ — только в заголовке, не в query и не в теле.
    expect(authHeaders(request.init).get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(String(request.init.body)).not.toContain(GEMINI_KEY);

    const body = geminiBody(request.init);
    expect(body.model).toBe("gemini-transcribe-1");
    expect(body.input).toHaveLength(1);
    expect(body.input[0]).toMatchObject({
      type: "audio",
      mime_type: "audio/ogg",
      data: Buffer.from(AUDIO_BYTES).toString("base64"),
    });
    expect(body.generation_config.transcription_config).toEqual({
      language_codes: ["ru-RU"],
      mode: "verbatim",
    });

    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-transcribe-1",
      durationSec: 60,
      sizeBytes: AUDIO_BYTES.byteLength,
    });
  });

  it.each([
    ["output", { output: [{ type: "text", text: TRANSCRIPT_MARKER }] }],
    ["output_text", { output_text: TRANSCRIPT_MARKER }],
    [
      "steps",
      {
        steps: [
          {
            type: "model_output",
            content: [{ type: "text", text: TRANSCRIPT_MARKER }],
          },
        ],
      },
    ],
    [
      "candidates",
      { candidates: [{ content: { parts: [{ text: TRANSCRIPT_MARKER }] } }] },
    ],
  ])("разбирает ответ провайдера формы %s", async (_shape, payload) => {
    const { asr } = buildAdapter({
      responders: [() => jsonResponse(200, payload)],
      geminiApiKey: GEMINI_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      text: TRANSCRIPT_MARKER,
    });
  });

  it("разбирает наблюдаемую форму steps с реальной структурой interactions", async () => {
    const { asr, fake } = buildAdapter({
      responders: [() => jsonResponse(200, GEMINI_STEPS_RESPONSE)],
      geminiApiKey: GEMINI_KEY,
    });

    // Без разбора `steps` адаптер вернул бы `empty-transcript` и упал.
    await expect(asr.transcribe(transcribeInput())).resolves.toEqual({
      text: `${STEPS_FIRST_SENTENCE}\n${STEPS_SECOND_SENTENCE}`,
      model: "gemini-transcribe-1",
    });

    // Разобранный `steps` не требует резервной формы: запрос ровно один.
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
  });

  it("разбирает вложенный steps[].content[].content[].text", async () => {
    const payload = {
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [{ content: [{ type: "text", text: TRANSCRIPT_MARKER }] }],
        },
      ],
      usage: { total_tokens: 12 },
    };
    const { asr, fake } = buildAdapter({
      responders: [() => jsonResponse(200, payload)],
      geminiApiKey: GEMINI_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      text: TRANSCRIPT_MARKER,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it("не считает расшифровкой шаги без model_output", async () => {
    const payload = {
      status: "completed",
      steps: [
        { type: "user_input", content: [{ type: "audio" }] },
        { type: "thought", content: [{ type: "text", text: "Служебная мысль" }] },
      ],
      usage: { total_tokens: 10 },
    };
    const { asr, fake } = buildAdapter({
      // Обе известные формы молчат: ответ — сбой, а не пустая расшифровка.
      responders: [() => jsonResponse(200, payload), () => jsonResponse(200, {})],
      geminiApiKey: GEMINI_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).rejects.toBeInstanceOf(
      TranscriptionError,
    );
    expect(fake.requests).toHaveLength(2);
  });

  it("не отправляет запрос без ключа Gemini и сразу зовёт fallback", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [() => groqSuccess()],
      geminiApiKey: undefined,
      groqApiKey: GROQ_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      model: GROQ_ASR_MODEL,
    });

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(logWithStatus(logger, "skipped")?.fields).toMatchObject({
      provider: "gemini",
      reason: "no-api-key",
    });
  });
});

describe("AsrPort: повтор на временных ошибках", () => {
  it.each([429, 500, 503])("на %i делает один повтор с jitter", async (status) => {
    const sleeps: number[] = [];
    const { asr, fake, logger } = buildAdapter({
      responders: [() => jsonResponse(status, { error: "temporary" }), () => geminiSuccess()],
      geminiApiKey: GEMINI_KEY,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await asr.transcribe(transcribeInput());

    expect(result.text).toBe(TRANSCRIPT_MARKER);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.every((request) => request.url === GEMINI_ASR_ENDPOINT)).toBe(true);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(sleeps[0]).toBeLessThan(500);
    expect(logWithStatus(logger, "retry")?.fields).toMatchObject({
      httpStatus: status,
      model: "gemini-transcribe-1",
    });
  });

  it.each([400, 401, 403])(
    "не повторяет %i авторизации/валидации и уходит в fallback",
    async (status) => {
      const { asr, fake, logger } = buildAdapter({
        responders: [() => jsonResponse(status, { error: "bad-request" }), () => groqSuccess()],
        geminiApiKey: GEMINI_KEY,
        groqApiKey: GROQ_KEY,
      });

      const result = await asr.transcribe(transcribeInput());

      expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: GROQ_ASR_MODEL });
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
      expect(fake.requests[1]!.url).toBe(GROQ_ASR_ENDPOINT);
      expect(logWithStatus(logger, "retry")).toBeUndefined();
      expect(logWithStatus(logger, "retry-skipped")).toBeUndefined();
      expect(logWithStatus(logger, "fatal")?.fields).toMatchObject({ httpStatus: status });
    },
  );

  it("не повторяет, если бюджет p95 не оставляет места второй попытке", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [() => jsonResponse(503, {}), () => groqSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
      timeoutMs: 40_000,
      p95BudgetMs: 60_000,
      // 30 с уже потрачено: 30 + 40 (+ jitter) > 60 → повтор запрещён.
      now: sequenceNow([0, 30_000]),
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      model: GROQ_ASR_MODEL,
    });

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
    expect(fake.requests[1]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(logWithStatus(logger, "retry-skipped")?.fields).toMatchObject({
      httpStatus: 503,
      budgetMs: 60_000,
    });
  });

  it("не повторяет таймаут, а сразу отдаёт управление fallback", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [
        () => new Promise<Response>(() => undefined),
        () => groqSuccess(),
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
      timeoutMs: 10,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      model: GROQ_ASR_MODEL,
    });

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
    expect(fake.requests[1]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(logWithStatus(logger, "timeout")?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-transcribe-1",
    });
  });
});

describe("AsrPort: fallback Groq", () => {
  it("вызывает whisper-large-v3-turbo с multipart-аудио и ключом в заголовке", async () => {
    const { asr, fake } = buildAdapter({
      // 500 повторяется один раз, и уже после повтора вызывается Groq.
      responders: [
        () => jsonResponse(500, {}),
        () => jsonResponse(500, {}),
        () => groqSuccess(),
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const result = await asr.transcribe(transcribeInput());

    expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: "whisper-large-v3-turbo" });
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
    expect(fake.requests[1]!.url).toBe(GEMINI_ASR_ENDPOINT);
    const groqRequest = fake.requests[2]!;
    expect(groqRequest.url).toBe(GROQ_ASR_ENDPOINT);
    expect(groqRequest.url).not.toContain(GROQ_KEY);
    expect(authHeaders(groqRequest.init).get("authorization")).toBe(`Bearer ${GROQ_KEY}`);

    const form = groqRequest.init.body;
    expect(form).toBeInstanceOf(FormData);
    const data = form as FormData;
    expect(data.get("model")).toBe("whisper-large-v3-turbo");
    expect(data.get("language")).toBe("ru");
    expect(data.get("response_format")).toBe("json");
    const file = data.get("file");
    expect(file).toBeInstanceOf(Blob);
    expect((file as Blob).type).toBe("audio/ogg");
    expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(AUDIO_BYTES);
  });

  it("без GROQ_API_KEY fallback отключён: TranscriptionError и понятный текст", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [() => jsonResponse(401, {})],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: undefined,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("gemini-unavailable");
    expect(fake.requests).toHaveLength(1);
    expect(logWithStatus(logger, "fallback-disabled")?.fields).toMatchObject({
      provider: "gemini",
      reason: "no-api-key",
    });

    const message = transcriptionFailedText(24);
    expect(message).toContain("расшифровать");
    expect(message).toContain("24 ч");
  });

  it("если оба провайдера недоступны — TranscriptionError, аудио под TTL", async () => {
    const audioFile: AudioFile = {
      id: "audio-1",
      authorId: "author-1",
      telegramFileId: "voice-1",
      path: "/memory/audio/1.ogg",
      mimeType: "audio/ogg",
      durationSec: 60,
      sizeBytes: AUDIO_BYTES.byteLength,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      expiresAt: new Date("2026-01-02T00:00:00Z"),
      deletedAt: null,
    };
    const audioFiles: AudioFileRepository = {
      async create() {
        throw new Error("ASR не должен создавать аудио");
      },
      async findById(ownerId, audioFileId) {
        return ownerId === audioFile.authorId && audioFileId === audioFile.id
          ? audioFile
          : null;
      },
    };
    const audio = createAudioService({
      audioFiles,
      now: () => new Date("2026-01-01T12:00:00Z"),
    });
    const { asr } = buildAdapter({
      responders: [() => jsonResponse(401, {}), () => jsonResponse(500, {})],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");

    // Сбой расшифровки не трогает аудио: файл всё ещё доступен по TTL.
    const lookup = await audio.getForTranscription(audioFile.authorId, audioFile.id);
    expect(lookup).toMatchObject({ kind: "available" });
    expect(audioFile.deletedAt).toBeNull();
  });
});

describe("AsrPort: резервная форма generateContent", () => {
  it("на неразобранный HTTP 200 делает одну резервную попытку и берёт её текст", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [
        geminiUnknownShape,
        () =>
          jsonResponse(200, {
            candidates: [{ content: { parts: [{ text: TRANSCRIPT_MARKER }] } }],
          }),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    const result = await asr.transcribe(transcribeInput());

    expect(result).toEqual({
      text: TRANSCRIPT_MARKER,
      model: "gemini-transcribe-1",
    });
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);

    const fallback = fake.requests[1]!;
    expect(fallback.url).toBe(GEMINI_GENERATE_CONTENT_URL);
    expect(fallback.url).not.toContain(GEMINI_KEY);
    // Ключ — только в заголовке, как у основного запроса.
    expect(authHeaders(fallback.init).get("x-goog-api-key")).toBe(GEMINI_KEY);
    expect(String(fallback.init.body)).not.toContain(GEMINI_KEY);

    const body = JSON.parse(String(fallback.init.body)) as GeminiGenerateContentBody;
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0]!.parts).toEqual([
      {
        inlineData: {
          mimeType: "audio/ogg",
          data: Buffer.from(AUDIO_BYTES).toString("base64"),
        },
      },
    ]);
    expect(body.generationConfig.transcriptionConfig).toEqual({
      languageCodes: ["ru-RU"],
      mode: "verbatim",
    });

    expect(logWithStatus(logger, "form-fallback")?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-transcribe-1",
      form: "interactions",
      nextForm: "generateContent",
      httpStatus: 200,
      durationSec: 60,
      sizeBytes: AUDIO_BYTES.byteLength,
    });
    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "gemini",
      form: "generateContent",
    });
  });

  it("неизвестная форма после обеих попыток без GROQ_API_KEY: TranscriptionError", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [geminiUnknownShape, () => jsonResponse(200, { candidates: [] })],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: undefined,
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("gemini-unavailable");
    expect(fake.requests.map((request) => request.url)).toEqual([
      GEMINI_ASR_ENDPOINT,
      GEMINI_GENERATE_CONTENT_URL,
    ]);
    expect(logWithStatus(logger, "fallback-disabled")?.fields).toMatchObject({
      provider: "gemini",
      model: "gemini-transcribe-1",
      reason: "no-api-key",
    });
  });

  it("неизвестная форма после обеих попыток с GROQ_API_KEY уходит в Groq", async () => {
    const { asr, fake } = buildAdapter({
      responders: [
        geminiUnknownShape,
        () => jsonResponse(200, {}),
        () => groqSuccess(),
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toEqual({
      text: TRANSCRIPT_MARKER,
      model: GROQ_ASR_MODEL,
    });
    expect(fake.requests.map((request) => request.url)).toEqual([
      GEMINI_ASR_ENDPOINT,
      GEMINI_GENERATE_CONTENT_URL,
      GROQ_ASR_ENDPOINT,
    ]);
  });

  it("резервная форма не получает отдельного повтора: один на всю операцию", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [
        geminiUnknownShape,
        () => jsonResponse(503, {}),
        () =>
          jsonResponse(200, {
            candidates: [{ content: { parts: [{ text: TRANSCRIPT_MARKER }] } }],
          }),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      text: TRANSCRIPT_MARKER,
    });

    expect(fake.requests.map((request) => request.url)).toEqual([
      GEMINI_ASR_ENDPOINT,
      GEMINI_GENERATE_CONTENT_URL,
      GEMINI_GENERATE_CONTENT_URL,
    ]);
    const retries = logger.entries.filter((entry) => entry.fields.status === "retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.fields).toMatchObject({
      form: "generateContent",
      httpStatus: 503,
    });
  });

  it("после повтора 429/5xx на interactions резервную форму не пробует", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [
        () => jsonResponse(503, {}),
        () => jsonResponse(500, {}),
        () => groqSuccess(),
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      model: GROQ_ASR_MODEL,
    });

    expect(fake.requests.map((request) => request.url)).toEqual([
      GEMINI_ASR_ENDPOINT,
      GEMINI_ASR_ENDPOINT,
      GROQ_ASR_ENDPOINT,
    ]);
    expect(
      logger.entries.filter((entry) => entry.fields.status === "retry"),
    ).toHaveLength(1);
    expect(
      logger.entries.some((entry) => entry.fields.status === "form-fallback"),
    ).toBe(false);
  });

  it("на таймауте не пробует резервную форму, без GROQ_API_KEY — TranscriptionError", async () => {
    const { asr, fake } = buildAdapter({
      responders: [() => new Promise<Response>(() => undefined)],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: undefined,
      timeoutMs: 10,
    });

    await expect(asr.transcribe(transcribeInput())).rejects.toBeInstanceOf(
      TranscriptionError,
    );
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GEMINI_ASR_ENDPOINT);
  });

  it("пропускает резервную форму, если бюджета p95 не хватает", async () => {
    const { asr, fake, logger } = buildAdapter({
      responders: [geminiUnknownShape, () => groqSuccess()],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
      timeoutMs: 40_000,
      p95BudgetMs: 60_000,
      // 30 с уже потрачено: 30 + 40 > 60 → резервная форма запрещена.
      now: sequenceNow([0, 30_000]),
    });

    await expect(asr.transcribe(transcribeInput())).resolves.toMatchObject({
      model: GROQ_ASR_MODEL,
    });

    expect(fake.requests.map((request) => request.url)).toEqual([
      GEMINI_ASR_ENDPOINT,
      GROQ_ASR_ENDPOINT,
    ]);
    expect(logWithStatus(logger, "form-fallback-skipped")?.fields).toMatchObject({
      form: "interactions",
      budgetMs: 60_000,
    });
  });
});

describe("AsrPort: приватность логов", () => {
  it("пишет модель, статус, длительность и размер, но не аудио, текст и ключи", async () => {
    const { asr, logger } = buildAdapter({
      responders: [
        () => jsonResponse(503, {}),
        () => jsonResponse(503, {}),
        () => groqSuccess(),
      ],
      geminiApiKey: GEMINI_KEY,
      groqApiKey: GROQ_KEY,
    });

    await asr.transcribe(transcribeInput());

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(GEMINI_KEY);
    expect(serialized).not.toContain(GROQ_KEY);
    expect(serialized).not.toContain(TRANSCRIPT_MARKER);
    expect(serialized).not.toContain(AUDIO_MARKER);
    expect(serialized).not.toContain(Buffer.from(AUDIO_BYTES).toString("base64"));

    expect(logger.entries.length).toBeGreaterThan(0);
    for (const entry of logger.entries) {
      expect(entry.fields.model).toBeTruthy();
      expect(entry.fields.status).toBeTruthy();
      expect(entry.fields.durationSec).toBe(60);
      expect(entry.fields.sizeBytes).toBe(AUDIO_BYTES.byteLength);
    }
  });

  it("не пишет текст из steps", async () => {
    const { asr, logger } = buildAdapter({
      responders: [() => jsonResponse(200, GEMINI_STEPS_RESPONSE)],
      geminiApiKey: GEMINI_KEY,
    });

    await asr.transcribe(transcribeInput());

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(STEPS_FIRST_SENTENCE);
    expect(serialized).not.toContain(STEPS_SECOND_SENTENCE);
    expect(serialized).not.toContain(Buffer.from(AUDIO_BYTES).toString("base64"));
  });

  it("не пишет тело резервной формы generateContent", async () => {
    const { asr, logger } = buildAdapter({
      responders: [
        geminiUnknownShape,
        () =>
          jsonResponse(200, {
            candidates: [{ content: { parts: [{ text: TRANSCRIPT_MARKER }] } }],
          }),
      ],
      geminiApiKey: GEMINI_KEY,
    });

    await asr.transcribe(transcribeInput());

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain(TRANSCRIPT_MARKER);
    expect(serialized).not.toContain(GEMINI_KEY);
    expect(serialized).not.toContain(AUDIO_MARKER);
    expect(serialized).not.toContain(Buffer.from(AUDIO_BYTES).toString("base64"));
  });
});

describe("AsrPort: конфигурация из env", () => {
  it("по умолчанию (ASR_PROVIDER пуст) loadConfig создаёт Groq-only адаптер и не зовёт Gemini", async () => {
    const config = loadConfig({
      GEMINI_API_KEY: GEMINI_KEY,
      GROQ_API_KEY: GROQ_KEY,
    });
    expect(config.asrProvider).toBe("groq");

    const fake = createFakeFetch([() => groqSuccess()]);
    const logger = createCapturingLogger();
    const asr = createAsrAdapter({ config, fetch: fake.fetch, logger });
    const result = await asr.transcribe(transcribeInput());

    expect(result).toEqual({ text: TRANSCRIPT_MARKER, model: GROQ_ASR_MODEL });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe(GROQ_ASR_ENDPOINT);
    expect(authHeaders(fake.requests[0]!.init).get("authorization")).toBe(
      `Bearer ${GROQ_KEY}`,
    );
    expect(fake.requests.some((request) => request.url.includes("googleapis.com"))).toBe(
      false,
    );
    expect(logWithStatus(logger, "ok")?.fields).toMatchObject({
      provider: "groq",
      model: GROQ_ASR_MODEL,
    });
  });

  it("пустой ASR_PROVIDER и ASR_PROVIDER=groq работают без GEMINI_API_KEY", async () => {
    for (const env of [
      { ASR_PROVIDER: "", GROQ_API_KEY: GROQ_KEY },
      { ASR_PROVIDER: "groq", GROQ_API_KEY: GROQ_KEY },
    ]) {
      const config = loadConfig(env);
      expect(config.asrProvider).toBe("groq");
      const fake = createFakeFetch([() => groqSuccess()]);
      const asr = createAsrAdapter({
        config,
        fetch: fake.fetch,
        logger: createCapturingLogger(),
      });

      await asr.transcribe(transcribeInput());

      expect(fake.requests.map((request) => request.url)).toEqual([GROQ_ASR_ENDPOINT]);
    }
  });

  it("без GROQ_API_KEY сетевых вызовов нет и Gemini не вызывается", async () => {
    const config = loadConfig({ GEMINI_API_KEY: GEMINI_KEY });
    const fake = createFakeFetch([]);
    const asr = createAsrAdapter({
      config,
      fetch: fake.fetch,
      logger: createCapturingLogger(),
    });

    const error = await asr.transcribe(transcribeInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TranscriptionError);
    expect((error as TranscriptionError).reason).toBe("providers-unavailable");
    expect(fake.requests).toHaveLength(0);
  });

  it("явный ASR_PROVIDER=gemini берёт модель, таймаут и ключи из loadConfig", async () => {
    const config = loadConfig({
      ASR_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      GROQ_API_KEY: GROQ_KEY,
    });
    expect(config.asrProvider).toBe("gemini");
    expect(config.geminiAsrModel).toBe("gemini-transcribe-1");
    expect(config.asrTimeoutMs).toBe(40_000);
    expect(config.groqApiKey).toBe(GROQ_KEY);

    const fake = createFakeFetch([() => geminiSuccess()]);
    const asr = createAsrAdapter({ config, fetch: fake.fetch, logger: createCapturingLogger() });
    await asr.transcribe(transcribeInput());

    expect(geminiBody(fake.requests[0]!.init).model).toBe("gemini-transcribe-1");
    expect(fake.requests[0]!.url).not.toContain(GEMINI_KEY);
  });

  it("переопределяет модель и таймаут через GEMINI_ASR_MODEL и ASR_TIMEOUT_MS", async () => {
    const config = loadConfig({
      ASR_PROVIDER: "gemini",
      GEMINI_API_KEY: GEMINI_KEY,
      GEMINI_ASR_MODEL: "asr-custom-model",
      ASR_TIMEOUT_MS: "30000",
    });
    const fake = createFakeFetch([() => geminiSuccess()]);
    const asr = createAsrAdapter({ config, fetch: fake.fetch, logger: createCapturingLogger() });

    await asr.transcribe(transcribeInput());

    expect(geminiBody(fake.requests[0]!.init).model).toBe("asr-custom-model");
  });
});
