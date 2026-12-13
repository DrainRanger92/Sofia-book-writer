/**
 * Opt-in запуск настоящих инструментов деплоя (T-028).
 *
 * Офлайн-гейт `test/deploy-config.test.ts` разбирает артефакты самописными
 * парсерами и доказывает только подмножество YAML/Caddyfile/Dockerfile — он не
 * заменяет `docker compose config` и `caddy validate`. Этот helper запускает
 * настоящие инструменты (`npm run test:deploy` → `SOFIA_DEPLOY_TOOLS=1`) на
 * копиях артефактов во временном каталоге: боевой `deploy/.env` не читается и
 * не меняется, подстановка идёт из пустого шаблона.
 *
 * Безопасность:
 * - дочерний процесс получает только PATH/HOME/настройки Docker — значения
 *   секретов из окружения агента в инструменты не попадают (`toolEnv`);
 * - stdout/stderr перед попаданием в отчёт маскируются (`redactSecrets`),
 *   поэтому красный тест не печатает токены и строки подключения;
 * - каждый вызов ограничен таймаутом: по истечении — `SIGTERM`, затем
 *   `SIGKILL` через `KILL_GRACE_MS`, а в отчёте стоит пометка «таймаут»;
 * - `docker compose config` не требует живого демона (только CLI и плагин
 *   Compose), поэтому `detectDeployTools` проверяет их отдельно: машина с
 *   Docker CLI без запущенного демона всё равно выполняет реальную проверку,
 *   а не уходит в skip с неверной причиной.
 *
 * Отсутствие Docker/Caddy — не ошибка, а явный skip с причиной
 * (`detectDeployTools`): гейт opt-in и не входит в обычный `npm test`.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Корень `app/`: от него берутся артефакты деплоя. */
export const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Каталог артефактов деплоя (`Dockerfile`, compose, Caddyfile, `.env.example`). */
export const DEPLOY_DIR = resolve(APP_ROOT, "deploy");

/** Заведомо несуществующий домен: validate не запрашивает сертификат и DNS. */
export const APP_DOMAIN_FOR_VALIDATE = "sofia.example.test";

/**
 * Таймаут одного инструмента. `compose config` и `validate` укладываются в
 * секунды; 60 с — это `testTimeout` проекта `node` (T-026) и запас в десятки
 * раз, а не «на глаз». Первый `docker run caddy:2-alpine` укладывается в него
 * с запасом (образ уже в локальном кеше — сеть гейт не тянет).
 */
export const TOOL_TIMEOUT_MS = 60_000;

/**
 * Таймаут одного opt-in теста: 2× `TOOL_TIMEOUT_MS`, чтобы инструмент успел
 * быть остановлен по своему таймауту и отчёт («таймаут», stderr) попал в
 * сообщение теста, а не был срезан таймаутом Vitest. Контракт T-026 (node
 * 60 с) не ослабляется: это единственное место с внешним процессом.
 */
export const TOOL_TEST_TIMEOUT_MS = 120_000;

/** Сколько ждать после `SIGTERM`, прежде чем добить процесс `SIGKILL`. */
export const KILL_GRACE_MS = 5_000;

/**
 * Имена переменных, значения которых нельзя показывать и наследовать:
 * токены, ключи, пароли, строки подключения и `initData`.
 */
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|API_KEY|_KEY$|DATABASE_URL|INIT_DATA)/iu;

/** Переменные, которые нужны инструментам и не являются секретами. */
const ENV_PASSTHROUGH = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "XDG_RUNTIME_DIR",
  "SSH_AUTH_SOCK",
] as const;

/**
 * Окружение инструмента: только безопасные переменные процесса плюс явные
 * значения (например, `APP_DOMAIN`). Секретные имена отбрасываются и здесь:
 * compose не должен получить ключи из окружения агента.
 */
export function toolEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_PASSTHROUGH) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (SECRET_ENV_NAME.test(key)) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

/** Значения секретных переменных окружения — для маскировки в отчёте. */
export function collectSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 6 || !SECRET_ENV_NAME.test(key)) {
      continue;
    }
    values.push(value);
  }
  return [...new Set(values)].sort((left, right) => right.length - left.length);
}

/** Маскирует значения секретов в произвольном тексте инструмента. */
export function redactSecrets(
  text: string,
  values: readonly string[] = collectSecretValues(),
): string {
  return values.reduce((result, value) => result.split(value).join("[redacted]"), text);
}

