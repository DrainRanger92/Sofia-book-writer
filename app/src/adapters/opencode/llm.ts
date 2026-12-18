/**
 * opencode-go: основной LLM-провайдер по умолчанию (`LLM_PROVIDER` пусто или
 * `opencode-go`). Реализует `LlmPort` целиком — форматирование расшифровки и
 * план правки (specs/005-phone-stand/plan.md §2.3).
 *
 * Запрос — OpenAI-совместимый `POST
 * https://opencode.ai/inference/go/openai/v1/chat/completions` с ключом
 * `OPENCODE_GO_API_KEY` в заголовке `Authorization: Bearer …`, моделью
 * `OPENCODE_GO_MODEL` (по умолчанию `deepseek-v4.1-flash`) и необязательным
 * заголовком `x-opencode-session` из `OPENCODE_GO_SESSION`. Ключ и сессия не
 * попадают ни в URL, ни в тело, ни в логи.
 *
 * Правила деградации те же, что у Gemini-пути:
 * - 429/5xx — не больше одного повтора с jitter и только если после паузы и
 *   полного таймаута попытки ещё остаётся бюджет p95 (60 с на цикл);
 * - 4xx (включая 401/403), сетевая ошибка, таймаут, пустой/невалидный JSON и
 *   неприменимый план не повторяются и дают `PlanningError` с прежними
 *   причинами; глава не меняется;
 * - без `OPENCODE_GO_API_KEY` запрос не отправляется — сразу `PlanningError`
 *   с причиной `no-api-key`.
 *
 * Промпты и строгая проверка плана общие с Gemini (`llm-prompts.ts`,
 * `parseModelEditPlan`/`buildEditPlan`), поэтому возвращается тот же `EditPlan`
 * с `previewText` и `baseHash` приложения. `fetch` инъектируется: контракт
 * запроса, таймауты и деградация проверяются фейком без сети и токенов.
 */
import {
  EditPlanApplicationError,
  buildEditPlan,
  parseModelEditPlan,
} from "../../domain/edit-plan.js";
import { PlanningError, type PlanningFailureReason } from "../../domain/errors.js";
import type { EditPlan } from "../../domain/types.js";
import type { Logger } from "../../logging.js";
import type { LlmPort, PlanEditInput } from "../../ports/llm.js";
import {
  fetchWithTimeout,
  httpFailureForStatus,
  isRecord,
  readJsonPayload,
  type FetchLike,
} from "../http.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
  formatTranscriptUserPrompt,
  planEditUserPrompt,
} from "../llm-prompts.js";

/** OpenAI-совместимый эндпоинт opencode-go; ключ и сессия в него не входят. */
export const OPENCODE_GO_LLM_ENDPOINT =
  "https://opencode.ai/inference/go/openai/v1/chat/completions";

/** Модель по умолчанию; переопределяется `OPENCODE_GO_MODEL`. */
export const OPENCODE_GO_DEFAULT_MODEL = "deepseek-v4.1-flash";

/** Бюджет p95 цикла «update → ответ» (plan §7), общий для ASR и LLM. */
export const OPENCODE_LLM_P95_BUDGET_MS = 60_000;

/** Базовая пауза перед повтором; фактическая задержка — base…2·base (jitter). */
export const OPENCODE_LLM_RETRY_BASE_DELAY_MS = 250;

export interface OpenCodeLlmConfig {
  opencodeGoApiKey: string | undefined;
  /** `OPENCODE_GO_MODEL`, по умолчанию `deepseek-v4.1-flash`. */
  opencodeGoModel: string;
  /** `OPENCODE_GO_SESSION`; при пустом значении заголовок не отправляется. */
  opencodeGoSession?: string | undefined;
  /** `LLM_TIMEOUT_MS` (12 000 мс по умолчанию). */
  llmTimeoutMs: number;
}

