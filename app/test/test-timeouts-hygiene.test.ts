/**
 * T-026, критерий #4: гигиена не добавляет вторичную ошибку упавшему тесту.
 *
 * `web/src/test/hygiene.test.ts` проверяет режим `testAlreadyFailed` прямым
 * вызовом `resetTestHygiene()`. Здесь проверяется связка целиком — так, как её
 * исполняет Vitest: настоящий `web/src/test/setup.ts` читает
 * `context.task.result` у реально упавшего и реально таймаутнувшего теста.
 *
 * Вложенный прогон запускается отдельным процессом на конфигурации
 * `test/fixtures/hygiene-cascade/vitest.config.ts`; в его тестах намеренно
 * оставлены таймеры, иначе проверять было бы нечего:
 * - зелёный тест с таймером обязан упасть на «Гигиена теста не выполнена»
 *   (иначе вложенная проверка вакуумна, а `afterEach` не подключён);
 * - упавший тест и тест с таймаутом обязаны сохранить только исходную причину,
 *   а остатки при этом очищаются и попадают в stderr-отчёт.
 *
 * Это дороже прямого вызова, но именно здесь ловится ошибка в `setup.ts`
 * (`context.task.result` не тот, состояние не `fail`), которую прямой тест
 * `resetTestHygiene` не видит.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runNestedVitest } from "./helpers/nested-vitest.js";

/** Фикстура включает настоящий `web/src/test/setup.ts` и `*.fixture.ts`. */
const FIXTURE_CONFIG = fileURLToPath(
  new URL("./fixtures/hygiene-cascade/vitest.config.ts", import.meta.url),
);

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("гигиена на реально упавших тестах (T-026)", () => {
  it("сохраняет исходную причину и не добавляет вторичную ошибку гигиены", async () => {
    const { status, output } = await runNestedVitest(FIXTURE_CONFIG);

    // Прогон намеренно красный: все три теста фикстуры падают.
    expect(status, output).toBe(1);
    expect(output).toContain("Tests  3 failed");

    // Гейт не вакуумный: зелёный тест с оставленным таймером действительно
    // валит гигиену — значит `afterEach` из setup.ts подключён и работает.
    // Считаем именно ошибку теста (`Error: …`), а не строку исходника в стеке.
    expect(
      output.match(/^Error: Гигиена теста не выполнена:/gmu) ?? [],
    ).toHaveLength(1);
    expect(output).toContain("осталось таймеров setTimeout: 1 (60000 мс)");

    // Упавший тест сохранил свою ошибку, а гигиена лишь отчиталась в stderr.
    expect(output).toContain("PRIMARY-ASSERTION-FAILURE");
    expect(output).toContain(
      "[гигиена] тест уже упал: PRIMARY-ASSERTION-FAILURE; остатки очищены, вторичная ошибка не добавлена:",
    );

    // Таймаут — та же картина: исходная причина названа, второй ошибки нет.
    expect(output).toContain("Test timed out in 2000ms.");
    expect(output).toContain(
      "[гигиена] тест уже упал: Test timed out in 2000ms.",
    );

    // Ровно два отчёта (упавший тест и таймаут); у зелёного теста отчёта нет —
    // там гигиена бросает ошибку. Третьего («каскадного») отчёта быть не может.
    expect(
      countOccurrences(output, "остатки очищены, вторичная ошибка не добавлена"),
    ).toBe(2);
  }, 60_000);
});
