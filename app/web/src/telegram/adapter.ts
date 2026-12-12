/**
 * Единственный адаптер Telegram WebApp (specs/003-tma/plan.md §3, §5.4).
 *
 * Это единственный файл UI, который читает `window.Telegram.WebApp`; экраны,
 * компоненты и API-клиент получают `initData`, тему, safe-area и back-кнопку
 * только через `TelegramContext`. Telegram SDK-пакет не подключается.
 *
 * Порядок источников:
 * 1. мост `window.__SOFIA_NATIVE__` (тонкая оболочка WebView на Android/iOS);
 * 2. `window.Telegram.WebApp`;
 * 3. браузерная заглушка с пустым `initData` — UI работает без Telegram,
 *    а сервер отвечает 401, и приложение показывает «Откройте из бота».
 *
 * Адаптер не ходит в сеть и не хранит `initData`: строка живёт только в
 * памяти вкладки и уходит в заголовке `X-Telegram-Init-Data`.
 */

export type TelegramColorScheme = "light" | "dark";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Контракт адаптера: всё, что UI знает о Telegram. */
export interface TelegramContext {
  readonly initData: string;
  readonly colorScheme: TelegramColorScheme;
  readonly themeParams: Readonly<Record<string, string>>;
  readonly safeArea: SafeAreaInsets;
  ready(): void;
  expand(): void;
  showBackButton(visible: boolean): void;
  onBackButton(handler: () => void): () => void;
  openBot(username: string): void;
  close(): void;
}

interface TelegramBackButtonLike {
  show?(): void;
  hide?(): void;
  onClick?(handler: () => void): void;
  offClick?(handler: () => void): void;
}

interface TelegramWebAppLike {
  initData?: string;
  colorScheme?: string;
  themeParams?: Record<string, string | undefined>;
  safeAreaInset?: Partial<SafeAreaInsets>;
  contentSafeAreaInset?: Partial<SafeAreaInsets>;
  BackButton?: TelegramBackButtonLike;
  ready?(): void;
  expand?(): void;
  openTelegramLink?(url: string): void;
  close?(): void;
}

/**
 * Мост нативной оболочки. Оболочка отдаёт те же данные, что и Telegram, и
 * может не реализовывать часть методов — тогда используются заглушки.
 */
export interface SofiaNativeBridge {
  initData?: string;
  colorScheme?: string;
  themeParams?: Record<string, string | undefined>;
  safeArea?: Partial<SafeAreaInsets>;
  ready?(): void;
  expand?(): void;
  showBackButton?(visible: boolean): void;
  onBackButton?(handler: () => void): () => void;
  openBot?(username: string): void;
  close?(): void;
}

/** Хост, у которого читаются Telegram-данные; в браузере это `window`. */
export interface TelegramHost {
  Telegram?: { WebApp?: TelegramWebAppLike };
  __SOFIA_NATIVE__?: SofiaNativeBridge;
  matchMedia?(query: string): { matches: boolean };
  open?(url: string): unknown;
}

const noop = (): void => undefined;
const noopUnsubscribe = (): void => undefined;
const TELEGRAM_BOT_URL_PREFIX = "https://t.me/";
const BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{2,63}$/;

function detectHost(): TelegramHost | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  // Единственное чтение window.Telegram.WebApp во всём UI: доступ идёт через
  // приведение хоста, прямых обращений в экранах и компонентах нет.
  return window as unknown as TelegramHost;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asInset(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.min(Math.round(numeric), 400) : 0;
}

function asColorScheme(value: unknown): TelegramColorScheme {
  return value === "dark" ? "dark" : "light";
}

function asThemeParams(
  value: Record<string, string | undefined> | undefined,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  if (!value || typeof value !== "object") {
    return result;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || entry === "" || key.length > 64) {
      continue;
    }
    result[key] = entry;
  }
  return result;
}

