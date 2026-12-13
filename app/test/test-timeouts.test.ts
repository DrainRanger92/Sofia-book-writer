/**
 * Контракт лимитов `npm test` (T-026).
 *
 * Задача цикла 27: прогон был недетерминированным, потому что дефолтные
 * `testTimeout` 5 с / `hookTimeout` 10 с меньше реальных длительностей
 * (`pg-mem`, loopback-сервер, `vite build`) при параллельном запуске 73 файлов.
 * Лечение — конечные, но ограниченные сверху лимиты и разведённые группы
 * проектов; «починить» это бесконечным таймаутом нельзя: тогда искусственно
 * зависший тест пройдёт. Поэтому здесь проверяется сам контракт конфигурации:
 *
 * - лимиты конечные и лежат в измеренном диапазоне;
 * - `hookTimeout` не меньше `testTimeout` (хук не должен падать раньше теста);
 * - `build` идёт последним и один (`maxWorkers: 1`), а его хуку хватает запаса
 *   на реальный `vite build` (внешний лимит сборки 120 с);
 * - тяжёлые `node`/`web` не разгоняются до числа CPU: замер при 5 воркерах дал
 *   p95 10 с и 112 падений, при 2 воркерах — p95 0,65 с и 0 падений;
 * - `test/web-build.test.ts` живёт только в проекте `build`, иначе сборка
 *   запускалась бы дважды и в общем пуле.
 *
 * Значения импортируются из `vitest.config.ts`, а не переписаны в тесте:
 * проверяется то, что реально исполняет `vitest`.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config, { TEST_TIMEOUT_MS } from "../vitest.config.js";
import { PROJECT_LIMITS } from "./fixtures/main-timeout/vitest.config.js";
import { runNestedVitest } from "./helpers/nested-vitest.js";

/** Фикстура исполняет основные лимиты `npm test` на зависшем тесте. */
const MAIN_TIMEOUT_CONFIG = fileURLToPath(
  new URL("./fixtures/main-timeout/vitest.config.ts", import.meta.url),
);

interface ProjectTestConfig {
  readonly name?: string | undefined;
  readonly include?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
  readonly testTimeout?: number | undefined;
  readonly hookTimeout?: number | undefined;
  readonly maxWorkers?: number | undefined;
  readonly sequence?: { readonly groupOrder?: number | undefined } | undefined;
}

interface RootTestConfig {
  readonly testTimeout?: number | undefined;
  readonly hookTimeout?: number | undefined;
  readonly projects?: readonly { readonly test?: ProjectTestConfig }[] | undefined;
}

const rootTest = (config.test ?? {}) as RootTestConfig;
const projectTests = (rootTest.projects ?? []).map((project) => project.test ?? {});

/** Проект по имени: отсутствие проекта — ошибка конфигурации, а не пропуск. */
function project(name: string): ProjectTestConfig {
  const found = projectTests.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`в vitest.config.ts нет проекта «${name}»`);
  }
  return found;
}

function effectiveTestTimeout(entry: ProjectTestConfig): number {
  return entry.testTimeout ?? rootTest.testTimeout ?? 0;
}

function effectiveHookTimeout(entry: ProjectTestConfig): number {
  return entry.hookTimeout ?? rootTest.hookTimeout ?? 0;
}

