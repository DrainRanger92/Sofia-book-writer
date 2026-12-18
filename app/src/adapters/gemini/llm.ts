/**
 * Gemini 4 Hydrogen: запросы форматирования и плана правки
 * (specs/002-mvp/plan.md §5.3).
 *
 * Контракт запроса держится в одном модуле: `POST /v1beta/models/{model}
 * :generateContent` с `contents` и `generationConfig`. Для плана правки
 * включены `responseMimeType: application/json` и `responseSchema`, для
 * форматирования — обычный текст. Ключ уходит только в заголовке
 * `x-goog-api-key`: его нет ни в URL, ни в теле, ни в логах.
 *
 * Если провайдер изменит форму запроса, правится только этот файл: `LlmPort`,
 * повтор и валидация плана остаются прежними.
 */
import type { PlanEditInput } from "../../ports/llm.js";
import {
  fetchWithTimeout,
  httpFailureForStatus,
  isRecord,
  readJsonPayload,
  type FetchLike,
} from "../http.js";
import {
  EDIT_PLAN_RESPONSE_SCHEMA,
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  formatTranscriptUserPrompt,
  PLAN_EDIT_SYSTEM_PROMPT,
  planEditUserPrompt,
} from "../llm-prompts.js";

/** REST-эндпоинт Gemini; ключ в него не добавляется. */
export const GEMINI_LLM_ENDPOINT_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";

/** Модель по умолчанию; переопределяется `GEMINI_LLM_MODEL`. */
export const GEMINI_LLM_DEFAULT_MODEL = "gemini-4-hydrogen";

export interface GeminiLlmDeps {
  fetch: FetchLike;
  /** `GEMINI_API_KEY`; в заголовке, а не в query. */
  apiKey: string;
  /** `GEMINI_LLM_MODEL`, по умолчанию `gemini-4-hydrogen`. */
  model: string;
  /** `LLM_TIMEOUT_MS` (12 000 мс по умолчанию). */
  timeoutMs: number;
}

/**
 * Результат одной попытки LLM. `ok` — получен текст ответа (для плана — JSON
 * строкой, его разбирает `domain/edit-plan.ts`); `retryable` — 429/5xx;
 * `quota-exhausted` — 429 с признаками исчерпанной дневной квоты: повтор до
 * сброса квоты бесполезен; `fatal` — 4xx, сетевая ошибка, нечитаемый или
 * пустой ответ; `timeout` — провайдер не ответил за `LLM_TIMEOUT_MS`, повтора
 * нет.
 */
export type LlmAttempt =
  | { kind: "ok"; text: string }
  | { kind: "retryable"; status: number }
  | { kind: "quota-exhausted"; status: number }
  | { kind: "fatal"; status: number | null; reason: string }
  | { kind: "timeout" };

/**
 * Маркер исчерпания дневной квоты в теле ответа Gemini. Провайдер называет
 * метрику `generate_content_free_tier_requests` — это суточный лимит, ждать
 * сброса внутри запроса бессмысленно.
 *
 * `RESOURCE_EXHAUSTED` сюда намеренно не входит: это штатный `status` любого
 * `429`, включая поминутный rate limit, поэтому по нему нельзя отличить
 * временную ошибку от квоты. Такой `429` остаётся `retryable` и получает
 * единственный разрешённый повтор; если повтор снова вернёт `429`, адаптер
 * классифицирует его как `quota-exhausted` (`adapters/llm.ts`).
 */
export const GEMINI_QUOTA_MARKERS: readonly string[] = [
  "generate_content_free_tier_requests",
];

/** Есть ли в теле 429 признак исчерпанной дневной квоты. */
export function mentionsQuotaExhaustion(body: string): boolean {
  return GEMINI_QUOTA_MARKERS.some((marker) => body.includes(marker));
}

/**
 * Сколько байт тела 429 нужно для поиска маркера квоты. Тело ошибки — данные
 * провайдера, а не рукопись: в логи оно не попадает, а читать его целиком
 * незачем — метрика стоит в начале ответа.
 */
export const FAILURE_BODY_MAX_BYTES = 16 * 1024;

/**
 * Предел чтения тела 429 после получения заголовков. `fetchWithTimeout` снимает
 * таймер сразу после заголовков, поэтому тело ограничивается здесь: зависший
 * провайдер не должен вывести попытку за `LLM_TIMEOUT_MS` и бюджет p95.
 */
export const FAILURE_BODY_TIMEOUT_MS = 2_000;

/**
 * Текст тела ответа для классификации 429: не больше `FAILURE_BODY_MAX_BYTES` и
 * не дольше переданного таймаута. Сбой чтения — «маркеров нет» (тогда сработает
 * обычный повтор), а не квота.
 */
