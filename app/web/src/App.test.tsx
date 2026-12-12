import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ApiError, notifyUnauthorized } from "./api/client";
import type { TelegramContext } from "./telegram/adapter";

const fakeContext = (): TelegramContext => ({
  initData: "",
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

describe("App: корень приложения", () => {
  it("открывает книги, отмечает готовность WebApp и показывает экран 401", async () => {
    const telegram = fakeContext();
    render(<App telegram={telegram} />);

    expect(await screen.findByRole("heading", { level: 1, name: "Книги" })).toBeInTheDocument();
    expect(telegram.ready).toHaveBeenCalledTimes(1);
    expect(telegram.expand).toHaveBeenCalledTimes(1);

    act(() => {
      notifyUnauthorized(
        new ApiError(401, "unauthorized", "Откройте мини-приложение из бота."),
      );
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
  });
});
