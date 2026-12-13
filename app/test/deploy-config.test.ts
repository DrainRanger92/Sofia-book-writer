/**
 * Статический гейт деплоя (T-021).
 *
 * Живого `docker`/`caddy` в гейтах нет, поэтому проверяется контракт
 * артефактов: multi-stage Dockerfile с production-зависимостями, non-root и
 * `HEALTHCHECK` на `/ready`; compose с `app`/`db`/`caddy`, volume аудио/экспорта,
 * `env_file`, healthcheck, автоперезапуском и ротацией логов; Caddyfile с ACME,
 * редиректом, лимитом тела 21 МБ, таймаутами 240 с и HSTS; `.env.example` без
 * значений; runbook с DNS, портами, BotFather, health/ready, бэкапом и откатом.
 *
 * Каждая проверка самопроверяется мутацией: тот же файл с подложенным
 * нарушением должен дать конкретную проблему. Без этого зелёный гейт неотличим
 * от вакуумного (скил `test-gates`).
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  asMap,
  checkCaddyfile,
  checkCompose,
  checkDeployEnvExample,
  checkDeployReadme,
  checkDockerfile,
  checkSecretFileMode,
  dockerHealthcheckCommand,
  dockerStages,
  parseYaml,
  stringList,
} from "./helpers/deploy.js";
import { findSecrets } from "./helpers/secrets.js";

const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEPLOY_DIR = resolve(APP_ROOT, "deploy");

/**
 * Артефакты читаются в `beforeAll`, а не при импорте: если каталога `deploy/`
 * нет, тест падает с внятным сообщением в конкретной проверке, а не роняет
 * сбор всей коллекции невнятной ошибкой `ENOENT`.
 */
