/**
 * ASR-адаптер: Gemini Transcribe 1 с одной резервной формой и fallback на Groq
 * Whisper (specs/002-mvp/plan.md §5.2).
 *
 * Правила деградации:
 * - `HTTP 200` от `/v1beta/interactions`, в котором не разобрана ни одна
 *   известная форма ответа, даёт одну резервную попытку
 *   `models/{model}:generateContent` с тем же аудио (T-020); это не второй
 *   провайдер и не второй повтор;
 * - 429/5xx — один повтор с jitter на всю операцию Gemini (а не по одному на
 *   каждую форму), и только если после паузы и полного таймаута попытки ещё
 *   остаётся бюджет p95 (60 с на цикл);
 * - 4xx авторизации/валидации, сетевая ошибка и таймаут не повторяются:
 *   таймаут сразу уходит в fallback, иначе бюджет p95 превышается;
 * - fallback вызывается только при заданном `GROQ_API_KEY`; без ключа автор
 *   получает понятное сообщение, а аудио остаётся под TTL;
 * - если оба провайдера недоступны — `TranscriptionError`, глава не меняется.
 *
 * `fetch` инъектируется: контракт запроса, таймауты и деградация проверяются
 * фейком без сети и токенов. Логи содержат только провайдера, модель, форму
 * ответа, статус, длительность и размер — без аудио, текста и ключей.
 */
import { TranscriptionError } from "../domain/errors.js";
import type { Logger } from "../logging.js";
import { ASR_LANGUAGE, type AsrPort, type TranscribeInput, type Transcript } from "../ports/asr.js";
import type { AsrAttempt, FetchLike } from "./asr-http.js";
import {
  GEMINI_UNPARSED_RESPONSE_REASON,
  requestGeminiAsr,
  requestGeminiGenerateContent,
  type GeminiAsrDeps,
} from "./gemini/asr.js";
import { GROQ_ASR_MODEL, requestGroqAsr } from "./groq/asr.js";

/** Бюджет p95 цикла «update → ответ с расшифровкой» (plan §7). */
export const ASR_P95_BUDGET_MS = 60_000;

/** Базовая пауза перед повтором; фактическая задержка — base…2·base (jitter). */
export const ASR_RETRY_BASE_DELAY_MS = 250;

/**
 * Сколько раз на всю операцию Gemini разрешён повтор 429/5xx. Резервная форма
 * `generateContent` входит в ту же операцию и отдельного повтора не получает.
 */
export const GEMINI_MAX_RETRIES_PER_OPERATION = 1;

/** Форма запроса Gemini: основной контракт и резервный (T-020). */
type GeminiForm = "interactions" | "generateContent";

/** Часть `Config`, которая нужна ASR-адаптеру: модели, таймаут и ключи из env. */
export interface AsrConfig {
  geminiApiKey: string | undefined;
  geminiAsrModel: string;
  asrTimeoutMs: number;
  groqApiKey: string | undefined;
}

