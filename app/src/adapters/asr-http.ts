/**
 * Общая часть HTTP-вызовов ASR: таймаут и классификация ответа провайдера
 * (specs/002-mvp/plan.md §5.2).
 *
 * Общие примитивы (`fetch` с таймаутом, статусы, JSON-тело) живут в
 * `adapters/http.ts`, потому что те же правила использует LLM-адаптер. Здесь
 * остаётся только ASR-специфичное: исход попытки и текст расшифровки.
 *
 * Сетевых импортов нет: `fetch` передаётся снаружи, поэтому контракт запроса,
 * таймаут и деградация проверяются фейком без сети и ключей.
 */
import { httpFailureForStatus, readJsonPayload } from "./http.js";

export type { FetchLike, FetchOutcome } from "./http.js";
export { fetchWithTimeout, isRecord } from "./http.js";

/**
 * Результат одной попытки у провайдера.
 *
 * - `ok` — получен текст расшифровки;
 * - `retryable` — 429/5xx: возможен один повтор, если остаётся бюджет p95;
 * - `fatal` — 4xx авторизации/валидации, сетевая ошибка или нечитаемый ответ:
 *   повтор не помогает и только съедает бюджет;
 * - `timeout` — провайдер не ответил за `ASR_TIMEOUT_MS`: повтора нет, сразу
 *   fallback (иначе бюджет p95 превышается).
 */
export type AsrAttempt =
  | { kind: "ok"; text: string; model: string }
  | { kind: "retryable"; status: number }
  | { kind: "fatal"; status: number | null; reason: string }
  | { kind: "timeout" };

/**
 * Классификация HTTP-статуса: 429 и 5xx — временные (один повтор), остальные
 * не-2xx — фатальные (авторизация, валидация, неверный путь запроса).
 * `null` — ответ успешный, его нужно разобрать как тело провайдера.
 */
export function failureForStatus(status: number): AsrAttempt | null {
  return httpFailureForStatus(status);
}

/** JSON-тело ответа; невалидный JSON — фатальная ошибка без повтора. */
export async function readJsonBody(
  response: Response,
  status: number,
): Promise<{ kind: "body"; payload: unknown } | { kind: "invalid"; attempt: AsrAttempt }> {
  const parsed = await readJsonPayload(response);
  if (parsed.kind === "invalid") {
    return {
      kind: "invalid",
      attempt: { kind: "fatal", status, reason: "invalid-json" },
    };
  }
  return parsed;
}

/** Непустой текст без изменения содержимого: пустой ответ считается сбоем. */
export function transcriptText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.trim() === "" ? null : value;
}
