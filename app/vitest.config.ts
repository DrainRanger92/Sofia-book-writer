import { defineConfig } from "vitest/config";

/**
 * Два проекта Vitest (specs/003-tma/plan.md §11):
 * - `node` — серверные тесты `test` (glob `*.test.ts`) без DOM и без сети;
 * - `web` — UI-тесты `web/src` (glob `*.test.ts(x)`) в jsdom, тоже без сети:
 *   `fetch`/XHR/адаптер Telegram подменяются фейками.
 *
 * Гейты не зависят от сети, токенов и локального `.env`.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["test/**/*.test.ts"],
          clearMocks: true,
        },
      },
      {
        test: {
          name: "web",
          environment: "jsdom",
          include: ["web/src/**/*.test.{ts,tsx}"],
          setupFiles: ["web/src/test/setup.ts"],
          clearMocks: true,
        },
      },
    ],
  },
});
