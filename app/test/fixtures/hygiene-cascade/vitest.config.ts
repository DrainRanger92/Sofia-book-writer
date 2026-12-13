import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Конфигурация вложенного прогона для `test/test-timeouts-hygiene.test.ts`
 * (T-026, критерий #4): настоящий `web/src/test/setup.ts` и намеренно падающие
 * тесты. Проверяется не вызов `resetTestHygiene` напрямую, а связка
 * `setup.ts` → `context.task.result`: у зелёного теста остаток валит гигиену,
 * а у упавшего/таймаутнувшего — нет, чтобы исходная причина не потерялась.
 *
 * Файлы фикстуры называются `*.fixture.ts` и в globs `npm test` не входят:
 * обычный прогон их не запускает.
 */
export default defineConfig({
  // Корень — сам каталог фикстуры: `include` не должен зависеть от cwd.
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    environment: "jsdom",
    include: ["cascade.fixture.ts"],
    setupFiles: [
      fileURLToPath(new URL("../../../web/src/test/setup.ts", import.meta.url)),
    ],
    // Таймаут намеренно короткий: вложенный прогон должен быстро дойти до
    // «Test timed out», не ожидая лимитов основного проекта.
    testTimeout: 2_000,
    hookTimeout: 10_000,
    clearMocks: true,
  },
});
