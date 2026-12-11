/**
 * Общая часть HTTP-вызовов внешних провайдеров: инъекция `fetch`, таймаут и
 * классификация ответа (specs/002-mvp/plan.md §5.2–§5.3).
 *
 * Здесь нет ни одного сетевого импорта: `fetch` передаётся снаружи, поэтому
 * контракт запроса, таймаут и деградация проверяются фейком без сети и ключей.
 * Модуль используется ASR- и LLM-адаптерами Gemini.
 */

/** Инъекция `fetch`: в приложении — глобальный `fetch`, в тестах — запись вызовов. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type FetchOutcome =
  | { kind: "response"; response: Response }
  | { kind: "timeout" }
  | { kind: "network-error"; reason: string };

/**
 * `fetch` с жёстким таймаутом. Промис гонки завершает попытку даже если
 * `fetch` игнорирует `AbortSignal`, поэтому зависший провайдер не может
 * вывести ответ за бюджет p95.
 */
export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<FetchOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const timeoutOutcome = new Promise<FetchOutcome>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve({ kind: "timeout" }), {
      once: true,
    });
  });

  const request = (async (): Promise<FetchOutcome> => {
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      return { kind: "response", response };
    } catch (error) {
      if (timedOut) {
        return { kind: "timeout" };
      }
      return {
        kind: "network-error",
        reason: error instanceof Error ? error.name : "UnknownError",
      };
    }
  })();

  try {
    return await Promise.race([request, timeoutOutcome]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Временная (`retryable`) ошибка — 429/5xx: возможен один повтор, если остаётся
 * бюджет p95. Фатальная (`fatal`) — остальные не-2xx (авторизация, валидация,
 * неверный путь запроса): повтор не помогает и только съедает бюджет.
 * `null` — ответ успешный, его нужно разобрать как тело провайдера.
 */
export type HttpFailure =
  | { kind: "retryable"; status: number }
  | { kind: "fatal"; status: number; reason: string };

export function httpFailureForStatus(status: number): HttpFailure | null {
  if (status >= 200 && status < 300) {
    return null;
  }
  if (status === 429 || status >= 500) {
    return { kind: "retryable", status };
  }
  return { kind: "fatal", status, reason: `http-${status}` };
}

/** JSON-тело ответа; невалидный JSON — сбой без повтора. */
export async function readJsonPayload(
  response: Response,
): Promise<{ kind: "body"; payload: unknown } | { kind: "invalid" }> {
  try {
    return { kind: "body", payload: await response.json() };
  } catch {
    return { kind: "invalid" };
  }
}

/** Проверка формы JSON: провайдеры отвечают объектом, а не массивом/строкой. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
