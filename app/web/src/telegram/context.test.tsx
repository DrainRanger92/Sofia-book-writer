import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTelegramContext, type TelegramContext } from "./adapter";
import { TelegramProvider, useTelegram } from "./context";

const fakeContext = (overrides: Partial<TelegramContext> = {}): TelegramContext => ({
  initData: "init-data-from-test",
  colorScheme: "dark",
  themeParams: { bg_color: "#101010" },
  safeArea: { top: 1, right: 2, bottom: 3, left: 4 },
  ready: () => undefined,
  expand: () => undefined,
  showBackButton: () => undefined,
  onBackButton: () => () => undefined,
  openBot: () => undefined,
  close: () => undefined,
  ...overrides,
});

function Probe(): ReactNode {
  const telegram = useTelegram();
  return (
    <span data-testid="init-data">{telegram.initData}</span>
  );
}

describe("TelegramProvider", () => {
  it("отдаёт экранам initData из адаптера и применяет тему", () => {
    render(
      <TelegramProvider context={fakeContext()}>
        <Probe />
      </TelegramProvider>,
    );

    expect(screen.getByTestId("init-data")).toHaveTextContent("init-data-from-test");
    expect(document.documentElement.dataset["theme"]).toBe("dark");
  });

  it("переключает палитру на светлую", () => {
    render(
      <TelegramProvider context={fakeContext({ colorScheme: "light", initData: "" })}>
        <Probe />
      </TelegramProvider>,
    );

    expect(document.documentElement.dataset["theme"]).toBe("light");
    expect(screen.getByTestId("init-data")).toHaveTextContent("");
  });
});

describe("TelegramProvider: тема и safe-area", () => {
  it("применяет light/dark из themeParams к data-theme и meta theme-color", () => {
    document.head.innerHTML = '<meta name="theme-color" content="#f6f5f2" />';
    const meta = document.querySelector('meta[name="theme-color"]');

    const dark = createTelegramContext({
      Telegram: { WebApp: { themeParams: { bg_color: "#101010" } } },
    });
    expect(dark.colorScheme).toBe("dark");
    const darkRender = render(
      <TelegramProvider context={dark}>
        <Probe />
      </TelegramProvider>,
    );
    expect(document.documentElement.dataset["theme"]).toBe("dark");
    expect(meta).toHaveAttribute("content", "#101010");
    darkRender.unmount();

    const light = createTelegramContext({
      Telegram: {
        WebApp: { colorScheme: "light", themeParams: { bg_color: "#ffffff" } },
      },
    });
    render(
      <TelegramProvider context={light}>
        <Probe />
      </TelegramProvider>,
    );
    expect(document.documentElement.dataset["theme"]).toBe("light");
    expect(meta).toHaveAttribute("content", "#ffffff");
  });

  it("отдаёт экранам safe-area из Telegram", () => {
    const context = createTelegramContext({
      Telegram: {
        WebApp: {
          initData: "test-init-data",
          safeAreaInset: { top: 47, bottom: 34 },
        },
      },
    });

    function SafeAreaProbe(): ReactNode {
      const telegram = useTelegram();
      return (
        <span data-testid="safe-area">
          {`${telegram.safeArea.top}/${telegram.safeArea.right}/${telegram.safeArea.bottom}/${telegram.safeArea.left}`}
        </span>
      );
    }

    render(
      <TelegramProvider context={context}>
        <SafeAreaProbe />
      </TelegramProvider>,
    );
    expect(screen.getByTestId("safe-area")).toHaveTextContent("47/0/34/0");
  });
});
