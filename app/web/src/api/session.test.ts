import { describe, expect, it, vi } from "vitest";
import { ApiClient, INIT_DATA_HEADER } from "./client";
import {
  createSessionApi,
  parseSessionInfo,
  SESSION_PATH,
} from "./session";
import { jsonResponse, TEST_INIT_DATA } from "../test/fakes";
import { TEST_SESSION_INFO, TEST_SESSION_RESPONSE } from "../test/session";

const createClient = (fetchImpl: typeof fetch): ApiClient =>
  new ApiClient({ getInitData: () => TEST_INIT_DATA, fetchImpl });

describe("API сессии: GET /api/session", () => {
  it("info() разбирает активные книгу/главу и botUsername без ownerId и initData", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        ...TEST_SESSION_RESPONSE,
        ownerId: "00000000-0000-4000-8000-000000000001",
        initData: "owner-init-data",
      }),
    );
    const api = createSessionApi(createClient(fetchMock));

    const info = await api.info();

    expect(info).toEqual(TEST_SESSION_INFO);
    expect(Object.keys(info).sort()).toEqual([
      "activeBook",
      "activeChapter",
      "botUsername",
    ]);
    expect(Object.keys(info.activeBook ?? {}).sort()).toEqual(["id", "title"]);
    expect(Object.keys(info.activeChapter ?? {}).sort()).toEqual([
      "id",
      "position",
      "title",
    ]);
    expect(JSON.stringify(info)).not.toContain("ownerId");
    expect(JSON.stringify(info)).not.toContain("initData");
    expect(JSON.stringify(info)).not.toContain("owner-init-data");

    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(input)).toBe(SESSION_PATH);
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
  });

  it("сохраняет прежний botUsername() и не падает на отсутствующих полях", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ botUsername: "  sofia_bot  ", activeBook: null }),
    );
    const api = createSessionApi(createClient(fetchMock));

    expect(await api.botUsername()).toBe("sofia_bot");
    expect(await api.info()).toEqual({
      activeBook: null,
      activeChapter: null,
      botUsername: "sofia_bot",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("parseSessionInfo отбрасывает неполные объекты и необвалидный position", () => {
    expect(parseSessionInfo(null)).toEqual({
      activeBook: null,
      activeChapter: null,
      botUsername: null,
    });
    expect(
      parseSessionInfo({
        activeBook: { id: "book-1", title: "  " },
        activeChapter: { id: "chapter-1", title: "Глава", position: "0" },
        botUsername: 42,
      }),
    ).toEqual({ activeBook: null, activeChapter: null, botUsername: null });
    expect(
      parseSessionInfo({
        activeBook: { id: "book-1", title: "Книга", extra: "не выводится" },
        activeChapter: { id: "chapter-1", title: "Глава", position: 2 },
        botUsername: "bot",
      }),
    ).toEqual({
      activeBook: { id: "book-1", title: "Книга" },
      activeChapter: { id: "chapter-1", title: "Глава", position: 2 },
      botUsername: "bot",
    });
  });
});
