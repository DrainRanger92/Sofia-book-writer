import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ApiClient, ApiError, notifyUnauthorized } from "./api/client";
import type { TelegramContext } from "./telegram/adapter";

const TEST_INIT_DATA = "test-init-data";

const fakeContext = (initData: string): TelegramContext => ({
  initData,
  colorScheme: "light",
  themeParams: {},
  safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
  ready: vi.fn(),
  expand: vi.fn(),
  showBackButton: vi.fn(),
  onBackButton: () => () => undefined,
  openBot: vi.fn(),
  close: vi.fn(),
});

const fakeResponse = (body: string, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }) as Response;

const createClient = (fetchImpl: typeof fetch, initData: string): ApiClient =>
  new ApiClient({ getInitData: () => initData, fetchImpl });

describe("App: корень приложения", () => {
  it("открывает книги, отмечает готовность WebApp и показывает экран 401", async () => {
    const telegram = fakeContext(TEST_INIT_DATA);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      fakeResponse('{"books":[],"activeBookId":null}'),
    );
    render(
      <App telegram={telegram} client={createClient(fetchMock, TEST_INIT_DATA)} />,
    );

    expect(await screen.findByRole("heading", { level: 1, name: "Книги" })).toBeInTheDocument();
    expect(telegram.ready).toHaveBeenCalledTimes(1);
    expect(telegram.expand).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      notifyUnauthorized(
        new ApiError(401, "unauthorized", "Откройте мини-приложение из бота."),
      );
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
  });

  it("без initData не запрашивает данные и сразу просит открыть из бота", async () => {
    const telegram = fakeContext("");
    const fetchMock = vi.fn<typeof fetch>();

    render(<App telegram={telegram} client={createClient(fetchMock, "")} />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
