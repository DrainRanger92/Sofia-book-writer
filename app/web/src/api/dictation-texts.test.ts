/**
 * Контракт веб-клиента черновиков (009/T-013): серверный поиск `q`,
 * переименование `PATCH` и ключи кэша с префиксной инвалидацией.
 */
import { describe, expect, it, vi } from "vitest";
import type { DictationTextDetailResponse } from "@contracts";
import { ApiClient, IDEMPOTENCY_HEADER } from "./client";
import { createAppQueryClient } from "./query";
import {
  createDictationTextsApi,
  dictationTextsListQueryKey,
  dictationTextsQueryKey,
} from "./dictation-texts";

const TEXT_ID = "11111111-1111-4111-8111-111111111111";

const fakeResponse = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  }) as Response;

function clientWith(response: Response): {
  api: ReturnType<typeof createDictationTextsApi>;
  fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
} {
  const fetchMock = vi.fn<typeof fetch>(async () => response);
  const client = new ApiClient({
    getInitData: () => "init-data-value",
    timeoutMs: 500,
    fetchImpl: fetchMock,
  });
  return { api: createDictationTextsApi(client), fetchMock };
}

function requestOf(
  mock: ReturnType<typeof vi.fn<typeof fetch>>,
  index = 0,
): { url: string; init: RequestInit; headers: Headers } {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error("запрос не выполнен");
  }
  const init = (call[1] ?? {}) as RequestInit;
  return { url: String(call[0]), init, headers: new Headers(init.headers) };
}

describe("API черновиков: список с поиском и переименование", () => {
  it("list без q запрашивает весь список", async () => {
    const body = { items: [] };
    const { api, fetchMock } = clientWith(fakeResponse(body));

    await expect(api.list()).resolves.toEqual(body);

    const request = requestOf(fetchMock);
    expect(request.url).toBe("/api/dictation/texts");
    expect(request.init.method).toBe("GET");
  });

  it("list({ q }) кодирует поисковый запрос в query и передаёт сигнал отмены", async () => {
    const body = { items: [] };
    const { api, fetchMock } = clientWith(fakeResponse(body));
    const controller = new AbortController();

    await api.list({ q: "Море и берег", signal: controller.signal });

    const request = requestOf(fetchMock);
    expect(request.url).toBe(
      `/api/dictation/texts?q=${encodeURIComponent("Море и берег")}`,
    );
    expect(request.url).toContain("%D0%9C%D0%BE%D1%80%D0%B5");
    expect(request.url).not.toContain(" ");
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("list с пустым q не добавляет пустой параметр", async () => {
    const { api, fetchMock } = clientWith(fakeResponse({ items: [] }));

    await api.list({ q: "" });

    expect(requestOf(fetchMock).url).toBe("/api/dictation/texts");
  });

  it("rename вызывает PATCH /api/dictation/texts/:textId с { title } без ключа", async () => {
    const detail: DictationTextDetailResponse = {
      text: {
        id: TEXT_ID,
        title: "Новое название",
        state: "unconfirmed",
        formatStatus: "idle",
        rawText: "Текст.",
        formattedText: null,
        target: null,
        createdAt: "2026-02-14T10:00:00.000Z",
        updatedAt: "2026-02-14T10:05:00.000Z",
      },
    };
    const { api, fetchMock } = clientWith(fakeResponse(detail));

    await expect(api.rename(TEXT_ID, "Новое название")).resolves.toEqual(detail);

    const request = requestOf(fetchMock);
    expect(request.url).toBe(`/api/dictation/texts/${TEXT_ID}`);
    expect(request.init.method).toBe("PATCH");
    expect(JSON.parse(request.init.body as string)).toEqual({
      title: "Новое название",
    });
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(request.headers.get("Content-Type")).toBe("application/json");
  });

  it("rename(null) очищает название и типизируется контрактом title: string | null", async () => {
    const detail: DictationTextDetailResponse = {
      text: {
        id: TEXT_ID,
        title: null,
        state: "draft",
        formatStatus: "idle",
        rawText: "Текст.",
        formattedText: null,
        target: null,
        createdAt: "2026-02-14T10:00:00.000Z",
        updatedAt: "2026-02-14T10:05:00.000Z",
      },
    };
    const { api, fetchMock } = clientWith(fakeResponse(detail));

    const response = await api.rename(TEXT_ID, null);

    expect(response.text.title).toBeNull();
    const request = requestOf(fetchMock);
    expect(JSON.parse(request.init.body as string)).toEqual({ title: null });
  });

  it("ключи списка учитывают q, а инвалидация идёт по префиксу", () => {
    expect(dictationTextsQueryKey).toEqual(["dictation-texts"]);
    expect(dictationTextsListQueryKey("")).toEqual(["dictation-texts", ""]);
    expect(dictationTextsListQueryKey("море")).toEqual([
      "dictation-texts",
      "море",
    ]);

    const queryClient = createAppQueryClient();
    queryClient.setQueryData(["dictation-texts"], { items: [] });
    queryClient.setQueryData(dictationTextsListQueryKey(""), { items: [] });
    queryClient.setQueryData(dictationTextsListQueryKey("море"), { items: [] });
    queryClient.setQueryData(["dictation-text", TEXT_ID], { text: null });

    void queryClient.invalidateQueries({ queryKey: dictationTextsQueryKey });

    expect(
      queryClient.getQueryState(["dictation-texts"])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(dictationTextsListQueryKey(""))?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(dictationTextsListQueryKey("море"))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(["dictation-text", TEXT_ID])?.isInvalidated,
    ).not.toBe(true);
  });
});