export interface ToolRun {
  /** Команда без окружения — для сообщения об ошибке (значения не печатаются). */
  command: string;
  /**
   * Код выхода; `null` — процесс не запустился (`ENOENT`/`EACCES`) или был
   * остановлен сигналом по таймауту (тогда `timedOut === true`).
   */
  status: number | null;
  stdout: string;
  stderr: string;
  /** Процесс не завершился за `timeoutMs` и был остановлен. */
  timedOut: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Задержка между `SIGTERM` и `SIGKILL` (в тестах меньше боевого). */
  killGraceMs?: number;
}

/**
 * Запускает команду без шелла и собирает stdout/stderr. Не бросает на `ENOENT`
 * и ненулевом коде: решение «skip или красный тест» принимает вызывающий.
 * Зависший процесс останавливается: `SIGTERM`, затем `SIGKILL` через
 * `killGraceMs`; `timedOut` отличает таймаут от ошибки запуска, чтобы отчёт не
 * выглядел одинаково.
 */
export function runTool(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<ToolRun> {
  const display = [command, ...args].join(" ");
  const timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (status: number | null, extraError = ""): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolvePromise({ command: display, status, stdout, stderr: `${stderr}${extraError}`, timedOut });
    };
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? toolEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      // Инструмент может игнорировать SIGTERM (или ждать сеть); без эскалации
      // прогон упрётся в таймаут теста и не оставит внятного отчёта.
      killTimer = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(null, `\n${error.message}`));
    child.on("close", (status) =>
      finish(
        status,
        timedOut ? `\nпревышен таймаут ${timeoutMs} мс: процесс остановлен` : "",
      ),
    );
  });
}

/** Красный отчёт инструмента: команда, код/таймаут и stderr/stdout без секретов. */
export function formatToolFailure(
  run: ToolRun,
  values: readonly string[] = collectSecretValues(),
): string {
  const command = redactSecrets(run.command, values);
  const summary = run.timedOut
    ? `инструмент не завершился за отведённое время и остановлен по таймауту: ${command}`
    : run.status === null
      ? `инструмент не запустился (нет кода выхода): ${command}`
      : `инструмент завершился с кодом ${run.status}: ${command}`;
  const parts = [summary];
  const stderr = redactSecrets(run.stderr.trim(), values);
  const stdout = redactSecrets(run.stdout.trim(), values);
  if (stderr !== "") {
    parts.push(`stderr:\n${stderr}`);
  }
  if (stdout !== "") {
    parts.push(`stdout:\n${stdout}`);
  }
  return parts.join("\n");
}

/** Бросает с отчётом без секретов, если инструмент не завершился успешно. */
export function assertToolSuccess(
  run: ToolRun,
  values: readonly string[] = collectSecretValues(),
): void {
  // Таймаут — провал, даже если процесс успел выйти с кодом 0 на границе:
  // проверка не должна становиться зелёной по случайности.
  if (run.timedOut || run.status !== 0) {
    throw new Error(formatToolFailure(run, values));
  }
}

export interface ToolAvailability {
  available: boolean;
  /** Причина отказа — попадает в название пропущенного теста. */
  reason?: string;
}

export interface DeployTools {
  /** Живой демон Docker: нужен только для `docker run … caddy:2-alpine`. */
  docker: ToolAvailability;
  /**
   * CLI Docker + плагин Compose. `docker compose config` работает без демона,
   * поэтому проверка не должна зависеть от `docker info`.
   */
  compose: ToolAvailability;
  caddy: ToolAvailability & { provider?: "binary" | "docker" };
}

/** Проверка одной команды: доступность и причина. Подменяется в тестах. */
export type ProbeFn = (command: string, args: readonly string[]) => ToolAvailability;

