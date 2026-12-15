/**
 * Офлайн-гейт скриптов стенда на Linux-телефоне без контейнеров (T-003 спеки 005).
 *
 * Каждый тест собирает временный каталог приложения с копией `stand.sh` и
 * `.env.example`, фейковыми `node`/`npm`/`initdb`/`pg_ctl`/`psql`/`cloudflared`
 * и фейковым приложением `dist/index.js` (настоящий Node.js HTTP-сервер на
 * loopback). Сеть, Docker, живой Postgres и токены не нужны: PATH ограничен
 * фейковыми бинарниками и стандартными утилитами, реальный `docker` в PATH
 * подменён ловушкой.
 *
 * Проверяется поведение, а не текст: отсутствие зависимости, установка →
 * запуск → `/health`/`/ready`, идемпотентность restart/update, сохранение
 * env/данных/БД, ошибка сборки и ошибка готовности при update (откат),
 * занятый порт, недоступный Postgres, таймаут, права 0600, маскирование
 * секретов в выводе и логе, отсутствие процессов-сирот (скан `/proc` по cwd
 * временного каталога) и отсутствие вызова Docker.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PHONE_DIR = resolve(APP_ROOT, "deploy/phone");
const STAND_SCRIPT = resolve(PHONE_DIR, "stand.sh");
const ENV_EXAMPLE = readFileSync(resolve(PHONE_DIR, ".env.example"), "utf8");
const PHONE_README = readFileSync(resolve(PHONE_DIR, "README.md"), "utf8");
const GITIGNORE = readFileSync(resolve(APP_ROOT, ".gitignore"), "utf8");
const REAL_NODE = process.execPath;

const FAKE_TELEGRAM_TOKEN = "fake-telegram-token-value";
const FAKE_GROQ_KEY = "fake-groq-key-value";
const FAKE_OPENCODE_KEY = "fake-opencode-key-value";
const FAKE_SESSION = "fake-opencode-session-value";
const FAKE_DB_PASSWORD = "fake-db-password-value";
const DB_NAME = "sofia_stand";
const DB_USER = "sofia";

const FAKE_APP_SOURCE = `import http from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.APP_PORT || process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/ready") {
    const failing = existsSync(join(here, "ready-fail"));
    const code = failing ? 503 : 200;
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: failing ? "not_ready" : "ready" }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.listen(port, host, () => {
  console.log("fake app listening on " + host + ":" + port);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;

const NODE_FAKE = `#!/usr/bin/env bash
if [ "$#" -gt 0 ] && [ "$1" = "--version" ]; then
  echo "v22.11.0"
  exit 0
fi
exec "${REAL_NODE}" "$@"
`;

const NPM_FAKE = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "npm $*" >> "$FAKE_LOG"
if [ "$#" -eq 0 ]; then exit 1; fi
case "$1" in
  --version) echo "10.9.0"; exit 0 ;;
  ci)
    if [ -f "$FAKE_CONTROL_DIR/fail-ci" ]; then
      echo "npm ci: ошибка (fake)" >&2
      exit 1
    fi
    exit 0
    ;;
  run)
    if [ "$#" -ge 2 ] && [ "$2" = "build" ]; then
      if [ -f "$FAKE_CONTROL_DIR/fail-build" ]; then
        echo "build: ошибка (fake)" >&2
        exit 1
      fi
      if [ -f "$FAKE_CONTROL_DIR/break-ready" ]; then
        : > "$FAKE_APP_DIR/dist/ready-fail"
      fi
      echo "fake build ok"
      exit 0
    fi
    echo "npm run: не поддерживается (fake)" >&2
    exit 1
    ;;
  *)
    echo "npm: не поддерживается (fake)" >&2
    exit 1
    ;;
esac
`;

const INITDB_FAKE = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "initdb $*" >> "$FAKE_LOG"
dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -D) dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -z "$dir" ]; then
  echo "initdb: не задан -D" >&2
  exit 1
fi
if [ -f "$FAKE_CONTROL_DIR/fail-initdb" ]; then
  echo "initdb: ошибка (fake)" >&2
  exit 1
fi
mkdir -p "$dir/base"
echo "16" > "$dir/PG_VERSION"
exit 0
`;

const PG_CTL_FAKE = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "pg_ctl $*" >> "$FAKE_LOG"
dir=""
action=""
logfile=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -D) dir="$2"; shift 2 ;;
    --pgdata) dir="$2"; shift 2 ;;
    -l) logfile="$2"; shift 2 ;;
    -o) shift 2 ;;
    -m) shift 2 ;;
    status|start|stop|restart) action="$1"; shift ;;
    *) shift ;;
  esac
done
if [ -z "$dir" ]; then
  echo "pg_ctl: не задан -D" >&2
  exit 1
fi
pidfile="$dir/postmaster.pid"

is_alive() {
  local p="$1" state=""
  kill -0 "$p" 2>/dev/null || return 1
  if [ -r "/proc/$p/stat" ]; then
    read -r _ _ state _ < "/proc/$p/stat" 2>/dev/null || true
    if [ "$state" = "Z" ]; then return 1; fi
  fi
  return 0
}

running() {
  if [ -f "$pidfile" ]; then
    local p
    p="$(head -n 1 "$pidfile" 2>/dev/null || true)"
    if [ -n "$p" ] && is_alive "$p"; then return 0; fi
  fi
  return 1
}

case "$action" in
  status)
    if running; then
      echo "pg_ctl: server is running"
      exit 0
    fi
    echo "pg_ctl: no server running" >&2
    exit 3
    ;;
  start)
    if running; then
      echo "pg_ctl: another server might be running"
      exit 0
    fi
    if [ ! -f "$dir/PG_VERSION" ]; then
      echo "pg_ctl: directory is not a database cluster" >&2
      exit 1
    fi
    if [ -f "$FAKE_CONTROL_DIR/fail-pg-start" ]; then
      echo "pg_ctl: could not start server" >&2
      exit 1
    fi
    if [ -n "$logfile" ]; then
      echo "fake postgres started" >> "$logfile"
    fi
    nohup sleep 300 >/dev/null 2>&1 &
    pid=$!
    echo "$pid" > "$pidfile"
    echo "pg_started $pid" >> "$FAKE_LOG"
    echo "pg_ctl: server started"
    exit 0
    ;;
  stop)
    if ! running; then
      echo "pg_ctl: no server running" >&2
      exit 0
    fi
    pid="$(head -n 1 "$pidfile")"
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while is_alive "$pid" && [ "$i" -lt 50 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    if is_alive "$pid"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
    echo "pg_ctl: server stopped"
    exit 0
    ;;
  *)
    echo "pg_ctl: неизвестное действие" >&2
    exit 1
    ;;
esac
`;

const PSQL_FAKE = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "psql $*" >> "$FAKE_LOG"
if [ "$#" -gt 0 ] && [ "$1" = "--version" ]; then
  echo "psql (PostgreSQL) 16.4"
  exit 0
fi
if [ -f "$FAKE_CONTROL_DIR/fail-pg-ready" ]; then
  echo "psql: error: connection to server failed" >&2
  exit 2
fi
mkdir -p "$FAKE_PG_STATE"
query=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h) shift 2 ;;
    -p) shift 2 ;;
    -U) shift 2 ;;
    -d) shift 2 ;;
    -tAc) query="$2"; shift 2 ;;
    -c) query="$2"; shift 2 ;;
    -v|-X|-q|-t) shift ;;
    *) shift ;;
  esac
done
if [ -z "$query" ]; then
  query="$(cat)"
fi
case "$query" in
  *pg_database*)
    name="$(printf '%s' "$query" | sed -n "s/.*datname *= *'\([^']*\)'.*/\1/p")"
    if [ -n "$name" ] && [ -f "$FAKE_PG_STATE/db_$name" ]; then echo "1"; fi
    exit 0
    ;;
  *pg_roles*)
    name="$(printf '%s' "$query" | sed -n "s/.*rolname *= *'\([^']*\)'.*/\1/p")"
    if [ -n "$name" ] && [ -f "$FAKE_PG_STATE/role_$name" ]; then echo "1"; fi
    exit 0
    ;;
  *"SELECT 1"*)
    echo "1"
    exit 0
    ;;
  *"CREATE DATABASE"*)
    name="$(printf '%s' "$query" | sed -n 's/.*CREATE DATABASE "\([^"]*\)".*/\1/p')"
    if [ -z "$name" ]; then
      name="$(printf '%s' "$query" | sed -n 's/.*CREATE DATABASE \([A-Za-z0-9_]*\).*/\1/p')"
    fi
    : > "$FAKE_PG_STATE/db_$name"
    exit 0
    ;;
  *"CREATE ROLE"*)
    name="$(printf '%s' "$query" | sed -n 's/.*CREATE ROLE "\([^"]*\)".*/\1/p')"
    if [ -z "$name" ]; then
      name="$(printf '%s' "$query" | sed -n 's/.*CREATE ROLE \([A-Za-z0-9_]*\).*/\1/p')"
    fi
    : > "$FAKE_PG_STATE/role_$name"
    exit 0
    ;;
  *"ALTER ROLE"*) exit 0 ;;
esac
exit 0
`;

const CLOUDFLARED_FAKE = String.raw`#!/usr/bin/env bash
echo "cloudflared $*" >> "$FAKE_LOG"
if [ "$#" -gt 0 ] && [ "$1" = "--version" ]; then
  echo "cloudflared version 2025.1.0"
  exit 0
fi
exit 0
`;

const DOCKER_TRAP = String.raw`#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_DOCKER_LOG"
echo "docker запрещён в стенде (trap)" >&2
exit 1
`;

const SAFE_TOOLS = [
  "bash",
  "sh",
  "mkdir",
  "chmod",
  "cp",
  "rm",
  "mv",
  "cat",
  "tail",
  "tr",
  "sleep",
  "kill",
  "nohup",
  "head",
  "dirname",
  "grep",
  "sed",
  "awk",
  "env",
  "true",
  "false",
  "touch",
] as const;

const FAKE_TOOLS: Readonly<Record<string, string>> = {
  node: NODE_FAKE,
  npm: NPM_FAKE,
  initdb: INITDB_FAKE,
  pg_ctl: PG_CTL_FAKE,
  psql: PSQL_FAKE,
  cloudflared: CLOUDFLARED_FAKE,
  docker: DOCKER_TRAP,
  "docker-compose": DOCKER_TRAP,
};

interface Fixture {
  readonly root: string;
  readonly appDir: string;
  readonly phoneDir: string;
  readonly binDir: string;
  readonly safeBin: string;
  readonly controlDir: string;
  readonly pgStateDir: string;
  readonly fakeLog: string;
  readonly dockerLog: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  cleanup(): void;
}

const fixtures: Fixture[] = [];

afterAll(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
});

function resolveSystemTool(name: string): string | undefined {
  const dirs = [
    ...(process.env["PATH"] ?? "").split(":"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(path, 0o755);
}

function createFixture(options: { omitTools?: readonly string[] } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sofia-phone-stand-"));
  const appDir = join(root, "app");
  const phoneDir = join(appDir, "deploy/phone");
  const binDir = join(root, "bin");
  const safeBin = join(root, "safe-bin");
  const controlDir = join(root, "control");
  const pgStateDir = join(root, "pg-state");
  const fakeLog = join(root, "fake.log");
  const dockerLog = join(root, "docker.log");

  for (const dir of [
    phoneDir,
    binDir,
    safeBin,
    controlDir,
    pgStateDir,
    join(appDir, "dist"),
    join(appDir, "web/dist"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  writeExecutable(join(phoneDir, "stand.sh"), readFileSync(STAND_SCRIPT, "utf8"));
  writeFileSync(join(phoneDir, ".env.example"), ENV_EXAMPLE, "utf8");
  writeFileSync(
    join(appDir, "package.json"),
    JSON.stringify({ name: "fake-sofia-app", private: true, type: "module" }) + "\n",
    "utf8",
  );
  writeFileSync(join(appDir, "dist/index.js"), FAKE_APP_SOURCE, "utf8");
  writeFileSync(join(appDir, "web/dist/index.html"), "<!doctype html><title>fake</title>\n", "utf8");

  for (const tool of SAFE_TOOLS) {
    const source = resolveSystemTool(tool);
    if (source === undefined) continue;
    const target = join(safeBin, tool);
    if (!existsSync(target)) {
      try {
        symlinkSync(source, target);
      } catch {
        // утилита уже есть в safe-bin или недоступна — не критично для теста
      }
    }
  }
  for (const [name, content] of Object.entries(FAKE_TOOLS)) {
    if (options.omitTools?.includes(name)) continue;
    writeExecutable(join(binDir, name), content);
  }

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: `${binDir}:${safeBin}`,
    HOME: root,
    TMPDIR: root,
    LANG: "C.UTF-8",
    FAKE_LOG: fakeLog,
    FAKE_DOCKER_LOG: dockerLog,
    FAKE_CONTROL_DIR: controlDir,
    FAKE_APP_DIR: appDir,
    FAKE_PG_STATE: pgStateDir,
    SOFIA_STAND_START_TIMEOUT_SEC: "2",
    SOFIA_STAND_PG_WAIT_SEC: "1",
    SOFIA_STAND_STOP_TIMEOUT_SEC: "2",
    SOFIA_STAND_HEALTH_TIMEOUT_MS: "500",
  };

  const fixture: Fixture = {
    root,
    appDir,
    phoneDir,
    binDir,
    safeBin,
    controlDir,
    pgStateDir,
    fakeLog,
    dockerLog,
    baseEnv,
    cleanup() {
      for (const pid of findFixtureProcesses(root)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // процесс уже завершился
        }
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

function findFixtureProcesses(root: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${entry}/cwd`);
      if (cwd !== root && !cwd.startsWith(`${root}/`)) continue;
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (cmdline.length > 0) {
        pids.push(pid);
      }
    } catch {
      // процесс исчез или нет доступа к /proc/<pid>/cwd
    }
  }
  return pids;
}

