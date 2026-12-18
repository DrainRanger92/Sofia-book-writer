import { describe, expect, it, vi } from "vitest";
import { ApiClient, IDEMPOTENCY_HEADER } from "./client";
import {
  EDITS_TEXT_PATH,
  EDIT_PARAGRAPH_INDEX_HEADER,
  createEditsApi,
} from "./edits";

const KEY = "11111111-1111-4111-8111-111111111111";

const PREVIEW = {
  editId: "22222222-2222-4222-8222-222222222222",
  chapterTitle: "Глава первая",
  summary: "Сокращает абзац.",
  fragment: { paragraphIndex: 1, before: "Второй абзац.", after: "Второй." },
};

const fakeResponse = (body: unknown, status = 201): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }) as Response;

function clientWith(response: Response): {
  api: ReturnType<typeof createEditsApi>;
  fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
} {
  const fetchMock = vi.fn<typeof fetch>(async () => response);
  const client = new ApiClient({
    getInitData: () => "init-data-value",
    fetchImpl: fetchMock,
  });
  return { api: createEditsApi(client), fetchMock };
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

describe("API правок: область абзаца в теле запроса", () => {
  it("без paragraphIndex тело и заголовки прежние", async () => {
    const { api, fetchMock } = clientWith(fakeResponse(PREVIEW));

    await expect(api.proposeText("сократи второй", KEY)).resolves.toEqual(PREVIEW);

    const request = requestOf(fetchMock);
    expect(request.url).toBe(EDITS_TEXT_PATH);
    expect(request.url).toBe("/api/edits/text");
    expect(request.init.method).toBe("POST");
    expect(request.init.body).toBe(
      JSON.stringify({ instruction: "сократи второй" }),
    );
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
    expect(request.headers.get(EDIT_PARAGRAPH_INDEX_HEADER)).toBeNull();
    expect(request.headers.get("X-Telegram-Init-Data")).toBe("init-data-value");
  });

  it("paragraphIndex добавляется в тело, включая 0, и не становится заголовком", async () => {
    for (const paragraphIndex of [0, 2]) {
      const { api, fetchMock } = clientWith(fakeResponse(PREVIEW));

      await api.proposeText("сократи абзац", KEY, { paragraphIndex });

      const request = requestOf(fetchMock);
      expect(JSON.parse(String(request.init.body))).toEqual({
        instruction: "сократи абзац",
        paragraphIndex,
      });
      expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
      expect(request.headers.get(EDIT_PARAGRAPH_INDEX_HEADER)).toBeNull();
      expect(EDIT_PARAGRAPH_INDEX_HEADER).toBe("X-Edit-Paragraph-Index");
    }
  });

  it("RequestOptions signal сохраняется при заданной области", async () => {
    const { api, fetchMock } = clientWith(fakeResponse(PREVIEW));
    const controller = new AbortController();

    await api.proposeText("сократи второй", KEY, {
      paragraphIndex: 1,
      signal: controller.signal,
    });

    const request = requestOf(fetchMock);
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(request.init.body))).toEqual({
      instruction: "сократи второй",
      paragraphIndex: 1,
    });
  });
});
