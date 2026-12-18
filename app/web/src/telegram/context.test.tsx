import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { AppLayout } from "../components/AppLayout";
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

const setThemeColorMeta = (): Element => {
  document.head.innerHTML = '<meta name="theme-color" content="#f6f5f2" />';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    throw new Error("Не создан meta[name=theme-color]");
  }
  return meta;
};

describe("TelegramProvider", () => {
  it("отдаёт экранам initData и не применяет colorScheme Telegram к документу", () => {
    const meta = setThemeColorMeta();
    render(
      <TelegramProvider context={fakeContext()}>
        <Probe />
      </TelegramProvider>,
    );

    expect(screen.getByTestId("init-data")).toHaveTextContent("init-data-from-test");
    // Режим по умолчанию — Evening Lamp из :root, а не тема Telegram.
    expect(document.documentElement.dataset["theme"]).toBeUndefined();
    expect(document.documentElement.dataset["lamp"]).toBeUndefined();
    expect(meta).toHaveAttribute("content", "#f6f5f2");
  });

  it("не переключает палитру на светлую по colorScheme light", () => {
    const meta = setThemeColorMeta();
    render(
      <TelegramProvider context={fakeContext({ colorScheme: "light", initData: "" })}>
        <Probe />
      </TelegramProvider>,
    );

    expect(document.documentElement.dataset["theme"]).toBeUndefined();
    expect(document.documentElement.dataset["lamp"]).toBeUndefined();
    expect(meta).toHaveAttribute("content", "#f6f5f2");
    expect(screen.getByTestId("init-data")).toHaveTextContent("");
  });
});

describe("TelegramProvider: тема не управляет режимом и safe-area", () => {
  it("не применяет light/dark из themeParams к data-theme, data-lamp и meta theme-color", () => {
    const meta = setThemeColorMeta();

    const dark = createTelegramContext({
      Telegram: { WebApp: { themeParams: { bg_color: "#101010" } } },
    });
    expect(dark.colorScheme).toBe("dark");
    const darkRender = render(
      <TelegramProvider context={dark}>
        <Probe />
      </TelegramProvider>,
    );
    expect(document.documentElement.dataset["theme"]).toBeUndefined();
    expect(document.documentElement.dataset["lamp"]).toBeUndefined();
    expect(meta).toHaveAttribute("content", "#f6f5f2");
    darkRender.unmount();

    const light = createTelegramContext({
      Telegram: {
        WebApp: { colorScheme: "light", themeParams: { bg_color: "#ffffff" } },
      },
    });
    expect(light.colorScheme).toBe("light");
    render(
      <TelegramProvider context={light}>
        <Probe />
      </TelegramProvider>,
    );
    expect(document.documentElement.dataset["theme"]).toBeUndefined();
    expect(document.documentElement.dataset["lamp"]).toBeUndefined();
    expect(meta).toHaveAttribute("content", "#f6f5f2");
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

describe("TelegramProvider: оболочка TMA и BackButton", () => {
  it("передаёт BackButton оболочке, закрывает меню, снимает подписку и не выводит initData", () => {
    const marker = "init-data-marker-from-context";
    const handlers = new Set<() => void>();
    let unsubscribed = 0;
    const context = fakeContext({
      initData: marker,
      onBackButton: (handler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
          unsubscribed += 1;
        };
      },
    });
    const view = render(
      <TelegramProvider context={context}>
        <MemoryRouter initialEntries={["/books"]}>
          <Routes>
            <Route
              element={
                <AppLayout
                  bookTitle="Книга из контекста"
                  activeChapterId={null}
                  draftsCount={null}
                />
              }
            >
              <Route
                path="/books"
                element={
                  <main>
                    <h1>Книги</h1>
                  </main>
                }
              />
            </Route>
          </Routes>
        </MemoryRouter>
      </TelegramProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Навигация по блокноту" }),
    ).toBeInTheDocument();
    expect(handlers.size).toBe(1);

    act(() => {
      for (const handler of [...handlers]) {
        handler();
      }
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(document.documentElement.outerHTML).not.toContain(marker);
    view.unmount();
    expect(handlers.size).toBe(0);
    expect(unsubscribed).toBeGreaterThanOrEqual(1);
  });
});