const probe: ProbeFn = (command, args) => {
  const result = spawnSync(command, [...args], {
    env: toolEnv(),
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.error !== undefined) {
    return { available: false, reason: `${command} недоступен: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = redactSecrets(`${result.stderr ?? ""}${result.stdout ?? ""}`.trim());
    return {
      available: false,
      reason: `${command} ${args.join(" ")} завершился с кодом ${result.status ?? "null"}${
        detail === "" ? "" : `: ${detail}`
      }`,
    };
  }
  return { available: true };
};

const unavailable = (reason: string): ToolAvailability => ({ available: false, reason });

/**
 * Что доступно на машине. Docker CLI, плагин Compose и демон проверяются
 * раздельно: `docker --version` работает без демона, `docker compose version`
 * (как и `compose config`) — тоже, а демон нужен только для `docker run`
 * образа `caddy:2-alpine`. Раньше проверка требовала демон для compose и на
 * машине с CLI без запущенного демона реальная проверка молча уходила в skip
 * с неверной причиной «docker недоступен».
 *
 * Caddy берётся из PATH, иначе из локально загруженного образа `caddy:2-alpine`
 * (тянуть образ из сети opt-in гейт не должен).
 */
export function detectDeployTools(probeFn: ProbeFn = probe): DeployTools {
  const dockerCli = probeFn("docker", ["--version"]);
  const cliReason = dockerCli.available
    ? undefined
    : (dockerCli.reason ?? "docker CLI недоступен");
  const docker: ToolAvailability = dockerCli.available
    ? probeFn("docker", ["info", "--format", "{{.ServerVersion}}"])
    : unavailable(cliReason ?? "docker CLI недоступен");
  const compose: ToolAvailability = dockerCli.available
    ? probeFn("docker", ["compose", "version"])
    : unavailable(cliReason ?? "docker CLI недоступен");

  const binary = probeFn("caddy", ["version"]);
  let caddy: DeployTools["caddy"];
  if (binary.available) {
    caddy = { available: true, provider: "binary" };
  } else if (docker.available) {
    const image = probeFn("docker", ["image", "inspect", "caddy:2-alpine"]);
    caddy = image.available
      ? { available: true, provider: "docker" }
      : unavailable(
          `caddy нет в PATH, образ caddy:2-alpine не загружен: ${image.reason ?? "нет"}`,
        );
  } else {
    caddy = unavailable(
      `caddy нет в PATH; демон Docker недоступен: ${docker.reason ?? "нет"}`,
    );
  }

  return { docker, compose, caddy };
}

export interface DeployWorkspace {
  /** Временный корень `app/` — build context `..` из compose. */
  root: string;
  /** Копия `deploy/` внутри временного каталога. */
  deployDir: string;
  cleanup(): void;
}

export interface DeployWorkspaceOptions {
  /** Откуда копировать артефакты (по умолчанию боевой `deploy/`). Для тестов. */
  sourceDir?: string;
  /** Куда создавать временный каталог (по умолчанию `os.tmpdir()`). Для тестов. */
  tmpRoot?: string;
}

/**
 * Копии артефактов во временном каталоге: `<tmp>/app/deploy/…` и пустой `.env`
 * из `.env.example` (все значения пустые). Боевой `deploy/.env` не читается.
 * При сбое копирования каталог удаляется здесь же: вызывающий получит ошибку
 * и не должен помнить про очистку несостоявшегося workspace.
 */
export function prepareDeployWorkspace(options: DeployWorkspaceOptions = {}): DeployWorkspace {
  const sourceDir = options.sourceDir ?? DEPLOY_DIR;
  const root = mkdtempSync(join(options.tmpRoot ?? tmpdir(), "sofia-deploy-tools-"));
  try {
    const deployDir = join(root, "app", "deploy");
    mkdirSync(deployDir, { recursive: true });
    for (const name of ["Dockerfile", "docker-compose.yml", "Caddyfile", ".env.example"]) {
      copyFileSync(join(sourceDir, name), join(deployDir, name));
    }
    copyFileSync(join(sourceDir, ".env.example"), join(deployDir, ".env"));
    return {
      root,
      deployDir,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** `docker compose config --quiet` в каталоге копий (подстановка из `.env`). */
export function composeConfig(workspace: DeployWorkspace): Promise<ToolRun> {
  return runTool("docker", ["compose", "config", "--quiet"], {
    cwd: workspace.deployDir,
    env: toolEnv(),
  });
}

/**
 * `caddy validate` настоящим Caddy: локальный бинарник или образ
 * `caddy:2-alpine` из локального кеша. `APP_DOMAIN` обязателен — иначе
 * `{$APP_DOMAIN}` подставится пустым адресом сайта.
 */
export function caddyValidate(
  workspace: DeployWorkspace,
  provider: "binary" | "docker",
  options: { appDomain?: string; caddyfilePath?: string } = {},
): Promise<ToolRun> {
  const appDomain = options.appDomain ?? APP_DOMAIN_FOR_VALIDATE;
  const caddyfilePath = options.caddyfilePath ?? join(workspace.deployDir, "Caddyfile");
  if (provider === "binary") {
    return runTool("caddy", ["validate", "--config", caddyfilePath, "--adapter", "caddyfile"], {
      cwd: workspace.deployDir,
      env: { ...toolEnv(), APP_DOMAIN: appDomain },
    });
  }
  return runTool(
    "docker",
    [
      "run",
      "--rm",
      "-e",
      `APP_DOMAIN=${appDomain}`,
      "-v",
      `${caddyfilePath}:/etc/caddy/Caddyfile:ro`,
      "caddy:2-alpine",
      "caddy",
      "validate",
      "--config",
      "/etc/caddy/Caddyfile",
      "--adapter",
      "caddyfile",
    ],
    { env: toolEnv() },
  );
}