async function waitForNoProcesses(root: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (findFixtureProcesses(root).length === 0) return;
    await delay(50);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.split(" ")[2];
    return state !== "Z";
  } catch {
    return true;
  }
}

function writeEnvFile(
  fixture: Fixture,
  options: {
    appPort: number;
    pgPort: number;
    extra?: Readonly<Record<string, string>>;
  },
): string {
  const databaseUrl = [
    "postgres://",
    DB_USER,
    ":",
    FAKE_DB_PASSWORD,
    "@127.0.0.1:",
    String(options.pgPort),
    "/",
    DB_NAME,
  ].join("");
  const values: Record<string, string> = {
    TELEGRAM_BOT_TOKEN: FAKE_TELEGRAM_TOKEN,
    TELEGRAM_BOT_USERNAME: "sofia_test_bot",
    GROQ_API_KEY: FAKE_GROQ_KEY,
    OPENCODE_GO_API_KEY: FAKE_OPENCODE_KEY,
    OPENCODE_GO_MODEL: "deepseek-v4.1-flash",
    OPENCODE_GO_SESSION: FAKE_SESSION,
    DATABASE_URL: databaseUrl,
    DATABASE_SSL: "disable",
    APP_PORT: String(options.appPort),
    PORT: "",
    HOST: "127.0.0.1",
    TMA_PUBLIC_URL: "",
    TMA_STATIC_DIR: "",
    AUDIO_DIR: "./data/audio",
    EXPORT_DIR: "./data/exports",
    AUDIO_TTL_HOURS: "",
    PENDING_TTL_MINUTES: "",
    LOG_LEVEL: "info",
    NODE_ENV: "production",
    ASR_PROVIDER: "",
    LLM_PROVIDER: "",
    ASR_TIMEOUT_MS: "",
    LLM_TIMEOUT_MS: "",
    ...options.extra,
  };
  const seen = new Set<string>();
  const lines = ENV_EXAMPLE.split(/\r?\n/).map((line) => {
    if (!/^[A-Z][A-Z0-9_]*=$/.test(line)) return line;
    const key = line.slice(0, -1);
    seen.add(key);
    return `${key}=${values[key] ?? ""}`;
  });
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (!seen.has(key)) {
      lines.push(`${key}=${value}`);
    }
  }
  const envPath = join(fixture.phoneDir, ".env");
  writeFileSync(envPath, lines.join("\n") + "\n", { mode: 0o600 });
  chmodSync(envPath, 0o600);
  return envPath;
}

