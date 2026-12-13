import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { HOOK_TIMEOUT_MS, TEST_TIMEOUT_MS } from "../../../vitest.config.js";

/**
 * Вложенный прогон зависших тестов под *основными* лимитами `npm test`
 * (T-026, критерий #1: «искусственно зависший тест по-прежнему падает»).
 *
 * Конфигурация не переписывает числа: `testTimeout`/`hookTimeout` берутся из
 * `app/vitest.config.ts`, поэтому вложенный прогон исполняет ровно те лимиты,
 * что и обычный (`60 с` для `node`, `30 с` для `web`). Отдельная фикстура
 * нужна только потому, что обычный glob `test/**\/*.test.ts` не должен
 * запускать зависающий тест в `npm test`.
 *
 * `test-timeouts.test.ts` дополнительно сверяет эти значения с проектами
 * основного конфига, чтобы фикстура не разошлась с прогоном.
 */
export const PROJECT_LIMITS = {
  node: {
    testTimeout: TEST_TIMEOUT_MS.node,
    hookTimeout: HOOK_TIMEOUT_MS.node,
  },
  web: {
    testTimeout: TEST_TIMEOUT_MS.web,
    hookTimeout: HOOK_TIMEOUT_MS.web,
  },
} as const;

export default defineConfig({
  // Корень — сам каталог фикстуры: `include` не должен зависеть от cwd.
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["node-hang.fixture.ts"],
          ...PROJECT_LIMITS.node,
          maxWorkers: 1,
          clearMocks: true,
        },
      },
      {
        test: {
          name: "web",
          environment: "jsdom",
          include: ["web-hang.fixture.ts"],
          ...PROJECT_LIMITS.web,
          maxWorkers: 1,
          clearMocks: true,
        },
      },
    ],
  },
});
