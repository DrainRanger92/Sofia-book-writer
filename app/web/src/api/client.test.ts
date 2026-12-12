import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient,
  ApiError,
  INIT_DATA_HEADER,
  onUnauthorized,
  type ApiClientOptions,
} from "./client";

const fakeResponse = (body: string, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }) as Response;

const createClient = (
  fetchImpl: typeof fetch,
  options: Partial<ApiClientOptions> = {},
): ApiClient =>
  new ApiClient({
    getInitData: () => "init-data-value",
    fetchImpl,
    ...options,
  });

const requestOf = (
  mock: ReturnType<typeof vi.fn>,
  index = 0,
): { url: string; init: RequestInit } => {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error("запрос не выполнен");
  }
  return { url: String(call[0]), init: (call[1] ?? {}) as RequestInit };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("API-клиент: запрос и initData", () => {
  it("шлёт X-Telegram-Init-Data и разбирает JSON", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse('{"books":[],"activeBookId":null}'));
    const client = createClient(fetchMock);

    const data = await client.get<{ books: unknown[]; activeBookId: null }>("/api/books");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init } = requestOf(fetchMock);
    expect(url).toBe("/api/books");
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get(INIT_DATA_HEADER)).toBe("init-data-value");
    expect(data).toEqual({ books: [], activeBookId: null });
  });

  it("собирает URL из baseUrl без двойного слэша", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse("{}"));
    const client = createClient(fetchMock, { baseUrl: "https://example.test/" });

    await client.get("/api/session");

    expect(requestOf(fetchMock).url).toBe("https://example.test/api/session");
  });

  it("отправляет тело JSON с Content-Type", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse('{"id":"1"}', 201));
    const client = createClient(fetchMock);

    await client.post("/api/books", { title: "Моя книга" }, {
      headers: { "Idempotency-Key": "f0f0f0f0-0000-4000-8000-000000000000" },
    });

    const { init } = requestOf(fetchMock);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ title: "Моя книга" }));
    const headers = new Headers(init.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Idempotency-Key")).toBe("f0f0f0f0-0000-4000-8000-000000000000");
  });

  it("возвращает undefined на 204 без тела", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse("", 204));
    await expect(createClient(fetchMock).delete("/api/x")).resolves.toBeUndefined();
  });
});

describe("API-клиент: конверт ошибки", () => {
  it("превращает { error: { code, message } } в ApiError", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      fakeResponse('{"error":{"code":"not_found","message":"Не найдено."}}', 404),
    );

    const error = await createClient(fetchMock)
      .get("/api/books/missing")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "not_found", message: "Не найдено." });
  });

  it("не-JSON ответ даёт код http_<status> без технических деталей", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse("<html>oops</html>", 502));

    const error = (await createClient(fetchMock)
      .get("/api/books")
      .catch((caught: unknown) => caught)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(502);
    expect(error.code).toBe("http_502");
    expect(error.message).not.toContain("html");
  });

  it("200 с невалидным JSON даёт invalid_response", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => fakeResponse("not json"));

    await expect(createClient(fetchMock).get("/api/books")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("сеть недоступна даёт network_error", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });

    await expect(createClient(fetchMock).get("/api/books")).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });
  });
});

describe("API-клиент: таймаут и отмена", () => {
  it("прерывает запрос по таймауту", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );

    const request = createClient(fetchMock, { timeoutMs: 50 }).get("/api/books");
    const assertion = expect(request).rejects.toMatchObject({
      status: 0,
      code: "timeout",
      message: "Превышено время ожидания ответа.",
    });
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it("внешний AbortSignal отменяет запрос", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );

    const request = createClient(fetchMock).get("/api/books", { signal: controller.signal });
    controller.abort();

    await expect(request).rejects.toMatchObject({ status: 0, code: "aborted" });
  });
});

describe("API-клиент: 401 и экран «Откройте из бота»", () => {
  it("уведомляет подписчиков 401 и отписывает обработчик", async () => {
    const handler = vi.fn();
    const unsubscribe = onUnauthorized(handler);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      fakeResponse('{"error":{"code":"unauthorized","message":"Откройте мини-приложение из бота."}}', 401),
    );

    const error = (await createClient(fetchMock)
      .get("/api/books")
      .catch((caught: unknown) => caught)) as ApiError;

    expect(error).toMatchObject({ status: 401, code: "unauthorized" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(error);

    unsubscribe();
    await createClient(fetchMock).get("/api/books").catch(() => undefined);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
