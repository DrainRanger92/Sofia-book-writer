/**
 * Зависший тест под основным лимитом проекта `node` (T-026).
 *
 * Запускается только вложенным прогоном из `test/test-timeouts.test.ts` через
 * `test/fixtures/main-timeout/vitest.config.ts`; в glob `test/**\/*.test.ts`
 * не входит, поэтому обычный `npm test` его не запускает.
 *
 * Тест обязан упасть на «Test timed out in 60000ms.» — именно это доказывает,
 * что основной лимит не превращён в «ждать вечно».
 */
import { it } from "vitest";

it("зависший тест обрывается основным лимитом node", async () => {
  await new Promise(() => {});
});
