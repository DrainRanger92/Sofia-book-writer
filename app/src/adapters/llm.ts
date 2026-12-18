/**
 * Выбор LLM-провайдера и общие типы (specs/005-phone-stand/plan.md §2.3).
 *
 * По умолчанию (`LLM_PROVIDER` пусто или `opencode-go`) создаётся адаптер
 * opencode-go (`opencode/llm.ts`), Gemini не создаётся и не вызывается. Явный
 * `LLM_PROVIDER=gemini` сохраняет прежний Gemini-путь со всеми повторами и
 * поведением квоты T-034/T-035. Присутствие ключей само по себе провайдера не
 * переключает.
 *
 * Ниже — прежний Gemini-адаптер: один повтор 429/5xx с jitter и валидацией
 * ответа (specs/002-mvp/plan.md §5.3).
 *
 * Правила деградации:
 * - 429/5xx — один повтор с jitter, но только если после паузы и полного
 *   таймаута попытки ещё остаётся бюджет p95 (60 с на цикл);
 * - исчерпанная дневная квота Gemini — `429` с маркером
 *   `generate_content_free_tier_requests` или повторный `429` после
 *   единственного разрешённого повтора — даёт `PlanningError` с причиной
 *   `quota-exhausted`; новых попыток до сброса квоты нет, а `RESOURCE_EXHAUSTED`
 *   сам по себе не считается признаком квоты (это статус любого `429`);
 * - 4xx авторизации/валидации, сетевая ошибка и таймаут не повторяются:
 *   повтор только съедает бюджет;
 * - невалидный JSON, неверная схема, пустой ответ или неприменимый план —
 *   `PlanningError`: план не создаётся, глава не меняется;
 * - без `GEMINI_API_KEY` запрос не отправляется — сразу `PlanningError`.
 *
 * `fetch` инъектируется: контракт запроса, таймауты и деградация проверяются
 * фейком без сети и токенов. Логи содержат только модель, операцию, статус,
 * размеры и время — без текста главы, инструкции, расшифровки и ключа.
 */
import type { LlmProvider } from "../config.js";
import {
  EditPlanApplicationError,
  buildEditPlan,
  parseModelEditPlan,
} from "../domain/edit-plan.js";
import { PlanningError, type PlanningFailureReason } from "../domain/errors.js";
import type { EditPlan } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { LlmPort, PlanEditInput } from "../ports/llm.js";
import {
  GEMINI_LLM_DEFAULT_MODEL,
  requestGeminiFormat,
  requestGeminiPlan,
  type GeminiLlmDeps,
  type LlmAttempt,
} from "./gemini/llm.js";
import type { FetchLike } from "./http.js";
import {
  OPENCODE_GO_DEFAULT_MODEL,
  createOpenCodeLlmAdapter,
} from "./opencode/llm.js";

/** Бюджет p95 цикла «update → ответ» (plan §7), общий для ASR и LLM. */
export const LLM_P95_BUDGET_MS = 60_000;

/** Базовая пауза перед повтором; фактическая задержка — base…2·base (jitter). */
export const LLM_RETRY_BASE_DELAY_MS = 250;

/** Часть `Config`, которая нужна LLM-адаптеру: провайдер, модели, таймаут и ключи. */
export interface LlmConfig {
  /** `LLM_PROVIDER`; пусто или `opencode-go` — основной путь. */
  llmProvider?: LlmProvider | undefined;
  geminiApiKey: string | undefined;
  geminiLlmModel: string;
  opencodeGoApiKey?: string | undefined;
  opencodeGoModel?: string | undefined;
  opencodeGoSession?: string | undefined;
  llmTimeoutMs: number;
}