export interface OpenCodeLlmAdapterDeps {
  config: OpenCodeLlmConfig;
  /** Инъекция `fetch`: в приложении — глобальный, в тестах — фейк. */
  fetch: FetchLike;
  logger: Logger;
  /** Цель p95; в тестах занижается, чтобы проверить отказ от повтора. */
  p95BudgetMs?: number;
  retryBaseDelayMs?: number;
  /** Источник jitter и часы: в тестах детерминированные. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Параметры одной HTTP-попытки opencode-go. */
export interface OpenCodeLlmRequestDeps {
  fetch: FetchLike;
  /** `OPENCODE_GO_API_KEY`; только в заголовке `Authorization`. */
  apiKey: string;
  model: string;
  /** `OPENCODE_GO_SESSION`; необязательный заголовок `x-opencode-session`. */
  session?: string | undefined;
  timeoutMs: number;
}

/**
 * Результат одной попытки opencode-go. `ok` — текст ответа; `retryable` —
 * 429/5xx; `fatal` — 4xx, сетевая ошибка, нечитаемый или пустой ответ;
 * `timeout` — провайдер не ответил за `LLM_TIMEOUT_MS`, повтора нет.
 */
export type OpenCodeAttempt =
  | { kind: "ok"; text: string }
  | { kind: "retryable"; status: number }
  | { kind: "fatal"; status: number | null; reason: string }
  | { kind: "timeout" };

/** Заголовки запроса: ключ и необязательная сессия не уходят в URL и тело. */
export function openCodeHeaders(deps: OpenCodeLlmRequestDeps): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${deps.apiKey}`,
  };
  if (deps.session !== undefined && deps.session.trim() !== "") {
    headers["x-opencode-session"] = deps.session;
  }
  return headers;
}

/** Тело запроса форматирования: system/user, без structured output. */
export function formatTranscriptBody(
  rawText: string,
  model: string,
): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: "system", content: FORMAT_TRANSCRIPT_SYSTEM_PROMPT },
      { role: "user", content: formatTranscriptUserPrompt(rawText) },
    ],
    temperature: 0.2,
  };
}

/** Тело запроса плана: JSON-режим, чтобы модель не вернула прозу. */
export function planEditBody(
  input: PlanEditInput,
  model: string,
): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: "system", content: PLAN_EDIT_SYSTEM_PROMPT },
      { role: "user", content: planEditUserPrompt(input) },
    ],
    response_format: { type: "json_object" },
    temperature: 0.1,
  };
}

/**
 * Достаёт текст из ответа chat/completions (`choices[0].message.content`):
 * строка или массив текстовых частей. Пустой или неразобираемый ответ
 * возвращает `null`: это сбой провайдера, а не пустая рукопись.
 */
export function extractOpenCodeText(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const first = choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    return null;
  }

  const content = first.message.content;
  if (typeof content === "string") {
    return content.trim() === "" ? null : content;
  }
  if (!Array.isArray(content)) {
    return null;
  }

  const texts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part.trim() !== "") {
        texts.push(part);
      }
      continue;
    }
    if (isRecord(part) && typeof part.text === "string" && part.text.trim() !== "") {
      texts.push(part.text);
    }
  }
  return texts.length === 0 ? null : texts.join("\n");
}

/** Одна попытка chat/completions; повтор и `PlanningError` — в адаптере. */
async function requestChatCompletion(
  body: Record<string, unknown>,
  deps: OpenCodeLlmRequestDeps,
): Promise<OpenCodeAttempt> {
  const outcome = await fetchWithTimeout(
    deps.fetch,
    OPENCODE_GO_LLM_ENDPOINT,
    {
      method: "POST",
      headers: openCodeHeaders(deps),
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
    return failure;
  }

  const parsed = await readJsonPayload(outcome.response);
  if (parsed.kind === "invalid") {
    return { kind: "fatal", status, reason: "invalid-json" };
  }
  const text = extractOpenCodeText(parsed.payload);
  if (text === null) {
    return { kind: "fatal", status, reason: "empty-response" };
  }
  return { kind: "ok", text };
}

/** Форматирование расшифровки: обычный текст в ответе. */
export function requestOpenCodeFormat(
  rawText: string,
  deps: OpenCodeLlmRequestDeps,
): Promise<OpenCodeAttempt> {
  return requestChatCompletion(formatTranscriptBody(rawText, deps.model), deps);
}

/** План правки: JSON в `choices[0].message.content`. */
export function requestOpenCodePlan(
  input: PlanEditInput,
  deps: OpenCodeLlmRequestDeps,
): Promise<OpenCodeAttempt> {
  return requestChatCompletion(planEditBody(input, deps.model), deps);
}

type LlmOperation = "format" | "plan";

/** Поля лога попытки: только метаданные, без текста, ключа и сессии. */
function attemptFields(
  operation: LlmOperation,
  model: string,
  attempt: Exclude<OpenCodeAttempt, { kind: "ok" }>,
  inputChars: number,
  elapsedMs: number,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    provider: "opencode-go",
    model,
    operation,
    status: attempt.kind,
    inputChars,
    elapsedMs,
  };
  if (attempt.kind === "retryable") {
    fields.httpStatus = attempt.status;
  }
  if (attempt.kind === "fatal") {
    fields.reason = attempt.reason;
    if (attempt.status !== null) {
      fields.httpStatus = attempt.status;
    }
  }
  return fields;
}

/** Сбой провайдера → причина `PlanningError`: текст ответа не влияет на тип. */
function planningReason(
  attempt: Exclude<OpenCodeAttempt, { kind: "ok" }>,
): PlanningFailureReason {
  if (attempt.kind === "timeout") {
    return "timeout";
  }
  if (attempt.kind === "fatal") {
    if (attempt.reason === "empty-response") {
      return "empty-response";
    }
    if (attempt.reason === "invalid-json") {
      return "invalid-json";
    }
  }
  return "provider-unavailable";
}

/** Причина отказа `parseModelEditPlan` в терминах домена. */
function parseFailureReason(
  kind: "empty" | "invalid-json" | "invalid-schema",
): PlanningFailureReason {
  if (kind === "empty") {
    return "empty-response";
  }
  return kind;
}

/** Поля лога области правки: только индекс или ничего. */
function scopeLogFields(input: PlanEditInput): Record<string, unknown> {
  return input.paragraphIndex === undefined
    ? {}
    : { paragraphIndex: input.paragraphIndex };
}

export function createOpenCodeLlmAdapter(deps: OpenCodeLlmAdapterDeps): LlmPort {
  const { config, logger } = deps;
  const fetchImpl = deps.fetch;
  const model =
    config.opencodeGoModel === ""
      ? OPENCODE_GO_DEFAULT_MODEL
      : config.opencodeGoModel;
  const p95BudgetMs = deps.p95BudgetMs ?? OPENCODE_LLM_P95_BUDGET_MS;
  const retryBaseDelayMs =
    deps.retryBaseDelayMs ?? OPENCODE_LLM_RETRY_BASE_DELAY_MS;
  const random = deps.random ?? (() => Math.random());
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());

  /**
   * Одна логическая попытка LLM с необязательным повтором. Возвращает текст
   * ответа, иначе бросает `PlanningError`; текст ответа в логи не попадает.
   */
  const requestWithRetry = async (
    operation: LlmOperation,
    inputChars: number,
    request: (requestDeps: OpenCodeLlmRequestDeps) => Promise<OpenCodeAttempt>,
    extraFields: Record<string, unknown> = {},
  ): Promise<string> => {
    if (config.opencodeGoApiKey === undefined) {
      logger.error("LLM: ключ opencode-go не задан, запрос не отправлен", {
        ...extraFields,
        provider: "opencode-go",
        model,
        operation,
        status: "skipped",
        reason: "no-api-key",
        inputChars,
      });
      throw new PlanningError("no-api-key");
    }

    const requestDeps: OpenCodeLlmRequestDeps = {
      fetch: fetchImpl,
      apiKey: config.opencodeGoApiKey,
      model,
      session: config.opencodeGoSession,
      timeoutMs: config.llmTimeoutMs,
    };
    const startedAt = now();
    let attempt = await request(requestDeps);

    // Временная ошибка: один повтор с jitter, только если остаётся бюджет.
    if (attempt.kind === "retryable") {
      const delayMs = retryBaseDelayMs + Math.floor(random() * retryBaseDelayMs);
      const elapsedMs = now() - startedAt;
      if (elapsedMs + delayMs + config.llmTimeoutMs <= p95BudgetMs) {
        logger.warn("LLM: временная ошибка opencode-go, один повтор", {
          ...extraFields,
          ...attemptFields(operation, model, attempt, inputChars, elapsedMs),
          status: "retry",
          delayMs,
        });
        await sleep(delayMs);
        attempt = await request(requestDeps);
      } else {
        logger.warn(
          "LLM: повтор opencode-go пропущен, бюджета p95 не хватает",
          {
            ...extraFields,
            ...attemptFields(operation, model, attempt, inputChars, elapsedMs),
            status: "retry-skipped",
            budgetMs: p95BudgetMs,
          },
        );
      }
    }

    if (attempt.kind === "ok") {
      logger.info("LLM: ответ opencode-go получен", {
        ...extraFields,
        provider: "opencode-go",
        model,
        operation,
        status: "ok",
        inputChars,
        responseChars: attempt.text.length,
        elapsedMs: now() - startedAt,
      });
      return attempt.text;
    }

    logger.error("LLM: opencode-go не дал ответ", {
      ...extraFields,
      ...attemptFields(operation, model, attempt, inputChars, now() - startedAt),
      status: attempt.kind,
    });
    throw new PlanningError(planningReason(attempt));
  };

  return {
    async formatTranscript(rawText: string): Promise<string> {
      const text = await requestWithRetry("format", rawText.length, (requestDeps) =>
        requestOpenCodeFormat(rawText, requestDeps),
      );
      const formatted = text.trim();
      if (formatted === "") {
        logger.error("LLM: пустое форматирование отклонено", {
          provider: "opencode-go",
          model,
          operation: "format",
          status: "empty",
          reason: "empty-response",
          inputChars: rawText.length,
        });
        throw new PlanningError("empty-response");
      }
      return formatted;
    },

    async planEdit(input: PlanEditInput): Promise<EditPlan> {
      const scopeFields = scopeLogFields(input);
      const text = await requestWithRetry(
        "plan",
        input.chapterText.length,
        (requestDeps) => requestOpenCodePlan(input, requestDeps),
        scopeFields,
      );

      const parsed = parseModelEditPlan(text);
      if (parsed.kind !== "ok") {
        logger.error("LLM: план правки отклонён, схема не пройдена", {
          ...scopeFields,
          provider: "opencode-go",
          model,
          operation: "plan",
          status: "invalid-plan",
          reason: parseFailureReason(parsed.kind),
          inputChars: input.chapterText.length,
        });
        throw new PlanningError(parseFailureReason(parsed.kind));
      }

      try {
        const plan = buildEditPlan({
          summary: parsed.plan.summary,
          operations: parsed.plan.operations,
          chapterText: input.chapterText,
          ...(input.paragraphIndex === undefined
            ? {}
            : { paragraphIndex: input.paragraphIndex }),
        });
        logger.info("LLM: план правки готов", {
          ...scopeFields,
          provider: "opencode-go",
          model,
          operation: "plan",
          status: "ok",
          inputChars: input.chapterText.length,
          operations: plan.operations.length,
          previewChars: plan.previewText.length,
        });
        return plan;
      } catch (error) {
        if (error instanceof EditPlanApplicationError) {
          const scopeViolation = error.reason === "scope-violation";
          logger.error("LLM: план правки не применим к главе", {
            ...scopeFields,
            provider: "opencode-go",
            model,
            operation: "plan",
            status: scopeViolation ? "scope-violation" : "inapplicable-plan",
            reason: error.reason,
            inputChars: input.chapterText.length,
          });
          throw new PlanningError(
            scopeViolation ? "scope-violation" : "inapplicable-plan",
          );
        }
        throw error;
      }
    },
  };
}