function getSecretValues(pgPort: number): string[] {
  const databaseUrl = [
    "postgres://",
    DB_USER,
    ":",
    FAKE_DB_PASSWORD,
    "@127.0.0.1:",
    String(pgPort),
    "/",
    DB_NAME,
  ].join("");
  return [
    FAKE_TELEGRAM_TOKEN,
    FAKE_GROQ_KEY,
    FAKE_OPENCODE_KEY,
    FAKE_SESSION,
    FAKE_DB_PASSWORD,
    databaseUrl,
  ];
}

interface StandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
}

function runStand(
  fixture: Fixture,
  args: readonly string[],
  options: { env?: Readonly<Record<string, string>>; timeoutMs?: number } = {},
): StandResult {
  const result = spawnSync(resolve(fixture.phoneDir, "stand.sh"), [...args], {
    cwd: fixture.appDir,
    env: { ...fixture.baseEnv, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
  });
  if (result.error) {
    throw result.error;
  }
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { status: result.status, stdout, stderr, output: `${stdout}\n${stderr}` };
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("не удалось получить свободный порт"));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

function fakeLogText(fixture: Fixture): string {
  return existsSync(fixture.fakeLog) ? readFileSync(fixture.fakeLog, "utf8") : "";
}

function countFakeLog(fixture: Fixture, prefix: string): number {
  return fakeLogText(fixture)
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(prefix)).length;
}

