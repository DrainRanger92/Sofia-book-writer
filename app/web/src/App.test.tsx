import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ApiClient, ApiError, notifyUnauthorized } from "./api/client";
import type { TelegramContext } from "./telegram/adapter";
import { LAMP_STORAGE_KEY } from "./theme/lamp";
import { sessionInfoBody } from "./test/session";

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

const requestUrl = (call: readonly unknown[] | undefined): string =>
  String(call?.[0] ?? "");

describe("App: корень приложения", () => {
  it("открывает «Оглавление», запрашивает сессию, показывает шапку и переключает лампу без сети", async () => {
    window.history.replaceState({}, "", "/toc");
    const telegram = fakeContext(TEST_INIT_DATA);
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/session") {
        return fakeResponse(sessionInfoBody());
      }
      return fakeResponse('{"books":[],"activeBookId":null}');
    });
    render(
      <App telegram={telegram} client={createClient(fetchMock, TEST_INIT_DATA)} />,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(telegram.ready).toHaveBeenCalledTimes(1);
    expect(telegram.expand).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map(requestUrl).sort();
    expect(urls).toEqual(["/api/books", "/api/session"]);

    // Шапка берёт название активной книги из ответа сессии.
    expect(await screen.findByText("Тихая книга")).toHaveClass(
      "tma-header__book",
    );
    const menuButton = screen.getByRole("button", {
      name: "Открыть меню блокнота",
    });
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    const lamp = screen.getByRole("button", {
      name: "Переключить свет лампы",
    });
    expect(lamp).toHaveTextContent("Лампа");
    expect(lamp).toHaveAttribute("aria-pressed", "true");

    // Переключение лампы локальное: data-lamp меняется, сеть не вызывается.
    fireEvent.click(lamp);
    expect(lamp).toHaveAttribute("aria-pressed", "false");
    expect(document.documentElement).toHaveAttribute("data-lamp", "daylight");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("daylight");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // initData не попадает в разметку.
    expect(document.documentElement.outerHTML).not.toContain(TEST_INIT_DATA);

    act(() => {
      notifyUnauthorized(
        new ApiError(401, "unauthorized", "Откройте мини-приложение из бота."),
      );
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Открыть меню блокнота" }),
    ).toBeNull();
  });

  it("при ошибке сессии показывает фолбэк «София» и не ломает экран", async () => {
    window.history.replaceState({}, "", "/toc");
    const telegram = fakeContext(TEST_INIT_DATA);
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/session") {
        return fakeResponse(
          '{"error":{"code":"internal_error","message":"Сервер временно недоступен."}}',
          500,
        );
      }
      return fakeResponse('{"books":[],"activeBookId":null}');
    });
    render(
      <App telegram={telegram} client={createClient(fetchMock, TEST_INIT_DATA)} />,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("София")).toHaveClass("tma-header__book");
    expect(screen.getByRole("button", { name: "Открыть меню блокнота" })).toBeInTheDocument();
  });

  it("без initData не запрашивает данные и сразу просит открыть из бота", async () => {
    window.history.replaceState({}, "", "/toc");
    const telegram = fakeContext("");
    const fetchMock = vi.fn<typeof fetch>();

    render(<App telegram={telegram} client={createClient(fetchMock, "")} />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
