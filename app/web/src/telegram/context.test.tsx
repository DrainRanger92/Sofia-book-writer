import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TelegramContext } from "./adapter";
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

function Probe(): React.ReactNode {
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
