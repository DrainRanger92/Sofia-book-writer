import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach } from "vitest";
import { installTestHygiene, resetTestHygiene, restoreTestHygiene } from "./hygiene";

/**
 * Дефолтные 1000 мс `findBy*`/`waitFor` — это бюджет «свободной» машины
 * (T-026). Под параллельной нагрузкой кадр React + ответ фейкового API
 * выходят за него: прогон с двумя воркерами и фоновой нагрузкой дал падения
 * `Unable to find role="heading"` в тестах, где элемент появляется после
 * асинхронного чтения главы. 10 с — на порядок больше измеренного p95 по
 * `web` (2,3 с), но втрое меньше `testTimeout` 30 с, поэтому зависший запрос
 * по-прежнему валит тест понятной ошибкой ожидания, а не таймаутом.
 */
configure({ asyncUtilTimeout: 10_000 });

// Обёртки таймеров, XHR и консоли ставятся до загрузки тестового файла.
installTestHygiene();

afterEach(async (context) => {
  cleanup();
  // Падает, если зелёный тест оставил таймеры, XHR/MediaRecorder, QueryClient
  // или написал ошибку в консоль: «зелёный» при ошибке в консоли не засчитывается.
  // Если тест уже упал (таймаут, ошибка React), остатки всё равно очищаются, но
  // вторичная ошибка гигиены не бросается: она скрыла бы исходную причину
  // (T-026, каскад «таймаут → ложная ошибка гигиены»). Отчёт уходит в stderr.
  const result = context.task.result;
  await resetTestHygiene({
    testAlreadyFailed: result?.state === "fail",
    primaryMessage: result?.errors?.[0]?.message,
  });
});

afterAll(() => {
  // `console.error` и `vi.useRealTimers` возвращаются оригиналы после файла:
  // сбой в setup/импорте не должен оставлять подменённую консоль навсегда.
  restoreTestHygiene();
});

// jsdom не реализует matchMedia: адаптер использует его только для темы в
// браузере без Telegram, поэтому в тестах достаточно «светлой» заглушки.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}