export interface LlmAdapterDeps {
  config: LlmConfig;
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

type LlmOperation = "format" | "plan";

/** Поля лога попытки: только метаданные, без текста и ключа. */
function attemptFields(
  operation: LlmOperation,
  model: string,
  attempt: Exclude<LlmAttempt, { kind: "ok" }>,
  inputChars: number,
  elapsedMs: number,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    provider: "gemini",
    model,
    operation,
    status: attempt.kind,
    inputChars,
    elapsedMs,
  };
  if (attempt.kind === "retryable" || attempt.kind === "quota-exhausted") {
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
  attempt: Exclude<LlmAttempt, { kind: "ok" }>,
): PlanningFailureReason {
  if (attempt.kind === "timeout") {
    return "timeout";
  }
  if (attempt.kind === "quota-exhausted") {
    return "quota-exhausted";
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

/** Явный `LLM_PROVIDER=gemini`: прежний Gemini-путь для совместимости. */
export function createGeminiLlmAdapter(deps: LlmAdapterDeps): LlmPort {
  const { config, logger } = deps;
  const fetchImpl = deps.fetch;
  const model =
    config.geminiLlmModel === "" ? GEMINI_LLM_DEFAULT_MODEL : config.geminiLlmModel;
  const p95BudgetMs = deps.p95BudgetMs ?? LLM_P95_BUDGET_MS;
  const retryBaseDelayMs = deps.retryBaseDelayMs ?? LLM_RETRY_BASE_DELAY_MS;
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
    request: (geminiDeps: GeminiLlmDeps) => Promise<LlmAttempt>,
    extraFields: Record<string, unknown> = {},
  ): Promise<string> => {
    if (config.geminiApiKey === undefined) {
      logger.error("LLM: ключ Gemini не задан, запрос не отправлен", {
        ...extraFields,
        provider: "gemini",
        model,
        operation,
        status: "skipped",
        reason: "no-api-key",
        inputChars,
      });
      throw new PlanningError("no-api-key");
    }

    const geminiDeps: GeminiLlmDeps = {
      fetch: fetchImpl,
      apiKey: config.geminiApiKey,
      model,
      timeoutMs: config.llmTimeoutMs,
    };
    const startedAt = now();
    let attempt = await request(geminiDeps);
    let retried = false;

    // Временная ошибка: один повтор с jitter, только если остаётся бюджет.
    if (attempt.kind === "retryable") {
      const delayMs = retryBaseDelayMs + Math.floor(random() * retryBaseDelayMs);
      const elapsedMs = now() - startedAt;
      if (elapsedMs + delayMs + config.llmTimeoutMs <= p95BudgetMs) {
        logger.warn("LLM: временная ошибка Gemini, один повтор", {
          ...extraFields,
          ...attemptFields(operation, model, attempt, inputChars, elapsedMs),
          status: "retry",
          delayMs,
        });
        await sleep(delayMs);
        retried = true;
        attempt = await request(geminiDeps);
      } else {
        logger.warn("LLM: повтор Gemini пропущен, бюджета p95 не хватает", {
          ...extraFields,
          ...attemptFields(operation, model, attempt, inputChars, elapsedMs),
          status: "retry-skipped",
          budgetMs: p95BudgetMs,
        });
      }
    }

    // Устойчивый 429 после единственного разрешённого повтора: в теле первого
    // ответа маркера квоты не было (иначе повтора не было бы), но повторный
    // 429 означает, что лимит не отпустил, — новых попыток до сброса нет.
    if (retried && attempt.kind === "retryable" && attempt.status === 429) {
      attempt = { kind: "quota-exhausted", status: attempt.status };
    }

    if (attempt.kind === "ok") {
      logger.info("LLM: ответ Gemini получен", {
        ...extraFields,
        provider: "gemini",
        model,
        operation,
        status: "ok",
        inputChars,
        responseChars: attempt.text.length,
        elapsedMs: now() - startedAt,
      });
      return attempt.text;
    }

    logger.error("LLM: Gemini не дал ответ", {
      ...extraFields,
      ...attemptFields(operation, model, attempt, inputChars, now() - startedAt),
      status: attempt.kind,
    });
    throw new PlanningError(planningReason(attempt));
  };

  return {
    async formatTranscript(rawText: string): Promise<string> {
      const text = await requestWithRetry("format", rawText.length, (geminiDeps) =>
        requestGeminiFormat(rawText, geminiDeps),
      );
      const formatted = text.trim();
      if (formatted === "") {
        logger.error("LLM: пустое форматирование отклонено", {
          provider: "gemini",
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
        (geminiDeps) => requestGeminiPlan(input, geminiDeps),
        scopeFields,
      );

      const parsed = parseModelEditPlan(text);
      if (parsed.kind !== "ok") {
        logger.error("LLM: план правки отклонён, схема не пройдена", {
          ...scopeFields,
          provider: "gemini",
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
          provider: "gemini",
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
            provider: "gemini",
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

/**
 * Единая точка выбора LLM-провайдера: по умолчанию opencode-go, Gemini — только
 * для явного `LLM_PROVIDER=gemini`.
 */
export function createLlmAdapter(deps: LlmAdapterDeps): LlmPort {
  const provider = deps.config.llmProvider ?? "opencode-go";
  if (provider === "gemini") {
    return createGeminiLlmAdapter(deps);
  }
  return createOpenCodeLlmAdapter({
    config: {
      opencodeGoApiKey: deps.config.opencodeGoApiKey,
      opencodeGoModel:
        deps.config.opencodeGoModel ?? OPENCODE_GO_DEFAULT_MODEL,
      opencodeGoSession: deps.config.opencodeGoSession,
      llmTimeoutMs: deps.config.llmTimeoutMs,
    },
    fetch: deps.fetch,
    logger: deps.logger,
    ...(deps.p95BudgetMs === undefined ? {} : { p95BudgetMs: deps.p95BudgetMs }),
    ...(deps.retryBaseDelayMs === undefined
      ? {}
      : { retryBaseDelayMs: deps.retryBaseDelayMs }),
    ...(deps.random === undefined ? {} : { random: deps.random }),
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
}