function asSafeArea(
  primary: Partial<SafeAreaInsets> | undefined,
  fallback?: Partial<SafeAreaInsets>,
): SafeAreaInsets {
  const source = primary ?? fallback ?? {};
  return {
    top: asInset(source.top),
    right: asInset(source.right),
    bottom: asInset(source.bottom),
    left: asInset(source.left),
  };
}

function detectPreferredColorScheme(host: TelegramHost | undefined): TelegramColorScheme {
  try {
    const matches = host?.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true;
    return matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** Ссылка на бота; невалидный username не превращается в URL. */
function botUrl(username: string): string | null {
  return BOT_USERNAME_PATTERN.test(username) ? `${TELEGRAM_BOT_URL_PREFIX}${username}` : null;
}

function fromWebApp(webApp: TelegramWebAppLike, host: TelegramHost): TelegramContext {
  const backButton = webApp.BackButton;
  return {
    initData: asString(webApp.initData),
    colorScheme: asColorScheme(webApp.colorScheme),
    themeParams: asThemeParams(webApp.themeParams),
    safeArea: asSafeArea(webApp.safeAreaInset, webApp.contentSafeAreaInset),
    ready: () => {
      webApp.ready?.();
    },
    expand: () => {
      webApp.expand?.();
    },
    showBackButton: (visible) => {
      if (visible) {
        backButton?.show?.();
      } else {
        backButton?.hide?.();
      }
    },
    onBackButton: (handler) => {
      if (!backButton?.onClick) {
        return noopUnsubscribe;
      }
      backButton.onClick(handler);
      return () => {
        backButton.offClick?.(handler);
      };
    },
    openBot: (username) => {
      const url = botUrl(username);
      if (!url) {
        return;
      }
      if (webApp.openTelegramLink) {
        webApp.openTelegramLink(url);
        return;
      }
      host.open?.(url);
    },
    close: () => {
      webApp.close?.();
    },
  };
}

function fromBridge(bridge: SofiaNativeBridge): TelegramContext {
  return {
    initData: asString(bridge.initData),
    colorScheme: asColorScheme(bridge.colorScheme),
    themeParams: asThemeParams(bridge.themeParams),
    safeArea: asSafeArea(bridge.safeArea),
    ready: () => {
      bridge.ready?.();
    },
    expand: () => {
      bridge.expand?.();
    },
    showBackButton: (visible) => {
      bridge.showBackButton?.(visible);
    },
    onBackButton: (handler) => {
      const unsubscribe = bridge.onBackButton?.(handler);
      return typeof unsubscribe === "function" ? unsubscribe : noopUnsubscribe;
    },
    openBot: (username) => {
      if (!botUrl(username)) {
        return;
      }
      bridge.openBot?.(username);
    },
    close: () => {
      bridge.close?.();
    },
  };
}

function browserStub(host: TelegramHost | undefined): TelegramContext {
  return {
    initData: "",
    colorScheme: detectPreferredColorScheme(host),
    themeParams: {},
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    ready: noop,
    expand: noop,
    showBackButton: noop,
    onBackButton: () => noopUnsubscribe,
    openBot: noop,
    close: noop,
  };
}

/**
 * Создаёт контекст из переданного хоста (для тестов) или из `window`.
 * Браузер без Telegram получает заглушку с пустым `initData`.
 */
export function createTelegramContext(
  host: TelegramHost | undefined = detectHost(),
): TelegramContext {
  if (host?.__SOFIA_NATIVE__) {
    return fromBridge(host.__SOFIA_NATIVE__);
  }
  const webApp = host?.Telegram?.WebApp;
  if (webApp) {
    return fromWebApp(webApp, host ?? {});
  }
  return browserStub(host);
}

let cachedContext: TelegramContext | undefined;

/** Один адаптер на вкладку: `initData` читается один раз при первом обращении. */
export function getTelegramContext(): TelegramContext {
  cachedContext ??= createTelegramContext();
  return cachedContext;
}
