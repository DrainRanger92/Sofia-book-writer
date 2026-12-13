/**
 * Зависший тест под основным лимитом проекта `web` (T-026).
 *
 * Запускается только вложенным прогоном из `test/test-timeouts.test.ts` через
 * `test/fixtures/main-timeout/vitest.config.ts`; в glob
 * `web/src/**\/*.test.{ts,tsx}` не входит, поэтому обычный `npm test` его не
 * запускает.
 *
 * Тест обязан упасть на «Test timed out in 30000ms.» — именно это доказывает,
 * что основной лимит UI-тестов остаётся конечным.
 */
import { it } from "vitest";

it("зависший тест обрывается основным лимитом web", async () => {
  await new Promise(() => {});
});