async function readFailureBody(
  response: Response,
  timeoutMs: number,
): Promise<string> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const body = response.body;
    if (body === null) {
      return "";
    }
    reader = body.getReader();
  } catch {
    return "";
  }

  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk === "timeout" || chunk.done) {
        break;
      }
      const remaining = FAILURE_BODY_MAX_BYTES - bytes;
      if (chunk.value.byteLength > remaining) {
        text += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
        break;
      }
      bytes += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
      if (bytes >= FAILURE_BODY_MAX_BYTES) {
        break;
      }
    }
    text += decoder.decode();
    return text;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
    // Недочитанное тело отменяем: сокет не должен висеть после ответа.
    void reader.cancel().catch(() => undefined);
  }
}

/** URL запроса: модель кодируется, ключ в URL не попадает. */
export function geminiLlmEndpoint(model: string): string {
  return `${GEMINI_LLM_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent`;
}

/** Тело запроса форматирования: обычный текст, без structured output. */
export function formatTranscriptBody(rawText: string): Record<string, unknown> {
  return {
    systemInstruction: {
      parts: [{ text: FORMAT_TRANSCRIPT_SYSTEM_PROMPT }],
    },
    contents: [
      { role: "user", parts: [{ text: formatTranscriptUserPrompt(rawText) }] },
    ],
    generationConfig: {
      responseMimeType: "text/plain",
      temperature: 0.2,
    },
  };
}

/** Тело запроса плана: JSON и схема ответа, чтобы модель не вернула прозу. */
export function planEditBody(input: PlanEditInput): Record<string, unknown> {
  const userPrompt = planEditUserPrompt({
    instruction: input.instruction,
    chapterText: input.chapterText,
    ...(input.paragraphIndex === undefined
      ? {}
      : { paragraphIndex: input.paragraphIndex }),
  });
  return {
    systemInstruction: {
      parts: [{ text: PLAN_EDIT_SYSTEM_PROMPT }],
    },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: EDIT_PLAN_RESPONSE_SCHEMA,
      temperature: 0.1,
    },
  };
}

/**
 * Достаёт текст из ответа `generateContent` (`candidates[].content.parts[]`).
 * Пустой или заблокированный ответ возвращает `null`: это сбой, а не пустая
 * рукопись.
 */
export function extractGeminiText(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }

  const candidates = payload.candidates;
  if (Array.isArray(candidates)) {
    const texts: string[] = [];
    for (const candidate of candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.content)) {
        continue;
      }
      const parts = candidate.content.parts;
      if (!Array.isArray(parts)) {
        continue;
      }
      for (const part of parts) {
        if (isRecord(part) && typeof part.text === "string" && part.text.trim() !== "") {
          texts.push(part.text);
        }
      }
    }
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }

  if (typeof payload.output_text === "string" && payload.output_text.trim() !== "") {
    return payload.output_text;
  }
  return null;
}

/** Одна попытка `generateContent`; повтор и `PlanningError` — в `adapters/llm.ts`. */
async function requestGenerateContent(
  body: Record<string, unknown>,
  deps: GeminiLlmDeps,
): Promise<LlmAttempt> {
  const outcome = await fetchWithTimeout(
    deps.fetch,
    geminiLlmEndpoint(deps.model),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": deps.apiKey,
      },
      body: JSON.stringify(body),
    },
    deps.timeoutMs,
  );

  if (outcome.kind === "timeout") {
    return { kind: "timeout" };
  }
  if (outcome.kind === "network-error") {
    return { kind: "fatal", status: null, reason: outcome.reason };
  }

  const status = outcome.response.status;
  const failure = httpFailureForStatus(status);
  if (failure !== null) {
    // 429 с маркерами квоты — не «попробуй ещё раз», а исчерпанный дневной
    // лимит: повтор до сброса бесполезен, поэтому тело читается сразу.
    if (failure.kind === "retryable" && status === 429) {
      const body = await readFailureBody(
        outcome.response,
        Math.min(deps.timeoutMs, FAILURE_BODY_TIMEOUT_MS),
      );
      if (mentionsQuotaExhaustion(body)) {
        return { kind: "quota-exhausted", status };
      }
    }
    return failure;
  }

  const parsed = await readJsonPayload(outcome.response);
  if (parsed.kind === "invalid") {
    return { kind: "fatal", status, reason: "invalid-json" };
  }
  const text = extractGeminiText(parsed.payload);
  if (text === null) {
    return { kind: "fatal", status, reason: "empty-response" };
  }
  return { kind: "ok", text };
}

/** Форматирование расшифровки: обычный текст в ответе. */
export function requestGeminiFormat(
  rawText: string,
  deps: GeminiLlmDeps,
): Promise<LlmAttempt> {
  return requestGenerateContent(formatTranscriptBody(rawText), deps);
}

/** План правки: JSON по `responseSchema` в ответе. */
export function requestGeminiPlan(
  input: PlanEditInput,
  deps: GeminiLlmDeps,
): Promise<LlmAttempt> {
  return requestGenerateContent(planEditBody(input), deps);
}
