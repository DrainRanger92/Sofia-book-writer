import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Корень `app/`: там лежат package.json и скрипты migrate/latency. */
export const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const COMMAND_TIMEOUT_MS = 30_000;

/**
 * Запускает npm-скрипт в отдельном процессе с изолированным окружением:
 * `DATABASE_URL`/`TEST_DATABASE_URL` удаляются, тест задаёт их сам. Гейт не
 * должен зависеть от локального `.env`, поэтому вызывающий код может передать
 * пустую строку — config считает её незаданной.
 */
export async function runNpmScript(
  script: string,
  args: readonly string[] = [],
  env: Record<string, string | undefined> = {},
): Promise<CommandResult> {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  delete merged["DATABASE_URL"];
  delete merged["TEST_DATABASE_URL"];
  Object.assign(merged, { NODE_ENV: "test", LOG_LEVEL: "error" }, env);
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) {
      delete merged[key];
    }
  }

  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn("npm", ["run", "--silent", script, "--", ...args], {
      cwd: APP_ROOT,
      env: merged,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`npm run ${script} не завершился за ${COMMAND_TIMEOUT_MS / 1000} с`));
    }, COMMAND_TIMEOUT_MS);

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** Запускает `npm run migrate`; сеть, токены и локальный `.env` не нужны. */
export async function runMigrateCommand(
  env: Record<string, string | undefined> = {},
): Promise<CommandResult> {
  return runNpmScript("migrate", [], env);
}
