/**
 * Вложенный прогон Vitest отдельным процессом (T-026).
 *
 * Нужен там, где проверяется поведение самого раннера — таймауты тестов и
 * каскад гигиены (`test/test-timeouts.test.ts`,
 * `test/test-timeouts-hygiene.test.ts`), — а не код приложения. Один и тот же
 * запуск используется обоими тестами, чтобы не дублировать `spawn`,
 * окружение и поиск исполняемого файла.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Корень `app/`: от него запускаются вложенные прогоны. */
export const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const VITEST_BIN = join(
  dirname(createRequire(import.meta.url).resolve("vitest")),
  "vitest.mjs",
);

export interface NestedRun {
  status: number | null;
  output: string;
}

/** Окружение вложенного прогона не должно наследовать состояние пула Vitest. */
function nestedEnv(extraEnv: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extraEnv };
  for (const key of [
    "VITEST",
    "VITEST_POOL_ID",
    "VITEST_WORKER_ID",
    "VITEST_MAX_THREADS",
    "VITEST_MIN_THREADS",
  ]) {
    delete env[key];
  }
  return env;
}

export interface NestedVitestOptions {
  /** Дополнительные переменные окружения вложенного прогона. */
  env?: Readonly<Record<string, string>>;
  /** Дополнительные аргументы CLI (например, `--project node`). */
  args?: readonly string[];
}

/**
 * Запускает `vitest run --config <config>` и собирает stdout+stderr.
 * Прогон намеренно может быть красным: тесты-фикстуры проверяют отказы.
 */
export function runNestedVitest(
  configPath: string,
  options: NestedVitestOptions = {},
): Promise<NestedRun> {
  if (!existsSync(VITEST_BIN)) {
    throw new Error(`не найден исполняемый файл Vitest: ${VITEST_BIN}`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        VITEST_BIN,
        "run",
        "--config",
        configPath,
        "--no-color",
        ...(options.args ?? []),
      ],
      {
        cwd: APP_ROOT,
        env: nestedEnv(options.env ?? {}),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}
