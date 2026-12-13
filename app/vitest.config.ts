import { configDefaults, defineConfig } from "vitest/config";

/**
 * Три проекта Vitest (specs/003-tma/plan.md §11, T-026):
 * - `node` — серверные тесты `test` (glob `*.test.ts`) без DOM и без сети;
 * - `web` — UI-тесты `web/src` (glob `*.test.(ts|tsx)`) в jsdom, тоже без сети:
 *   `fetch`/XHR/адаптер Telegram подменяются фейками;
 * - `build` — гейт реальной сборки `test/web-build.test.ts` (`vite build`).
 *   Отдельный проект, потому что сборка — самая тяжёлая операция прогона.
 *
 * Гейты не зависят от сети, токенов и локального `.env`.
 *
 * Почему лимиты и параллелизм именно такие (T-026, замеры цикла 27 на среде
 * 6 vCPU / 4 ГБ с параллельной нагрузкой):
 *
 * 1. Дефолты `testTimeout` 5 с и `hookTimeout` 10 с не покрывают реальные
 *    длительности. С `maxWorkers` по числу CPU (по умолчанию nproc-1 = 5,
 *    то есть 73 файла вперемешку, включая настоящий `vite build`) замер дал
 *    по `node`-тестам p50 0,84 с, p90 7,7 с, p95 10 с, p99 21 с, а один
 *    `beforeEach` (`createTestApp` → `pg-mem` + миграции) вышел за 120 с:
 *    процессы конкурируют за CPU и память, таймер теста срабатывает раньше,
 *    чем событие цикла успевает выполниться. Итог — 112 упавших тестов из 803
 *    за 958 с, состав разный от прогона к прогону (5 с против p90 7,7 с).
 * 2. `maxWorkers: 2` на проект убирает конкуренцию: тот же `node`-набор даёт
 *    p50 42 мс, p95 0,65 с, p99 1,6 с, максимум 9,7 с (тест остановки
 *    процесса, который сам ждёт `npm run dev` до 10 с) и 0 падений; `web` —
 *    p50 103 мс, p95 2,3 с, максимум 6,2 с. Это и есть замер, по которому
 *    выбраны лимиты.
 * 3. `testTimeout` 60 с (`node`) — 6,2× худшего законного теста и 38× p99;
 *    `web` 30 с — 4,8× худшего законного UI-теста и 13× p95. Запас нужен
 *    потому, что разброс среды больше калибровочного: полный прогон с этими
 *    же воркерами дал по файлам в 2,8 раза большие длительности, чем замер
 *    (например, `owner-isolation.test.ts` — 39,3 с на 17 тестов). Зависший
 *    тест по-прежнему падает: `test/test-timeouts.test.ts` проверяет сами
 *    значения лимитов, а вложенный прогон `test/fixtures/main-timeout` с этими
 *    же числами подтверждает, что зависший `it` падает через 60 с (node) и
 *    30 с (web), а не проходит (доказательство стоит ~60 с прогона).
 * 4. `hookTimeout` 90 с (`node`) / 45 с (`web`) — 1,5× `testTimeout`: `beforeEach`
 *    поднимает `pg-mem` и применяет миграции (30–50 мс, первый запуск 1,1 с),
 *    но под нагрузкой хуки выходили за 10 с. Так сбой хука не выглядит
 *    таймаутом теста, и при этом зависший хук всё равно падает.
 * 5. Порядок групп `sequence.groupOrder` node → web → build (Vitest выполняет
 *    группы последовательно, у каждой свой пул): реальный `vite build`
 *    занимает 21,2 с на свободной машине и не должен конкурировать с 73
 *    тестовыми файлами; после `web` он остаётся единственной задачей прогона
 *    (`maxWorkers: 1`). `build` монополизирует пул ещё и затем, чтобы скан
 *    бандла не шёл одновременно с `jsdom`-тестами.
 * 6. `test/web-build.test.ts` исключён из `node`: иначе тот же файл попал бы в
 *    два проекта и сборка запускалась бы дважды.
 */

/** Лимиты прогона: их проверяет `test/test-timeouts.test.ts`. */
export const TEST_TIMEOUT_MS = {
  node: 60_000,
  web: 30_000,
  build: 60_000,
} as const;

export const HOOK_TIMEOUT_MS = {
  node: 90_000,
  web: 45_000,
  build: 240_000,
} as const;

/** Параллелизм тяжёлых проектов (`node`/`web`) и одиночной сборки. */
export const MAX_WORKERS = {
  node: 2,
  web: 2,
  build: 1,
} as const;

/** Порядок групп: node, затем web, затем сборка. */
export const GROUP_ORDER = {
  node: 0,
  web: 1,
  build: 2,
} as const;

export default defineConfig({
  test: {
    // Базовые значения для одиночных запусков без `projects`: те же, что у
    // `node`, — самые тяжёлые тесты живут именно там.
    testTimeout: TEST_TIMEOUT_MS.node,
    hookTimeout: HOOK_TIMEOUT_MS.node,
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["test/**/*.test.ts"],
          // Сборка — отдельный проект `build`, иначе файл попадёт в два проекта.
          exclude: [...configDefaults.exclude, "test/web-build.test.ts"],
          maxWorkers: MAX_WORKERS.node,
          sequence: { groupOrder: GROUP_ORDER.node },
          testTimeout: TEST_TIMEOUT_MS.node,
          hookTimeout: HOOK_TIMEOUT_MS.node,
          clearMocks: true,
        },
      },
      {
        test: {
          name: "web",
          environment: "jsdom",
          include: ["web/src/**/*.test.{ts,tsx}"],
          setupFiles: ["web/src/test/setup.ts"],
          maxWorkers: MAX_WORKERS.web,
          sequence: { groupOrder: GROUP_ORDER.web },
          testTimeout: TEST_TIMEOUT_MS.web,
          hookTimeout: HOOK_TIMEOUT_MS.web,
          clearMocks: true,
        },
      },
      {
        test: {
          name: "build",
          environment: "node",
          include: ["test/web-build.test.ts"],
          maxWorkers: MAX_WORKERS.build,
          sequence: { groupOrder: GROUP_ORDER.build },
          testTimeout: TEST_TIMEOUT_MS.build,
          // `beforeAll` гейта собирает `vite build` (21,2 с в покое, внешний
          // лимит сборки 120 с): хуку нужен запас больше `testTimeout`.
          hookTimeout: HOOK_TIMEOUT_MS.build,
          clearMocks: true,
        },
      },
    ],
  },
});