function readPid(fixture: Fixture): string {
  return readFileSync(join(fixture.phoneDir, "state/run/app.pid"), "utf8").trim();
}

async function prepareInstalled(): Promise<{
  fixture: Fixture;
  appPort: number;
  pgPort: number;
  envPath: string;
}> {
  const fixture = createFixture();
  const appPort = await getFreePort();
  const pgPort = await getFreePort();
  const envPath = writeEnvFile(fixture, { appPort, pgPort });
  const install = runStand(fixture, ["install"]);
  expect(install.status, install.output).toBe(0);
  return { fixture, appPort, pgPort, envPath };
}

describe("скрипты стенда: контракт файлов и документации", () => {
  it("stand.sh исполняемый, .env.example содержит только имена с пустыми значениями", () => {
    expect(statSync(STAND_SCRIPT).mode & 0o111).not.toBe(0);
    const lines = ENV_EXAMPLE.split(/\r?\n/u).filter((line) => /^[A-Z][A-Z0-9_]*=/u.test(line));
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      expect(line.endsWith("="), line).toBe(true);
    }
    for (const key of [
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_BOT_USERNAME",
      "GROQ_API_KEY",
      "OPENCODE_GO_API_KEY",
      "OPENCODE_GO_MODEL",
      "OPENCODE_GO_SESSION",
      "DATABASE_URL",
      "APP_PORT",
      "PORT",
      "HOST",
      "TMA_PUBLIC_URL",
      "AUDIO_DIR",
      "EXPORT_DIR",
      "LOG_LEVEL",
    ]) {
      expect(ENV_EXAMPLE).toContain(`${key}=`);
    }
  });

  it("README описывает операции, env-файл, логи/pid, Postgres, безопасность и ограничение", () => {
    for (const operation of ["install", "start", "stop", "restart", "update", "status", "logs", "health"]) {
      expect(PHONE_README).toContain(`./stand.sh ${operation}`);
    }
    for (const marker of [
      "app/deploy/phone/.env",
      "0600",
      "state/logs/app.log",
      "state/run/app.pid",
      "state/postgres",
      "cloudflared",
      "Docker",
      "Linux",
      "вручную владелец",
    ]) {
      expect(PHONE_README).toContain(marker);
    }
    expect(GITIGNORE).toMatch(/^deploy\/phone\/\.env$/mu);
    expect(GITIGNORE).toMatch(/^deploy\/phone\/state\/$/mu);
  });

  it("скрипт не содержит вызовов docker и docker compose", () => {
    const executableLines = readFileSync(STAND_SCRIPT, "utf8")
      .split(/\r?\n/u)
      .filter((line) => !line.trimStart().startsWith("#"));
    expect(executableLines.join("\n")).not.toMatch(/\bdocker(\s+compose)?\b/u);
  });
});