describe("лимиты и параллелизм npm test (T-026)", () => {
  it("держит конечные лимиты: зависший тест падает, а не проходит", () => {
    // Бесконечность или 0 в Vitest означает «без таймаута»: зависший тест
    // тогда не упадёт никогда. Верхняя граница — чтобы лимит не превратился
    // в «ждать вечно» и не растянул прогон.
    for (const [label, value] of [
      ["testTimeout", rootTest.testTimeout],
      ["hookTimeout", rootTest.hookTimeout],
    ] as const) {
      expect(Number.isFinite(value), `${label} должен быть числом`).toBe(true);
      expect(value ?? 0).toBeGreaterThan(0);
    }
    expect(rootTest.testTimeout ?? 0).toBeLessThanOrEqual(60_000);
    expect(rootTest.hookTimeout ?? 0).toBeLessThanOrEqual(120_000);
  });

  it("разводит node, web и build по группам в этом порядке", () => {
    const node = project("node");
    const web = project("web");
    const build = project("build");
    const groupOrder = (entry: ProjectTestConfig): number =>
      entry.sequence?.groupOrder ?? 0;

    // Группы Vitest выполняет последовательно: node, затем web, затем сборка.
    expect(groupOrder(node)).toBeLessThan(groupOrder(web));
    expect(groupOrder(web)).toBeLessThan(groupOrder(build));
  });

  it("ограничивает параллелизм тяжёлых проектов и оставляет сборку одну", () => {
    for (const name of ["node", "web"] as const) {
      const workers = project(name).maxWorkers ?? 0;
      expect(workers, `${name}: maxWorkers`).toBeGreaterThanOrEqual(1);
      // Замер T-026: 5 воркеров (дефолт nproc-1) дал p95 10 с и 112 падений.
      expect(workers, `${name}: maxWorkers`).toBeLessThanOrEqual(2);
    }
    expect(project("build").maxWorkers).toBe(1);
  });

  it("даёт каждому проекту запас по testTimeout больше измеренного p99", () => {
    // Замер при 2 воркерах: node p99 1,6 с (максимум 9,7 с у теста остановки
    // процесса), web p95 2,3 с (максимум 6,2 с); полный прогон в той же среде
    // дал по файлам в 2,8 раза большие длительности — лимиты взяты с запасом.
    for (const name of ["node", "web", "build"] as const) {
      const entry = project(name);
      const testTimeout = effectiveTestTimeout(entry);
      const hookTimeout = effectiveHookTimeout(entry);
      expect(Number.isFinite(testTimeout), `${name}: testTimeout`).toBe(true);
      expect(testTimeout, `${name}: testTimeout`).toBeGreaterThanOrEqual(5_000);
      expect(testTimeout, `${name}: testTimeout`).toBeLessThanOrEqual(60_000);
      // Хук не должен падать раньше теста: beforeEach поднимает базу.
      expect(hookTimeout, `${name}: hookTimeout`).toBeGreaterThanOrEqual(
        testTimeout,
      );
      expect(Number.isFinite(hookTimeout), `${name}: hookTimeout`).toBe(true);
      expect(hookTimeout, `${name}: hookTimeout`).toBeLessThanOrEqual(240_000);
    }
  });

  it("даёт хуку сборки запас на реальный vite build", () => {
    // Внешний лимит `vite build` в гейте — 120 с, сам build занимает 21,2 с в
    // покое; hooTimeout проекта должен быть не меньше этих 120 с.
    expect(effectiveHookTimeout(project("build"))).toBeGreaterThanOrEqual(
      120_000,
    );
  });

  it("держит гейт сборки только в проекте build", () => {
    const node = project("node");
    const build = project("build");
    expect(build.include).toEqual(["test/web-build.test.ts"]);
    // Файл сборки не должен попадать ещё и в `node`: двойной запуск и
    // конкуренция с остальными тестами.
    expect(node.exclude ?? []).toContain("test/web-build.test.ts");
    for (const entry of projectTests) {
      if (entry.name === "build") {
        continue;
      }
      expect(entry.include ?? []).not.toContain("test/web-build.test.ts");
    }
  });

  it("основные лимиты 60 с и 30 с обрывают зависший тест, а не пропускают его", async () => {
    // Вложенный прогон (`test/fixtures/main-timeout`) берёт значения из этого
    // же `vitest.config.ts`: проверяем, что лимиты не разошлись с прогоном.
    expect(PROJECT_LIMITS.node.testTimeout).toBe(
      effectiveTestTimeout(project("node")),
    );
    expect(PROJECT_LIMITS.web.testTimeout).toBe(
      effectiveTestTimeout(project("web")),
    );
    expect(PROJECT_LIMITS.node.testTimeout).toBe(TEST_TIMEOUT_MS.node);
    expect(PROJECT_LIMITS.web.testTimeout).toBe(TEST_TIMEOUT_MS.web);

    // Два зависших теста под настоящими лимитами проектов. Прогоны идут
    // параллельно, чтобы ожидание осталось ~60 с, а не 60+30.
    const [nodeRun, webRun] = await Promise.all([
      runNestedVitest(MAIN_TIMEOUT_CONFIG, { args: ["--project", "node"] }),
      runNestedVitest(MAIN_TIMEOUT_CONFIG, { args: ["--project", "web"] }),
    ]);

    expect(nodeRun.status, nodeRun.output).toBe(1);
    expect(nodeRun.output).toContain("Tests  1 failed");
    expect(nodeRun.output).toContain(
      `Test timed out in ${TEST_TIMEOUT_MS.node}ms.`,
    );

    expect(webRun.status, webRun.output).toBe(1);
    expect(webRun.output).toContain("Tests  1 failed");
    expect(webRun.output).toContain(
      `Test timed out in ${TEST_TIMEOUT_MS.web}ms.`,
    );
  }, 180_000);
});
