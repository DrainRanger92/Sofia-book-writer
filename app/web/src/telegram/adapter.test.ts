import { describe, expect, it, vi } from "vitest";
import { createTelegramContext, type TelegramHost } from "./adapter";

const host = (webApp: unknown): TelegramHost =>
  ({ Telegram: { WebApp: webApp } }) as TelegramHost;

describe("адаптер Telegram: браузерная заглушка", () => {
  it("без Telegram возвращает пустой initData и нулевую safe-area", () => {
    const context = createTelegramContext({});
    expect(context.initData).toBe("");
    expect(context.safeArea).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(context.themeParams).toEqual({});
    expect(context.colorScheme).toBe("light");
  });

  it("не падает при вызове методов без Telegram", () => {
    const context = createTelegramContext({});
    expect(() => {
      context.ready();
      context.expand();
      context.showBackButton(true);
      context.showBackButton(false);
      context.openBot("sofia_bot");
      context.close();
    }).not.toThrow();
    const unsubscribe = context.onBackButton(() => undefined);
    expect(() => unsubscribe()).not.toThrow();
  });

  it("берёт тему из prefers-color-scheme только в заглушке", () => {
    const dark = createTelegramContext({
      matchMedia: (query) => ({ matches: query.includes("dark") }),
    });
    expect(dark.colorScheme).toBe("dark");
    expect(dark.initData).toBe("");
  });
});

describe("адаптер Telegram: window.Telegram.WebApp", () => {
  it("читает initData, тему, safe-area, back-кнопку и методы", () => {
    const ready = vi.fn();
    const expand = vi.fn();
    const show = vi.fn();
    const hide = vi.fn();
    const onClick = vi.fn();
    const offClick = vi.fn();
    const openTelegramLink = vi.fn();
    const close = vi.fn();
    const handler = vi.fn();

    const context = createTelegramContext(
      host({
        initData: "query_id=AAE&user=%7B%22id%22%3A1%7D&hash=deadbeef",
        colorScheme: "dark",
        themeParams: { bg_color: "#101010", text_color: "#ffffff", broken: 42 },
        safeAreaInset: { top: 47, bottom: 34, left: -5 },
        BackButton: { show, hide, onClick, offClick },
        ready,
        expand,
        openTelegramLink,
        close,
      }),
    );

    expect(context.initData).toBe("query_id=AAE&user=%7B%22id%22%3A1%7D&hash=deadbeef");
    expect(context.colorScheme).toBe("dark");
    expect(context.themeParams).toEqual({ bg_color: "#101010", text_color: "#ffffff" });
    expect(context.safeArea).toEqual({ top: 47, right: 0, bottom: 34, left: 0 });

    context.ready();
    expect(ready).toHaveBeenCalledTimes(1);
    context.expand();
    expect(expand).toHaveBeenCalledTimes(1);

    context.showBackButton(true);
    expect(show).toHaveBeenCalledTimes(1);
    context.showBackButton(false);
    expect(hide).toHaveBeenCalledTimes(1);

    const unsubscribe = context.onBackButton(handler);
    expect(onClick).toHaveBeenCalledWith(handler);
    expect(handler).not.toHaveBeenCalled();
    unsubscribe();
    expect(offClick).toHaveBeenCalledWith(handler);

    context.openBot("sofia_bot");
    expect(openTelegramLink).toHaveBeenCalledWith("https://t.me/sofia_bot");
    context.openBot("плохое имя");
    expect(openTelegramLink).toHaveBeenCalledTimes(1);

    context.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("берёт fallback safe-area из contentSafeAreaInset и чистит значения", () => {
    const context = createTelegramContext(
      host({
        contentSafeAreaInset: { top: 12, bottom: "8", left: 9999 },
      }),
    );
    expect(context.safeArea).toEqual({ top: 12, right: 0, bottom: 8, left: 400 });
  });

  it("без BackButton возвращает безопасную отписку", () => {
    const context = createTelegramContext(host({ initData: "data" }));
    const unsubscribe = context.onBackButton(() => undefined);
    expect(() => unsubscribe()).not.toThrow();
    expect(() => context.showBackButton(true)).not.toThrow();
  });
});

describe("адаптер Telegram: мост нативной оболочки", () => {
  it("мост __SOFIA_NATIVE__ приоритетнее Telegram.WebApp", () => {
    const bridgeReady = vi.fn();
    const telegramReady = vi.fn();
    const unsubscribe = vi.fn();
    const bridgeHandler = vi.fn();

    const context = createTelegramContext({
      __SOFIA_NATIVE__: {
        initData: "bridge-data",
        colorScheme: "dark",
        safeArea: { top: 20 },
        ready: bridgeReady,
        onBackButton: (handler) => {
          bridgeHandler(handler);
          return unsubscribe;
        },
      },
      Telegram: { WebApp: { initData: "telegram-data", ready: telegramReady } },
    });

    expect(context.initData).toBe("bridge-data");
    expect(context.colorScheme).toBe("dark");
    expect(context.safeArea).toEqual({ top: 20, right: 0, bottom: 0, left: 0 });

    context.ready();
    expect(bridgeReady).toHaveBeenCalledTimes(1);
    expect(telegramReady).not.toHaveBeenCalled();

    const handler = vi.fn();
    const off = context.onBackButton(handler);
    expect(bridgeHandler).toHaveBeenCalledWith(handler);
    off();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("адаптер Telegram: тема из themeParams", () => {
  it("выводит тёмную и светлую палитру из bg_color, если colorScheme не задан", () => {
    const dark = createTelegramContext(
      host({ themeParams: { bg_color: "#101010" } }),
    );
    expect(dark.colorScheme).toBe("dark");
    expect(dark.themeParams).toEqual({ bg_color: "#101010" });

    const light = createTelegramContext(
      host({ themeParams: { bg_color: "#ffffff" } }),
    );
    expect(light.colorScheme).toBe("light");

    // Короткая запись #rgb и запись без решётки тоже разбираются.
    expect(
      createTelegramContext(host({ themeParams: { bg_color: "#111" } })).colorScheme,
    ).toBe("dark");
    expect(
      createTelegramContext(host({ themeParams: { bg_color: "fafafa" } })).colorScheme,
    ).toBe("light");
  });

  it("colorScheme важнее themeParams, а неизвестный фон даёт светлую тему", () => {
    const context = createTelegramContext(
      host({ colorScheme: "light", themeParams: { bg_color: "#000000" } }),
    );
    expect(context.colorScheme).toBe("light");

    for (const bg_color of ["", "not-a-color", "#12345", "#gggggg"]) {
      expect(
        createTelegramContext(host({ themeParams: { bg_color } })).colorScheme,
      ).toBe("light");
    }
  });

  it("мост нативной оболочки тоже выводит тему из themeParams", () => {
    const context = createTelegramContext({
      __SOFIA_NATIVE__: { themeParams: { bg_color: "#1b1b1b" } },
    });
    expect(context.colorScheme).toBe("dark");
  });
});
