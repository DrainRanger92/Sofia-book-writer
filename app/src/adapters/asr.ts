/**
 * ASR-адаптер: Gemini Transcribe 1 с одним повтором и fallback на Groq Whisper
 * (specs/002-mvp/plan.md §5.2).
 *
 * Правила деградации:
 * - 429/5xx — один повтор с jitter, но только если после паузы и полного
 *   таймаута попытки ещё остаётся бюджет p95 (60 с на цикл);
 * - 4xx авторизации/валидации, сетевая ошибка и таймаут не повторяются:
 *   таймаут сразу уходит в fallback, иначе бюджет p95 превышается;
 * - fallback вызывается только при заданном `GROQ_API_KEY`; без ключа автор
 *   получает понятное сообщение, а аудио остаётся под TTL;
 * - если оба провайдера недоступны — `TranscriptionError`, глава не меняется.
 *
 * `fetch` инъектируется: контракт запроса, таймауты и деградация проверяются
 * фейком без сети и токенов. Логи содержат только модель, статус, длительность
 * и размер — без аудио, текста и ключей.
 */
import { TranscriptionError } from "../domain/errors.js";
import type { Logger } from "../logging.js";
import { ASR_LANGUAGE, type AsrPort, type TranscribeInput, type Transcript } from "../ports/asr.js";
import type { AsrAttempt, FetchLike } from "./asr-http.js";
import { requestGeminiAsr } from "./gemini/asr.js";
import { GROQ_ASR_MODEL, requestGroqAsr } from "./groq/asr.js";

/** Бюджет p95 цикла «update → ответ с расшифровкой» (plan §7). */
export const ASR_P95_BUDGET_MS = 60_000;

/** Базовая пауза перед повтором; фактическая задержка — base…2·base (jitter). */
export const ASR_RETRY_BASE_DELAY_MS = 250;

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

  const geminiRequest =
    geminiApiKey === undefined
      ? null
      : (input: TranscribeInput): Promise<AsrAttempt> =>
          requestGeminiAsr(input, {
            fetch: fetchImpl,
            apiKey: geminiApiKey,
            model: geminiModel,
            timeoutMs: config.asrTimeoutMs,
          });

  return {
    async transcribe(input: TranscribeInput): Promise<Transcript> {
      const startedAt = now();
      // Язык фиксирован планом: Gemini получает `language_codes: ['ru-RU']`.
      const normalizedInput: TranscribeInput = {
        ...input,
        language: input.language ?? ASR_LANGUAGE,
      };
      let geminiAttempt: AsrAttempt | null = null;

      if (geminiRequest === null) {
        logger.warn("ASR: ключ Gemini не задан, запрос не отправлен", {
          provider: "gemini",
          model: geminiModel,
          status: "skipped",
          reason: "no-api-key",
          durationSec: input.durationSec,
          sizeBytes: input.data.byteLength,
        });
      } else {
        geminiAttempt = await geminiRequest(normalizedInput);

        // Временная ошибка: один повтор с jitter, только если остаётся бюджет.
        if (geminiAttempt.kind === "retryable") {
          const delayMs =
            retryBaseDelayMs + Math.floor(random() * retryBaseDelayMs);
          const elapsedMs = now() - startedAt;
          if (elapsedMs + delayMs + config.asrTimeoutMs <= p95BudgetMs) {
            logger.warn("ASR: временная ошибка Gemini, один повтор", {
              ...attemptFields("gemini", geminiModel, geminiAttempt, input),
              status: "retry",
              delayMs,
              elapsedMs,
            });
            await sleep(delayMs);
            geminiAttempt = await geminiRequest(normalizedInput);
          } else {
            logger.warn("ASR: повтор Gemini пропущен, бюджета p95 не хватает", {
              ...attemptFields("gemini", geminiModel, geminiAttempt, input),
              status: "retry-skipped",
              elapsedMs,
              budgetMs: p95BudgetMs,
            });
          }
        }

        if (geminiAttempt.kind === "ok") {
          logger.info(
            "ASR: расшифровка получена",
            successFields("gemini", geminiAttempt.model, input, now() - startedAt),
          );
          return { text: geminiAttempt.text, model: geminiAttempt.model };
        }

        logger.warn("ASR: Gemini не дал расшифровку, перехожу к fallback", {
          ...attemptFields("gemini", geminiModel, geminiAttempt, input),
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
