/**
 * Общие фейки компонентных тестов UI (T-007, T-008, T-009).
 *
 * Тесты не ходят в сеть: API-клиент получает `fetchImpl`, который отвечает
 * детерминированно, а Telegram-контекст собирается здесь же. Хелперы общие для
 * экранов «Книги», «Главы» и «Глава», чтобы фейковый сервер, контекст и
 * back-кнопка не дублировались в каждом тесте.
 */
import type { TelegramContext } from "../telegram/adapter";

/** Значение `initData` в тестах: строка не похожа на настоящую подпись. */
export const TEST_INIT_DATA = "test-init-data";

/** Ответ API в форме `Response`, достаточной для `ApiClient`. */
export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

/** Конверт ошибки сервера `{ error: { code, message } }`. */
export function apiError(
  status: number,
  code: string,
  message: string,
): Response {
  return jsonResponse({ error: { code, message } }, status);
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** Промис, которым тест управляет вручную: «запрос ещё не ответил». */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Адаптер Telegram для тестов: без WebApp и без BackButton. */
export function fakeTelegram(initData: string): TelegramContext {
  return {
    initData,
    colorScheme: "light",
    themeParams: {},
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    ready: () => undefined,
    expand: () => undefined,
    showBackButton: () => undefined,
    onBackButton: () => () => undefined,
    openBot: () => undefined,
    close: () => undefined,
  };
}

/** Адаптер с управляемой back-кнопкой: тест нажимает её сам. */
export interface ControllableTelegram extends TelegramContext {
  /** Нажать back-кнопку: подписчики получают событие, как от Telegram. */
  pressBack: () => void;
  /** Показана ли сейчас кнопка возврата (её включает `Header` с `backTo`). */
  isBackVisible: () => boolean;
}

/**
 * Telegram для тестов возврата: `Header` регистрирует обработчик и показывает
 * кнопку, а тест воспроизводит нажатие, не изобретая WebApp. Так проверяется,
 * что кнопка в шапке и Telegram BackButton ведут в одно место.
 */
export function fakeTelegramWithBack(initData: string): ControllableTelegram {
  const handlers = new Set<() => void>();
  let visible = false;
  return {
    ...fakeTelegram(initData),
    showBackButton: (next: boolean) => {
      visible = next;
    },
    onBackButton: (handler: () => void) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    pressBack: () => {
      for (const handler of [...handlers]) {
        handler();
      }
    },
    isBackVisible: () => visible,
  };
}