const readText = (path: string): string => {
  try {
    return readFileSync(resolve(APP_ROOT, path), "utf8");
  } catch (error) {
    throw new Error(
      `deploy-config: не удалось прочитать ${path} — ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

let DOCKERFILE = "";
let COMPOSE = "";
let CADDYFILE = "";
let ENV_EXAMPLE = "";
let DEPLOY_README = "";
let DOCKERIGNORE = "";
let GITIGNORE = "";

beforeAll(() => {
  DOCKERFILE = readText("deploy/Dockerfile");
  COMPOSE = readText("deploy/docker-compose.yml");
  CADDYFILE = readText("deploy/Caddyfile");
  ENV_EXAMPLE = readText("deploy/.env.example");
  DEPLOY_README = readText("deploy/README.md");
  DOCKERIGNORE = readText(".dockerignore");
  GITIGNORE = readText(".gitignore");
});

const expectNoProblems = (problems: string[]): void => {
  expect(problems, problems.join("; ")).toEqual([]);
};

describe("Dockerfile: multi-stage, production-зависимости, non-root, /ready", () => {
  it("собирает backend и web, runtime без devDependencies", () => {
    expectNoProblems(checkDockerfile(DOCKERFILE));
    const stages = dockerStages(DOCKERFILE);
    expect(stages.map((stage) => stage.name)).toEqual(["build", "deps", "runtime"]);
    // Runtime получает только production node_modules из стадии deps.
    const runtime = stages.find((stage) => stage.name === "runtime");
    expect(runtime).toBeDefined();
    expect(runtime?.body.join("\n")).not.toMatch(/devDependencies|npm ci/u);
    expect(DOCKERFILE).toContain("npm ci --omit=dev");
  });

  it("не копирует .env и контекст целиком", () => {
    expect(DOCKERFILE).not.toMatch(/^(COPY|ADD)\s+\.\s/mu);
    expect(DOCKERFILE).not.toMatch(/^(COPY|ADD)\s+.*\.env\b/mu);
    expect(DOCKERFILE).toContain("HEALTHCHECK");
    expect(DOCKERFILE).toMatch(/\/ready/u);
    expect(DOCKERFILE).toMatch(/^USER node$/mu);
  });

  it("каталоги данных принадлежат непривилегированному пользователю", () => {
    expect(DOCKERFILE).toMatch(/chown[^\n]*node:node[^\n]*\/data/u);
    expect(DOCKERFILE).toContain("AUDIO_DIR=/data/audio");
    expect(DOCKERFILE).toContain("EXPORT_DIR=/data/exports");
  });

  it(".dockerignore отсекает секреты, зависимости и артефакты разработки", () => {
    const patterns = DOCKERIGNORE.split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    for (const required of [
      ".env",
      "**/.env",
      "deploy",
      "deploy/.env",
      "node_modules",
      "**/node_modules",
      "dist",
      "web/dist",
      "data",
    ]) {
      expect(patterns, required).toContain(required);
    }
  });

  it("падает, если runtime запущен от root или без HEALTHCHECK", () => {
    const asRoot = DOCKERFILE.replace("USER node", "USER root");
    expect(checkDockerfile(asRoot).join("; ")).toContain("USER node");

    const noHealthcheck = DOCKERFILE.replace(/HEALTHCHECK/u, "# HEALTHCHECK");
    expect(checkDockerfile(noHealthcheck).join("; ")).toContain("HEALTHCHECK");

    const devDeps = DOCKERFILE.replace("RUN npm ci --omit=dev", "RUN npm ci");
    expect(checkDockerfile(devDeps).join("; ")).toContain("--omit=dev");
  });
});

describe("docker-compose.yml: сервисы, healthcheck, volume, env_file, логи", () => {
  it("описывает app, db (postgres:16-alpine, volume, pg_isready) и caddy", () => {
    expectNoProblems(checkCompose(COMPOSE));
  });

  it("не публикует app и db наружу, порты только у Caddy", () => {
    const root = parseYaml(COMPOSE);
    const services = asMap(root["services"]);
    expect(asMap(services?.["app"])?.["ports"]).toBeUndefined();
    expect(asMap(services?.["db"])?.["ports"]).toBeUndefined();
    const caddyPorts = asMap(services?.["caddy"])?.["ports"];
    // Проверяются обязательные порты, а не точный список: дополнительный порт
    // (например, метрики) не должен давать ложное падение.
    expect(Array.isArray(caddyPorts) ? caddyPorts : []).toEqual(
      expect.arrayContaining(["80:80", "443:443", "443:443/udp"]),
    );
  });

  it("healthcheck приложения смотрит на /ready, healthcheck базы — pg_isready", () => {
    const root = parseYaml(COMPOSE);
    const app = asMap(asMap(root["services"])?.["app"]);
    const db = asMap(asMap(root["services"])?.["db"]);
    expect(JSON.stringify(app?.["healthcheck"])).toContain("/ready");
    expect(JSON.stringify(db?.["healthcheck"])).toContain("pg_isready");
    expect(app?.["depends_on"]).toEqual({ db: { condition: "service_healthy" } });
  });

  it("команда healthcheck в compose совпадает с HEALTHCHECK образа", () => {
    // Compose перекрывает HEALTHCHECK из Dockerfile; одинаковый текст нужен,
    // чтобы правка одного файла не оставила второй с устаревшей командой.
    const app = asMap(asMap(parseYaml(COMPOSE)["services"])?.["app"]);
    const composeCommand = stringList(asMap(app?.["healthcheck"])?.["test"]).slice(1).join(" ");
    const imageCommand = dockerHealthcheckCommand(DOCKERFILE);
    expect(imageCommand).toBeDefined();
    const normalize = (text: string): string => text.replace(/["']/gu, "").replace(/\s+/gu, " ").trim();
    expect(normalize(composeCommand)).toBe(normalize(imageCommand ?? ""));
  });

  it("падает, если healthcheck базы или приложения ослаблен", () => {
    const noPgIsReady = COMPOSE.replace("pg_isready -U", "true -U");
    expect(checkCompose(noPgIsReady).join("; ")).toContain("pg_isready");

    const noReady = COMPOSE.replaceAll("/ready", "/health");
    expect(checkCompose(noReady).join("; ")).toContain("/ready");

    const noRestart = COMPOSE.replace("restart: unless-stopped", "restart: \"no\"");
    expect(checkCompose(noRestart).join("; ")).toContain("unless-stopped");
  });
});

describe("Caddyfile: ACME, HTTPS, лимиты и заголовки", () => {
  it("перенаправляет HTTP на HTTPS и проксирует на app:3000", () => {
    expectNoProblems(checkCaddyfile(CADDYFILE));
  });

  it("лимит тела 21 МБ и таймауты не меньше 240 с", () => {
    expect(CADDYFILE).toContain("max_size 21MB");
    expect(CADDYFILE).toContain("read_body 240s");
    expect(CADDYFILE).toMatch(/read_timeout 240s/u);
    // Запись ответа и upload не короче 240 с; проверяет checkCaddyfile.
    expect(CADDYFILE).toMatch(/write (?:300|[3-9]\d\d)s/u);
    expect(CADDYFILE).toMatch(/write_timeout (?:300|[3-9]\d\d)s/u);
  });

  it("HSTS и security headers на краю, без запрета фреймов Telegram", () => {
    expect(CADDYFILE).toMatch(/Strict-Transport-Security "max-age=\d+; includeSubDomains"/u);
    expect(CADDYFILE).toContain('X-Content-Type-Options "nosniff"');
    expect(CADDYFILE).toContain('Referrer-Policy "no-referrer"');
    expect(CADDYFILE).toContain('Permissions-Policy "microphone=(self)"');
    expect(CADDYFILE).not.toMatch(/X-Frame-Options[^\n]*DENY/u);
  });

  it("падает без ACME, редиректа, HSTS и лимита тела", () => {
    expect(checkCaddyfile(CADDYFILE.replace("issuer acme", "issuer internal")).join("; ")).toContain(
      "ACME",
    );
    expect(checkCaddyfile(CADDYFILE.replace("permanent", "temporary")).join("; ")).toContain(
      "permanent",
    );
    expect(checkCaddyfile(CADDYFILE.replace(/Strict-Transport-Security[^\n]*\n/u, "")).join("; ")).toContain(
      "Strict-Transport-Security",
    );
    expect(checkCaddyfile(CADDYFILE.replace("max_size 21MB", "max_size 1MB")).join("; ")).toContain(
      "21MB",
    );
    expect(checkCaddyfile(CADDYFILE.replace("read_timeout 240s", "read_timeout 30s")).join("; ")).toContain(
      "read_timeout",
    );
  });
});

describe("deploy/.env.example: имена, пустые значения и допустимый набор", () => {
  it("содержит обязательные deploy-переменные и только допустимые", () => {
    expectNoProblems(checkDeployEnvExample(ENV_EXAMPLE));
  });

  it("не содержит значений и настоящих секретов", () => {
    for (const line of ENV_EXAMPLE.split(/\r?\n/u).filter((row) => /^[A-Z][A-Z0-9_]*=/u.test(row))) {
      expect(line.endsWith("="), line).toBe(true);
    }
    expect(findSecrets([{ name: ".env.example", text: ENV_EXAMPLE }])).toEqual([]);
  });

  it("падает на непустом значении и на посторонней переменной", () => {
    const filled = ENV_EXAMPLE.replace("TELEGRAM_BOT_TOKEN=", "TELEGRAM_BOT_TOKEN=secret");
    expect(checkDeployEnvExample(filled).join("; ")).toContain("должна быть пустой");

    const extra = `${ENV_EXAMPLE}\nUNEXPECTED_VARIABLE=\n`;
    expect(checkDeployEnvExample(extra).join("; ")).toContain("UNEXPECTED_VARIABLE");

    // Обязательный набор — ровно критерий T-021: пропажа TMA_PUBLIC_URL — ошибка.
    const withoutTma = ENV_EXAMPLE.replace(/^TMA_PUBLIC_URL=\r?\n/mu, "");
    expect(checkDeployEnvExample(withoutTma).join("; ")).toContain("TMA_PUBLIC_URL");

    // DATABASE_SSL нужен только operator'у managed Postgres и вне обязательного
    // набора: его отсутствие в шаблоне ошибкой не считается.
    const withoutSsl = ENV_EXAMPLE.replace(/^DATABASE_SSL=\r?\n/mu, "");
    expect(checkDeployEnvExample(withoutSsl)).toEqual([]);
  });
});

describe("секреты только в deploy/.env", () => {
  it("в артефактах деплоя нет значений ключей и строк подключения", () => {
    const files = readdirSync(DEPLOY_DIR)
      .filter((name) => name !== ".env")
      .map((name) => ({ name: `deploy/${name}`, text: readText(`deploy/${name}`) }));
    files.push({ name: ".dockerignore", text: DOCKERIGNORE });
    expect(files.map((file) => file.name)).toEqual(
      expect.arrayContaining([
        "deploy/Dockerfile",
        "deploy/docker-compose.yml",
        "deploy/Caddyfile",
        "deploy/.env.example",
        "deploy/README.md",
      ]),
    );
    expect(findSecrets(files)).toEqual([]);
  });

  it("локальный deploy/.env закрыт правами 0600 и игнорируется git", () => {
    // В репозитории файла нет; на сервере он обязателен и не должен быть
    // доступен другим пользователям.
    const envPath = resolve(DEPLOY_DIR, ".env");
    if (existsSync(envPath)) {
      expect(checkSecretFileMode(statSync(envPath).mode)).toEqual([]);
    }
    expect(GITIGNORE).toMatch(/^deploy\/\.env$/mu);
  });

  it("проверка прав 0600 не вакуумна: 0600 проходит, 0644 ловится", () => {
    // Файла deploy/.env в репозитории нет, поэтому сама проверка доказывается
    // временным файлом: иначе критерий «только 0600» ничем не подтверждён.
    const dir = mkdtempSync(join(tmpdir(), "sofia-deploy-env-"));
    const envPath = join(dir, ".env");
    try {
      writeFileSync(envPath, "APP_DOMAIN=\n", { mode: 0o600 });
      expect(checkSecretFileMode(statSync(envPath).mode)).toEqual([]);

      chmodSync(envPath, 0o644);
      expect(checkSecretFileMode(statSync(envPath).mode).join("; ")).toContain("вместо 600");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("сканер секретов ловит подложенные ключи, а не только пустые значения", () => {
    // Значения собираются в рантайме: в исходниках теста нет строк, похожих на
    // настоящие ключи, а сканер всё равно обязан их поймать.
    const fakeToken = ["123456789", "A".repeat(35)].join(":");
    const fakeDatabaseUrl = `postgres://user:${"A".repeat(12)}@db:5432/sofia`;
    const found = findSecrets([
      { name: "compose", text: "POSTGRES_PASSWORD: supersecret\n" },
      { name: "env", text: `TELEGRAM_BOT_TOKEN=${fakeToken}\n` },
      { name: "env", text: `DATABASE_URL=${fakeDatabaseUrl}\n` },
    ]);
    expect(found.join("; ")).toContain("секрет литералом в compose");
    expect(found.join("; ")).toContain("токен Telegram");
    expect(found.join("; ")).toContain("строка подключения Postgres");

    // Остальные POSTGRES_* тоже не должны получить непустое значение ни в
    // compose-форме, ни в env-форме.
    expect(findSecrets([{ name: "compose", text: "POSTGRES_USER: writer\n" }]).join("; ")).toContain(
      "секрет литералом в compose",
    );
    expect(findSecrets([{ name: "env", text: "POSTGRES_DB=sofia\n" }]).join("; ")).toContain(
      "непустое значение секретной переменной",
    );
  });
});

