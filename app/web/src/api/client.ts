/**
 * API-клиент мини-приложения (specs/003-tma/plan.md §5.2).
 *
 * Отправляет `X-Telegram-Init-Data` из адаптера, ограничивает запрос таймаутом
 * и разбирает конверт ошибки сервера в `ApiError { status, code, message }`.
 * На 401 уведомляет подписчиков: приложение переключается на экран
 * «Откройте из бота» и не делает дальше запросов к данным.
 *
 * Сеть не обязательна для тестов: `fetchImpl` и источник `initData`
 * инъектируются.
 */
import { getTelegramContext } from "../telegram/adapter";

export const INIT_DATA_HEADER = "X-Telegram-Init-Data";
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const DEFAULT_TIMEOUT_MS = 90_000;

export const NETWORK_ERROR_MESSAGE = "Нет соединения с сервером. Проверьте сеть.";
export const TIMEOUT_ERROR_MESSAGE = "Превышено время ожидания ответа.";
export const ABORTED_ERROR_MESSAGE = "Запрос отменён.";
export const INVALID_RESPONSE_MESSAGE = "Сервер вернул некорректный ответ.";
export const UNKNOWN_ERROR_MESSAGE = "Что-то пошло не так. Попробуйте ещё раз.";
export const UNAUTHORIZED_MESSAGE = "Откройте мини-приложение из бота.";

/** Конверт ошибки сервера: `{ error: { code, message } }`. */
export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}

/** Ошибка API с HTTP-статусом, машинным кодом и русским текстом. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type UnauthorizedHandler = (error: ApiError) => void;

const unauthorizedHandlers = new Set<UnauthorizedHandler>();

/**
 * Подписка на 401. Возвращает функцию отписки; обработчик не должен ломать
 * запрос, поэтому его исключение не пробрасывается.
 */
export function onUnauthorized(handler: UnauthorizedHandler): () => void {
  unauthorizedHandlers.add(handler);
  return () => {
    unauthorizedHandlers.delete(handler);
  };
}

export function notifyUnauthorized(error: ApiError): void {
  for (const handler of [...unauthorizedHandlers]) {
    try {
      handler(error);
    } catch {
      // Ошибка UI-обработчика не должна подменять исходную ошибку запроса.
    }
  }
}

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface ApiRequestOptions {
  method?: HttpMethod;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
}

/**
 * Опции запроса для модулей API экранов: сейчас только `AbortSignal`, который
 * передаёт TanStack Query при уходе с экрана. Общий тип, чтобы `books.ts` и
 * `chapters.ts` не дублировали форму и её не пришлось править в двух местах.
 */
export interface RequestOptions {
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  /** Тот же origin по умолчанию; в dev:web запросы проксирует Vite. */
  baseUrl?: string;
  timeoutMs?: number;
  getInitData?: () => string;
  fetchImpl?: typeof fetch;
}

const FALLBACK_MESSAGES: Readonly<Record<number, string>> = {
  400: "Некорректный запрос.",
  401: UNAUTHORIZED_MESSAGE,
  403: "Запрос отклонён.",
  404: "Не найдено.",
  409: "Запрос уже выполняется. Попробуйте ещё раз.",
  413: "Слишком большой запрос.",
  503: "Сервис временно недоступен.",
};

function fallbackMessage(status: number): string {
  return FALLBACK_MESSAGES[status] ?? UNKNOWN_ERROR_MESSAGE;
}

function parseEnvelope(text: string): ApiErrorEnvelope | null {
  try {
    const value: unknown = JSON.parse(text);
    if (
      typeof value === "object" &&
      value !== null &&
      "error" in value &&
      typeof value.error === "object" &&
      value.error !== null &&
      "code" in value.error &&
      "message" in value.error &&
      typeof value.error.code === "string" &&
      typeof value.error.message === "string"
    ) {
      return { error: { code: value.error.code, message: value.error.message } };
    }
    return null;
  } catch {
    return null;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  );
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly getInitData: () => string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.getInitData = options.getInitData ?? (() => getTelegramContext().initData);
    this.fetchImpl =
      options.fetchImpl ??
      ((input: RequestInfo | URL, init?: RequestInit) =>
        globalThis.fetch(input, init));
  }

  get<T>(path: string, options: Omit<ApiRequestOptions, "method" | "body"> = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: "GET" });
  }

  post<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "POST", body });
  }

  patch<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, "method" | "body"> = {},
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "PATCH", body });
  }

  delete<T>(path: string, options: Omit<ApiRequestOptions, "method" | "body"> = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: "DELETE" });
  }

  async request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let timedOut = false;
    let externallyAborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const externalSignal = options.signal;
    const handleExternalAbort = (): void => {
      externallyAborted = true;
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        externallyAborted = true;
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      [INIT_DATA_HEADER]: this.getInitData(),
      ...options.headers,
    };
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.resolveUrl(path), init);
    } catch (error) {
      if (timedOut) {
        throw new ApiError(0, "timeout", TIMEOUT_ERROR_MESSAGE);
      }
      if (externallyAborted || isAbortError(error)) {
        throw new ApiError(0, "aborted", ABORTED_ERROR_MESSAGE);
      }
      throw new ApiError(0, "network_error", NETWORK_ERROR_MESSAGE);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", handleExternalAbort);
    }

    return this.parseResponse<T>(response);
  }

  private async parseResponse<T>(response: Response): Promise<T> {
    let text = "";
    try {
      text = await response.text();
    } catch {
      if (!response.ok) {
        throw new ApiError(response.status, `http_${response.status}`, fallbackMessage(response.status));
      }
      throw new ApiError(response.status, "invalid_response", INVALID_RESPONSE_MESSAGE);
    }

    if (!response.ok) {
      const envelope = parseEnvelope(text);
      const error = new ApiError(
        response.status,
        envelope?.error.code ?? `http_${response.status}`,
        envelope?.error.message ?? fallbackMessage(response.status),
      );
      if (response.status === 401) {
        notifyUnauthorized(error);
      }
      throw error;
    }

    if (response.status === 204 || text === "") {
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(response.status, "invalid_response", INVALID_RESPONSE_MESSAGE);
    }
  }

  private resolveUrl(path: string): string {
    const suffix = path.startsWith("/") ? path : `/${path}`;
    return `${this.baseUrl}${suffix}`;
  }
}

/** Клиент по умолчанию: тот же origin и `initData` из адаптера. */
export const api = new ApiClient();