describe("скрипты стенда: зависимости и env", () => {
  const cases = ["node", "npm", "initdb", "pg_ctl", "psql", "cloudflared"] as const;

  for (const missing of cases) {
    it(`install сообщает об отсутствующей зависимости ${missing} и возвращает ненулевой код`, () => {
      const fixture = createFixture({ omitTools: [missing] });
      const result = runStand(fixture, ["install"]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Ошибка:/u);
      expect(result.output).toContain(missing);
      expect(result.output).not.toMatch(/command not found/u);
    });
  }

  it("install создаёт .env с правами 0600 из шаблона и просит заполнить DATABASE_URL", () => {
    const fixture = createFixture();
    const result = runStand(fixture, ["install"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("DATABASE_URL");
    const envPath = join(fixture.phoneDir, ".env");
    expect(existsSync(envPath)).toBe(true);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(result.output).not.toContain("TELEGRAM_BOT_TOKEN=");
  });

  it("status выставляет 0600 существующему env-файлу и не печатает секреты", async () => {
    const { fixture, appPort, pgPort, envPath } = await prepareInstalled();
    chmodSync(envPath, 0o644);
    const result = runStand(fixture, ["status"]);
    expect(result.status).not.toBe(0);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    for (const secret of getSecretValues(pgPort)) {
      expect(result.output).not.toContain(secret);
    }
    expect(appPort).toBeGreaterThan(0);
  });
});

describe("скрипты стенда: установка, запуск, здоровье, перезапуск и остановка", () => {
  it("install идемпотентен, start поднимает готовое приложение, restart/stop чистят процессы", async () => {
    const { fixture, appPort, pgPort, envPath } = await prepareInstalled();
    const secrets = getSecretValues(pgPort);

    expect(fixture.dockerLog).toBeDefined();
    expect(existsSync(fixture.dockerLog)).toBe(false);
    expect(existsSync(join(fixture.phoneDir, "state/postgres/PG_VERSION"))).toBe(true);
    expect(existsSync(join(fixture.pgStateDir, `db_${DB_NAME}`))).toBe(true);
    expect(existsSync(join(fixture.pgStateDir, `role_${DB_USER}`))).toBe(true);
    expect(existsSync(join(fixture.appDir, "data/audio"))).toBe(true);
    expect(existsSync(join(fixture.appDir, "data/exports"))).toBe(true);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    const install2 = runStand(fixture, ["install"]);
    expect(install2.status, install2.output).toBe(0);
    expect(countFakeLog(fixture, "initdb ")).toBe(1);
    expect(countFakeLog(fixture, "npm ci")).toBe(2);

    const start = runStand(fixture, ["start"]);
    expect(start.status, start.output).toBe(0);
    expect(start.stdout).toContain("приложение готово");
    const pid1 = readPid(fixture);
    expect(Number(pid1)).toBeGreaterThan(0);
    expect(existsSync(join(fixture.phoneDir, "state/logs/app.log"))).toBe(true);

    const status = runStand(fixture, ["status"]);
    expect(status.status, status.output).toBe(0);
    expect(status.stdout).toContain("/health: 200");
    expect(status.stdout).toContain("/ready: 200");
    expect(status.stdout).toContain(`pid ${pid1}`);

    const health = runStand(fixture, ["health"]);
    expect(health.status, health.output).toBe(0);

    const logs = runStand(fixture, ["logs", "5"]);
    expect(logs.status, logs.output).toBe(0);
    expect(logs.stdout).toContain("fake app listening");

    const restart = runStand(fixture, ["restart"]);
    expect(restart.status, restart.output).toBe(0);
    const pid2 = readPid(fixture);
    expect(pid2).not.toBe(pid1);
    expect(runStand(fixture, ["status"]).status).toBe(0);

    for (const output of [
      start.output,
      status.output,
      health.output,
      logs.output,
      restart.output,
      install2.output,
    ]) {
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
      }
    }

    const stop = runStand(fixture, ["stop"]);
    expect(stop.status, stop.output).toBe(0);
    expect(existsSync(join(fixture.phoneDir, "state/run/app.pid"))).toBe(false);
    expect(runStand(fixture, ["status"]).status).not.toBe(0);
    expect(runStand(fixture, ["health"]).status).not.toBe(0);
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
    expect(appPort).toBeGreaterThan(0);
  });

  it("start возвращает ошибку при занятом порте и не оставляет процессов", async () => {
    const { fixture, appPort, pgPort } = await prepareInstalled();
    const stopFirst = runStand(fixture, ["stop"]);
    expect(stopFirst.status, stopFirst.output).toBe(0);

    const blocker = net.createServer();
    await new Promise<void>((resolveListen, reject) => {
      blocker.once("error", reject);
      blocker.listen(appPort, "127.0.0.1", () => resolveListen());
    });
    try {
      const start = runStand(fixture, ["start"]);
      expect(start.status).not.toBe(0);
      expect(start.stderr).toMatch(/занят/u);
      expect(start.stderr).toContain(String(appPort));
      expect(existsSync(join(fixture.phoneDir, "state/run/app.pid"))).toBe(false);
      await waitForNoProcesses(fixture.root);
      expect(findFixtureProcesses(fixture.root)).toEqual([]);
    } finally {
      await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
    }
    expect(pgPort).toBeGreaterThan(0);
  });

  it("start сообщает о недоступном Postgres, показывает лог и останавливает запущенный кластер", async () => {
    const { fixture, pgPort } = await prepareInstalled();
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    writeFileSync(join(fixture.controlDir, "fail-pg-ready"), "1", "utf8");
    const start = runStand(fixture, ["start"], {
      env: { SOFIA_STAND_PG_WAIT_SEC: "1", SOFIA_STAND_START_TIMEOUT_SEC: "1" },
    });
    expect(start.status).not.toBe(0);
    expect(start.stderr).toMatch(/Postgres не готов/u);
    expect(start.stderr).toContain("fake postgres started");
    expect(existsSync(join(fixture.phoneDir, "state/run/app.pid"))).toBe(false);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
    expect(pgPort).toBeGreaterThan(0);
  });

  it("start по таймауту готовности печатает хвост лога и не оставляет приложение", async () => {
    const { fixture, pgPort } = await prepareInstalled();
    mkdirSync(join(fixture.appDir, "dist"), { recursive: true });
    writeFileSync(join(fixture.appDir, "dist/ready-fail"), "1", "utf8");
    const start = runStand(fixture, ["start"], {
      env: { SOFIA_STAND_START_TIMEOUT_SEC: "1" },
    });
    expect(start.status).not.toBe(0);
    expect(start.stderr).toMatch(/не стало готово|готов/u);
    expect(start.stderr).toContain("fake app listening");
    expect(existsSync(join(fixture.phoneDir, "state/run/app.pid"))).toBe(false);
    const appProcs = findFixtureProcesses(fixture.root).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("dist/index.js");
      } catch {
        return false;
      }
    });
    expect(appProcs).toEqual([]);
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
    expect(pgPort).toBeGreaterThan(0);
  });
});