describe("deploy/README.md: runbook", () => {
  it("описывает DNS, порты, BotFather, запуск, health/ready, логи, обновление и откат", () => {
    expectNoProblems(checkDeployReadme(DEPLOY_README));
  });

  it("содержит команды проверки /health и /ready и отката на голосового бота", () => {
    expect(DEPLOY_README).toMatch(/curl[^\n]*\/health/u);
    expect(DEPLOY_README).toMatch(/curl[^\n]*\/ready/u);
    expect(DEPLOY_README).toContain("docker compose up -d --build");
    expect(DEPLOY_README).toContain("docker compose stop caddy");
    expect(DEPLOY_README).toContain("pg_dump");
  });

  it("код редиректа в runbook совпадает с Caddy: permanent — это 301", () => {
    expect(CADDYFILE).toMatch(/redir\s+https:\/\/[^\n]*permanent/u);
    const checkLine =
      DEPLOY_README.split(/\r?\n/u).find((line) => /curl -sI[^\n]*http:/u.test(line)) ?? "";
    expect(checkLine).toMatch(/301 на https/u);
  });

  it("troubleshooting не обещает 503 от /health и перезапуск по unhealthy", () => {
    // `/health` отвечает 200, пока жив процесс (`src/http/health.ts`); 503 даёт
    // `/ready` без базы/миграций. Docker перезапускает контейнер только по
    // exit-коду, а `unhealthy` лишь отражается в `docker compose ps`.
    expect(DEPLOY_README).not.toMatch(/`\/health`\s+отвечает\s+`503`/u);
    expect(DEPLOY_README).not.toMatch(/healthcheck[^\n]*возвращают контейнер/u);
  });

  it("падает, если из runbook пропали BotFather или проверка /ready", () => {
    expect(checkDeployReadme(DEPLOY_README.replaceAll("/setdomain", "set domain")).join("; ")).toContain(
      "setdomain",
    );
    expect(checkDeployReadme(DEPLOY_README.replaceAll("/ready", "readiness")).join("; ")).toContain(
      "/ready",
    );
  });

  it("статическая проверка не трогает боевой deploy/.env и задаёт APP_DOMAIN для Caddy", () => {
    // Замечания ревью: `cp .env.example .env` + `rm .env` на сервере затирали и
    // удаляли боевые секреты, а `caddy validate` без APP_DOMAIN проверял пустой
    // адрес сайта вместо настоящего Caddyfile.
    const block = [...DEPLOY_README.matchAll(/```sh\r?\n([\s\S]*?)```/gu)]
      .map((match) => match[1] ?? "")
      .find((text) => text.includes("caddy validate"));
    expect(block, "в runbook нет блока статической проверки").toBeDefined();
    const text = block ?? "";
    expect(text).toContain("mktemp -d");
    const cdIndex = text.indexOf('cd "$tmp/app/deploy"');
    expect(cdIndex).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("cp .env.example .env")).toBeGreaterThan(cdIndex);
    expect(text).toContain("-e APP_DOMAIN=");
    expect(text).not.toMatch(/rm \.env\b/u);

    expect(checkDeployReadme(DEPLOY_README.replace("mktemp -d", "true")).join("; ")).toContain(
      "отдельном каталоге",
    );
    expect(
      checkDeployReadme(DEPLOY_README.replaceAll("-e APP_DOMAIN=", "")).join("; "),
    ).toContain("APP_DOMAIN");
    expect(
      checkDeployReadme(DEPLOY_README.replace("боевым `deploy/.env`", "deploy/.env")).join("; "),
    ).toContain("боевой");

    const risky = `${DEPLOY_README}\nrm .env\n`;
    expect(checkDeployReadme(risky).join("; ")).toContain("rm .env");
  });
});
