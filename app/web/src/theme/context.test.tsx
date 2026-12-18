import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramContext } from "../telegram/adapter";
import { TelegramProvider } from "../telegram/context";
import { LampProvider, useLampMode } from "./context";
import { LAMP_ATTRIBUTE, LAMP_STORAGE_KEY } from "./lamp";

function setThemeColorMeta(): Element {
  document.head.innerHTML = '<meta name="theme-color" content="#f6f5f2" />';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    throw new Error("Не создан meta[name=theme-color]");
  }
  return meta;
}

function fakeTelegram(colorScheme: "light" | "dark"): TelegramContext {
  return {
    initData: "init-data-from-test",
    colorScheme,
    themeParams: {
      bg_color: colorScheme === "light" ? "#ffffff" : "#101010",
    },
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    ready: vi.fn(),
    expand: vi.fn(),
    showBackButton: vi.fn(),
    onBackButton: () => () => undefined,
    openBot: vi.fn(),
    close: vi.fn(),
  };
}

function LampProbe(): ReactNode {
  const { mode, setMode, toggle } = useLampMode();
  return (
    <div>
      <span data-testid="lamp-mode">{mode}</span>
      <button
        type="button"
        aria-label="Переключить свет лампы"
        aria-pressed={mode === "evening"}
        onClick={toggle}
      >
        Лампа
      </button>
      <button type="button" onClick={() => setMode("daylight")}>
        Включить день
      </button>
      <button type="button" onClick={() => setMode("evening")}>
        Включить вечер
      </button>
    </div>
  );
}

const toggleButton = (): HTMLElement =>
  screen.getByRole("button", { name: "Переключить свет лампы" });

describe("LampProvider: режим по умолчанию и переключение", () => {
  beforeEach(() => {
    sessionStorage.clear();
    document.documentElement.removeAttribute(LAMP_ATTRIBUTE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("без сохранённого значения стартует в evening и не пишет в хранилище", () => {
    const meta = setThemeColorMeta();
    render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );

    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");
    expect(meta).toHaveAttribute("content", "#1E1915");
    expect(toggleButton()).toHaveAttribute("aria-pressed", "true");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBeNull();
  });

  it("переключает режим, обновляет атрибут и сохраняет выбор в sessionStorage", () => {
    const meta = setThemeColorMeta();
    render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );

    fireEvent.click(toggleButton());
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
    expect(meta).toHaveAttribute("content", "#F7F3EB");
    expect(toggleButton()).toHaveAttribute("aria-pressed", "false");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("daylight");

    fireEvent.click(toggleButton());
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");
    expect(meta).toHaveAttribute("content", "#1E1915");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("evening");
  });

  it("не берёт состояние из aria-pressed: переключение идёт от режима провайдера", () => {
    render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );

    const button = toggleButton();
    button.setAttribute("aria-pressed", "false");
    fireEvent.click(button);

    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
  });

  it("setMode записывает выбор только при явном вызове", () => {
    render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Включить день" }));
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("daylight");

    fireEvent.click(screen.getByRole("button", { name: "Включить вечер" }));
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("evening");
  });

  it("переживает повторное монтирование и перезагрузку страницы", () => {
    const first = render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );
    fireEvent.click(toggleButton());
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("daylight");
    first.unmount();

    // Новое монтирование читает sessionStorage, как после перезагрузки TMA.
    render(
      <LampProvider>
        <LampProbe />
      </LampProvider>,
    );
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
  });

  it("при недоступном sessionStorage работает в памяти и сбрасывается при новом монтировании", () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage denied");
      });
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage denied");
      });
    try {
      const first = render(
        <LampProvider>
          <LampProbe />
        </LampProvider>,
      );
      expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
      expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");

      fireEvent.click(toggleButton());
      expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
      expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
      first.unmount();

      render(
        <LampProvider>
          <LampProbe />
        </LampProvider>,
      );
      expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
      expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("не делает сетевых вызовов при монтировании и переключении", () => {
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, "open");
    try {
      const view = render(
        <LampProvider>
          <LampProbe />
        </LampProvider>,
      );
      fireEvent.click(toggleButton());
      view.unmount();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrOpen).not.toHaveBeenCalled();
    } finally {
      xhrOpen.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("LampProvider: независимость от Telegram и контекст вне провайдера", () => {
  beforeEach(() => {
    sessionStorage.clear();
    document.documentElement.removeAttribute(LAMP_ATTRIBUTE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("не зависит от colorScheme Telegram и не пишет data-theme", () => {
    const meta = setThemeColorMeta();
    for (const colorScheme of ["light", "dark"] as const) {
      sessionStorage.clear();
      document.documentElement.removeAttribute(LAMP_ATTRIBUTE);

      const view = render(
        <TelegramProvider context={fakeTelegram(colorScheme)}>
          <LampProvider>
            <LampProbe />
          </LampProvider>
        </TelegramProvider>,
      );
      expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
      expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");
      expect(document.documentElement.dataset["theme"]).toBeUndefined();
      expect(meta).toHaveAttribute("content", "#1E1915");
      view.unmount();
    }

    const view = render(
      <TelegramProvider context={fakeTelegram("light")}>
        <LampProvider>
          <LampProbe />
        </LampProvider>
      </TelegramProvider>,
    );
    fireEvent.click(toggleButton());
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("daylight");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
    expect(document.documentElement.dataset["theme"]).toBeUndefined();
    view.unmount();
  });

  it("вне LampProvider даёт evening с no-op и не падает", () => {
    render(<LampProbe />);

    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
    expect(() => {
      fireEvent.click(toggleButton());
      fireEvent.click(screen.getByRole("button", { name: "Включить день" }));
    }).not.toThrow();
    expect(screen.getByTestId("lamp-mode")).toHaveTextContent("evening");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBeNull();
  });
});