describe("скрипты стенда: обновление и сохранность данных", () => {
  it("update пересобирает и перезапускает, сохраняет env, данные и БД, повторяется идемпотентно", async () => {
    const { fixture, envPath } = await prepareInstalled();
    const start = runStand(fixture, ["start"]);
    expect(start.status, start.output).toBe(0);
    const envBefore = readFileSync(envPath, "utf8");
    const audioFile = join(fixture.appDir, "data/audio", "chapter.ogg");
    const exportFile = join(fixture.appDir, "data/exports", "book.md");
    writeFileSync(audioFile, "audio-marker", "utf8");
    writeFileSync(exportFile, "export-marker", "utf8");
    const buildsBefore = countFakeLog(fixture, "npm run build");

    const update = runStand(fixture, ["update"]);
    expect(update.status, update.output).toBe(0);
    expect(countFakeLog(fixture, "npm run build")).toBe(buildsBefore + 1);
    expect(readFileSync(envPath, "utf8")).toBe(envBefore);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(audioFile, "utf8")).toBe("audio-marker");
    expect(readFileSync(exportFile, "utf8")).toBe("export-marker");
    expect(existsSync(join(fixture.pgStateDir, `db_${DB_NAME}`))).toBe(true);
    expect(existsSync(join(fixture.pgStateDir, `role_${DB_USER}`))).toBe(true);
    expect(runStand(fixture, ["status"]).status).toBe(0);

    const update2 = runStand(fixture, ["update"]);
    expect(update2.status, update2.output).toBe(0);
    expect(countFakeLog(fixture, "npm run build")).toBe(buildsBefore + 2);
    expect(runStand(fixture, ["health"]).status).toBe(0);
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
  });

  it("ошибка сборки при update возвращает ненулевой код и не ломает текущий запуск", async () => {
    const { fixture } = await prepareInstalled();
    expect(runStand(fixture, ["start"]).status).toBe(0);
    const pidBefore = readPid(fixture);
    writeFileSync(join(fixture.controlDir, "fail-build"), "1", "utf8");

    const update = runStand(fixture, ["update"]);
    expect(update.status).not.toBe(0);
    expect(update.stderr).toMatch(/сборка не удалась/u);
    expect(readPid(fixture)).toBe(pidBefore);
    expect(processAlive(Number(pidBefore))).toBe(true);
    expect(runStand(fixture, ["health"]).status).toBe(0);
    expect(runStand(fixture, ["status"]).status).toBe(0);

    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
  });

  it("ошибка готовности/миграций при update откатывает предыдущую сборку и возвращает запуск", async () => {
    const { fixture } = await prepareInstalled();
    expect(runStand(fixture, ["start"]).status).toBe(0);
    const pidBefore = readPid(fixture);
    writeFileSync(join(fixture.controlDir, "break-ready"), "1", "utf8");

    const update = runStand(fixture, ["update"], {
      env: { SOFIA_STAND_START_TIMEOUT_SEC: "1" },
    });
    expect(update.status).not.toBe(0);
    expect(update.stderr).toMatch(/откат|не запустилась/u);
    expect(existsSync(join(fixture.appDir, "dist/ready-fail"))).toBe(false);
    const status = runStand(fixture, ["status"]);
    expect(status.status, status.output).toBe(0);
    expect(runStand(fixture, ["health"]).status).toBe(0);
    const pidAfter = readPid(fixture);
    expect(pidAfter).not.toBe(pidBefore);
    expect(processAlive(Number(pidAfter))).toBe(true);

    rmSync(join(fixture.controlDir, "break-ready"), { force: true });
    const update2 = runStand(fixture, ["update"], {
      env: { SOFIA_STAND_START_TIMEOUT_SEC: "1" },
    });
    expect(update2.status, update2.output).toBe(0);
    expect(runStand(fixture, ["health"]).status).toBe(0);
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
  });
});

