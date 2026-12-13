import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach } from "vitest";
import { installTestHygiene, resetTestHygiene, restoreTestHygiene } from "./hygiene";

// Обёртки таймеров, XHR и консоли ставятся до загрузки тестового файла.
installTestHygiene();

afterEach(async () => {
  cleanup();
  // Падает, если тест оставил таймеры, XHR/MediaRecorder, QueryClient или
  // написал ошибку в консоль: «зелёный» при ошибке в консоли не засчитывается.
  await resetTestHygiene();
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