export interface AsrAdapterDeps {
  config: AsrConfig;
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

/**
 * `HTTP 200`, но текста нет ни в одной известной форме: именно этот исход
 * разрешает резервную форму `generateContent` (сбой 4xx/таймаут — нет).
 */
function isUnparsedGeminiResponse(
  attempt: AsrAttempt,
): attempt is Exclude<AsrAttempt, { kind: "ok" }> {
  return (
    attempt.kind === "fatal" &&
    attempt.status === 200 &&
    attempt.reason === GEMINI_UNPARSED_RESPONSE_REASON
  );
}

/** Поля лога попытки: только метаданные, без аудио, текста и ключа. */
function attemptFields(
  provider: "gemini" | "groq",
  model: string,
  attempt: Exclude<AsrAttempt, { kind: "ok" }>,
  input: TranscribeInput,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    provider,
    model,
    status: attempt.kind,
    durationSec: input.durationSec,
    sizeBytes: input.data.byteLength,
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

/** Поля лога успеха: модель, статус, длительность аудио и размер. */
function successFields(
  provider: "gemini" | "groq",
  model: string,
  input: TranscribeInput,
  elapsedMs: number,
): Record<string, unknown> {
  return {
    provider,
    model,
    status: "ok",
    durationSec: input.durationSec,
    sizeBytes: input.data.byteLength,
    elapsedMs,
  };
}

export function createAsrAdapter(deps: AsrAdapterDeps): AsrPort {
  const { config, logger } = deps;
  const fetchImpl = deps.fetch;
  const p95BudgetMs = deps.p95BudgetMs ?? ASR_P95_BUDGET_MS;
  const retryBaseDelayMs = deps.retryBaseDelayMs ?? ASR_RETRY_BASE_DELAY_MS;
  const random = deps.random ?? (() => Math.random());
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());

  const geminiModel = config.geminiAsrModel;
  const geminiApiKey = config.geminiApiKey;
  const groqApiKey = config.groqApiKey;

  // Обе формы Gemini используют один ключ, модель и таймаут.
  const geminiDeps: GeminiAsrDeps | null =
    geminiApiKey === undefined
      ? null
      : {
          fetch: fetchImpl,
          apiKey: geminiApiKey,
          model: geminiModel,
          timeoutMs: config.asrTimeoutMs,
        };
  const geminiRequests: Record<
    GeminiForm,
    (input: TranscribeInput) => Promise<AsrAttempt>
  > | null =
    geminiDeps === null
      ? null
      : {
          interactions: (input) => requestGeminiAsr(input, geminiDeps),
          generateContent: (input) =>
            requestGeminiGenerateContent(input, geminiDeps),
        };

  return {
    async transcribe(input: TranscribeInput): Promise<Transcript> {
      const startedAt = now();
      // Язык фиксирован планом: Gemini получает `language_codes: ['ru-RU']`.
      const normalizedInput: TranscribeInput = {
        ...input,
        language: input.language ?? ASR_LANGUAGE,
      };
      let geminiForm: GeminiForm = "interactions";
      let geminiAttempt: AsrAttempt | null = null;

      /**
       * Одна попытка формы плюс не более одного повтора 429/5xx на всю
       * операцию Gemini: счётчик общий, поэтому резервная форма не получает
       * собственный повтор.
       */
      let retriesUsed = 0;
      const attemptGemini = async (
        form: GeminiForm,
        request: (attemptInput: TranscribeInput) => Promise<AsrAttempt>,
      ): Promise<AsrAttempt> => {
        let attempt = await request(normalizedInput);
        if (attempt.kind !== "retryable") {
          return attempt;
        }
        if (retriesUsed >= GEMINI_MAX_RETRIES_PER_OPERATION) {
          return attempt;
        }

        const delayMs =
          retryBaseDelayMs + Math.floor(random() * retryBaseDelayMs);
        const elapsedMs = now() - startedAt;
        if (elapsedMs + delayMs + config.asrTimeoutMs > p95BudgetMs) {
          logger.warn("ASR: повтор Gemini пропущен, бюджета p95 не хватает", {
            ...attemptFields("gemini", geminiModel, attempt, input),
            form,
            status: "retry-skipped",
            elapsedMs,
            budgetMs: p95BudgetMs,
          });
          return attempt;
        }

        retriesUsed += 1;
        logger.warn("ASR: временная ошибка Gemini, один повтор", {
          ...attemptFields("gemini", geminiModel, attempt, input),
          form,
          status: "retry",
          delayMs,
          elapsedMs,
        });
        await sleep(delayMs);
        return request(normalizedInput);
      };

      if (geminiRequests === null) {
        logger.warn("ASR: ключ Gemini не задан, запрос не отправлен", {
          provider: "gemini",
          model: geminiModel,
          status: "skipped",
          reason: "no-api-key",
          durationSec: input.durationSec,
          sizeBytes: input.data.byteLength,
        });
      } else {
        geminiAttempt = await attemptGemini(
          "interactions",
          geminiRequests.interactions,
        );

        // HTTP 200 без текста: одна резервная форма в остатке бюджета p95.
        if (isUnparsedGeminiResponse(geminiAttempt)) {
          const elapsedMs = now() - startedAt;
          if (elapsedMs + config.asrTimeoutMs <= p95BudgetMs) {
            geminiForm = "generateContent";
            logger.warn(
              "ASR: ответ interactions не разобран, резервная форма generateContent",
              {
                ...attemptFields("gemini", geminiModel, geminiAttempt, input),
                form: "interactions",
                status: "form-fallback",
                nextForm: "generateContent",
                elapsedMs,
              },
            );
            geminiAttempt = await attemptGemini(
              "generateContent",
              geminiRequests.generateContent,
            );
          } else {
            logger.warn(
              "ASR: резервная форма Gemini пропущена, бюджета p95 не хватает",
              {
                ...attemptFields("gemini", geminiModel, geminiAttempt, input),
                form: "interactions",
                status: "form-fallback-skipped",
                elapsedMs,
                budgetMs: p95BudgetMs,
              },
            );
          }
        }

        if (geminiAttempt.kind === "ok") {
          logger.info("ASR: расшифровка получена", {
            ...successFields(
              "gemini",
              geminiAttempt.model,
              input,
              now() - startedAt,
            ),
            form: geminiForm,
          });
          return { text: geminiAttempt.text, model: geminiAttempt.model };
        }

        logger.warn("ASR: Gemini не дал расшифровку, перехожу к fallback", {
          ...attemptFields("gemini", geminiModel, geminiAttempt, input),
          form: geminiForm,
          elapsedMs: now() - startedAt,
        });
      }

      // Fallback отключён без ключа: сообщение автору, аудио остаётся под TTL.
      if (groqApiKey === undefined) {
        logger.error("ASR: fallback Groq отключён, нет GROQ_API_KEY", {
          provider: "gemini",
          model: geminiModel,
          status: "fallback-disabled",
          reason: "no-api-key",
          durationSec: input.durationSec,
          sizeBytes: input.data.byteLength,
          elapsedMs: now() - startedAt,
        });
        throw new TranscriptionError("gemini-unavailable");
      }

      const groqAttempt = await requestGroqAsr(normalizedInput, {
        fetch: fetchImpl,
        apiKey: groqApiKey,
        timeoutMs: config.asrTimeoutMs,
      });
      if (groqAttempt.kind === "ok") {
        logger.info(
          "ASR: расшифровка получена от fallback Groq",
          successFields("groq", groqAttempt.model, input, now() - startedAt),
        );
        return { text: groqAttempt.text, model: groqAttempt.model };
      }

      logger.error("ASR: оба провайдера недоступны", {
        ...attemptFields("groq", GROQ_ASR_MODEL, groqAttempt, input),
        elapsedMs: now() - startedAt,
      });
      throw new TranscriptionError("providers-unavailable");
    },
  };
}