describe("скрипты стенда: секреты в выводе и логах", () => {
  it("logs и diagnose-команды маскируют секреты и пароль DATABASE_URL", async () => {
    const { fixture, pgPort } = await prepareInstalled();
    expect(runStand(fixture, ["start"]).status).toBe(0);
    const secrets = getSecretValues(pgPort);
    const logPath = join(fixture.phoneDir, "state/logs/app.log");
    appendFileSync(
      logPath,
      `LEAK token=${FAKE_TELEGRAM_TOKEN} groq=${FAKE_GROQ_KEY} opencode=${FAKE_OPENCODE_KEY} session=${FAKE_SESSION} password=${FAKE_DB_PASSWORD} url=${secrets[5] ?? ""}\n`,
      "utf8",
    );

    const logs = runStand(fixture, ["logs", "50"]);
    expect(logs.status, logs.output).toBe(0);
    expect(logs.stdout).toContain("[скрыто]");
    for (const secret of secrets) {
      expect(logs.output).not.toContain(secret);
    }

    const status = runStand(fixture, ["status"]);
    expect(status.status, status.output).toBe(0);
    const health = runStand(fixture, ["health"]);
    expect(health.status, health.output).toBe(0);
    for (const output of [status.output, health.output]) {
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
      }
    }
    expect(runStand(fixture, ["stop"]).status).toBe(0);
    await waitForNoProcesses(fixture.root);
    expect(findFixtureProcesses(fixture.root)).toEqual([]);
  });
});
