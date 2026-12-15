/**
 * Офлайн-гейт деплоя (T-021, гигиена — T-028).
 *
 * Проверяется контракт артефактов: multi-stage Dockerfile с production-
 * зависимостями, non-root и `HEALTHCHECK` на `/ready`; compose с `app`/`db`/
 * `caddy`, volume аудио/экспорта, `env_file`, healthcheck, автоперезапуском и
 * ротацией логов; Caddyfile с ACME, редиректом, лимитом тела 21 МБ, таймаутами
 * 240 с и HSTS; `.env.example` без значений; runbook с DNS, портами, BotFather,
 * health/ready, бэкапом и откатом.
 *
 * **Это офлайн-гейт, а не доказательство критерия №6 T-021.** YAML, Caddyfile и
 * Dockerfile разбираются подмножеством грамматики (`test/helpers/deploy.ts`), и
 * такое подмножество не заменяет `docker compose config` и `caddy validate`.
 * Настоящие инструменты запускает opt-in `npm run test:deploy`
 * (`SOFIA_DEPLOY_TOOLS=1`, `test/deploy-tools.test.ts`) на машине с Docker;
 * живое развёртывание и HTTPS подтверждает T-023. Критерий №6 закрывается
 * совокупностью обоих прогонов, одним этим файлом — нет.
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
  checkHealthcheckParity,
  checkSecretFileMode,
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
    // Проверяются только обязательные порты, а не точный список: HTTP/3
    // (`443:443/udp`) в README §1 необязателен, а метрики добавляют строку —
    // удаление необязательного маппинга не должно краснить гейт (критерий №5).
    expect(Array.isArray(caddyPorts) ? caddyPorts : []).toEqual(
      expect.arrayContaining(["80:80", "443:443"]),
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
    // Compose перекрывает HEALTHCHECK из Dockerfile, поэтому команда живёт в
    // двух файлах и обязана совпадать: иначе правка одной копии оставит вторую
    // с устаревшим endpoint. Паритет — контракт, мутации ниже его доказывают.
    expectNoProblems(checkHealthcheckParity(COMPOSE, DOCKERFILE));
  });

  it("мутация healthcheck в любом из двух файлов краснит паритет", () => {
    const composeMutated = COMPOSE.replace(
      "process.exit(response.ok ? 0 : 1)",
      "process.exit(0)",
    );
    expect(composeMutated).not.toBe(COMPOSE);
    expect(checkHealthcheckParity(composeMutated, DOCKERFILE).join("; ")).toContain(
      "не совпадает",
    );

    const dockerfileMutated = DOCKERFILE.replace("127.0.0.1:3000/ready", "127.0.0.1:3000/health");
    expect(dockerfileMutated).not.toBe(DOCKERFILE);
    expect(checkHealthcheckParity(COMPOSE, dockerfileMutated).join("; ")).toContain(
      "не совпадает",
    );

    const composeWithoutHealthcheck = COMPOSE.replace(/^ {4}healthcheck:\r?\n(?: {6}.*\r?\n)+/mu, "");
    expect(composeWithoutHealthcheck).not.toBe(COMPOSE);
    expect(checkHealthcheckParity(composeWithoutHealthcheck, DOCKERFILE).join("; ")).toContain(
      "нет healthcheck.test",
    );
  });

  it("caddy.ports: обязательные порты проверяются, дополнительный не ломает гейт", () => {
    // Точный список портов был хрупким (замечание ревью): метрики или HTTP/3
    // добавляют строку, но обязательные 80/443 должны остаться.
    const withExtraPort = COMPOSE.replace(
      '      - "443:443"\n',
      '      - "443:443"\n      - "8080:8080"\n',
    );
    expect(withExtraPort).not.toBe(COMPOSE);
    expectNoProblems(checkCompose(withExtraPort));
    const caddyPorts = stringList(
      asMap(asMap(parseYaml(withExtraPort)["services"])?.["caddy"])?.["ports"],
    );
    expect(caddyPorts).toEqual(expect.arrayContaining(["80:80", "443:443"]));
    expect(caddyPorts).toContain("8080:8080");
  });

  it("удаление необязательного UDP-порта HTTP/3 гейт не краснит", () => {
    // README §1 называет `443/udp` необязательным, критерий №5 запрещает
    // точный список: отсутствие строки — не проблема.
    const withoutUdp = COMPOSE.replace(/^ {6}- "443:443\/udp"\r?\n/mu, "");
    expect(withoutUdp).not.toBe(COMPOSE);
    expectNoProblems(checkCompose(withoutUdp));
  });

  it("мутация с удалением обязательного порта Caddy краснит гейт", () => {
    const without80 = COMPOSE.replace(/^ {6}- "80:80"\r?\n/mu, "");
    expect(without80).not.toBe(COMPOSE);
    expect(checkCompose(without80).join("; ")).toContain("caddy.ports");

    const without443 = COMPOSE.replace(/^ {6}- "443:443"\r?\n/mu, "");
    expect(without443).not.toBe(COMPOSE);
    expect(checkCompose(without443).join("; ")).toContain("caddy.ports");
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
  });

  it("DATABASE_SSL необязательна: пустое значение и отсутствие строки допустимы", () => {
    // Критерий №4 T-021: в шаблоне только имена, `DATABASE_SSL` — необязательная
    // (managed Postgres), её отсутствие ошибкой не считается.
    expect(ENV_EXAMPLE).toMatch(/^DATABASE_SSL=\r?$/mu);
    expect(checkDeployEnvExample(ENV_EXAMPLE)).toEqual([]);

    const withoutSsl = ENV_EXAMPLE.replace(/^DATABASE_SSL=\r?\n/mu, "");
    expect(withoutSsl).not.toBe(ENV_EXAMPLE);
    expect(checkDeployEnvExample(withoutSsl)).toEqual([]);
  });

  it("непустое значение DATABASE_SSL — ошибка, как у любого ключа шаблона", () => {
    // Значение `require` живёт в боевом `deploy/.env`, а не в шаблоне: гейт и
    // критерий №4 T-021 не противоречат друг другу.
    const filledSsl = ENV_EXAMPLE.replace(/^DATABASE_SSL=\r?\n/mu, "DATABASE_SSL=require\n");
    expect(filledSsl).not.toBe(ENV_EXAMPLE);
    expect(checkDeployEnvExample(filledSsl).join("; ")).toContain(
      "DATABASE_SSL должна быть пустой",
    );
  });
});

describe("секреты только в deploy/.env", () => {
  it("в артефактах деплоя нет значений ключей и строк подключения", () => {
    const files = readdirSync(DEPLOY_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== ".env")
      .map((entry) => ({ name: `deploy/${entry.name}`, text: readText(`deploy/${entry.name}`) }));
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

  it("не объявляет критерий №6 доказанным офлайн-гейтом и зовёт реальные инструменты", () => {
    // T-028: runbook говорит, что офлайн-парсеры — подмножество и не заменяют
    // docker compose config/caddy validate; настоящие инструменты запускает
    // opt-in `npm run test:deploy`. Гейт держится за идентификаторы (скрипт,
    // путь к ограничениям, имена проверок), а не за формулировки.
    expect(DEPLOY_README).toContain("npm run test:deploy");
    expect(checkDeployReadme(DEPLOY_README.replace("npm run test:deploy", "test tools")).join("; ")).toContain(
      "test:deploy",
    );

    const withoutHelpers = DEPLOY_README.replace("test/helpers/deploy.ts", "helper");
    expect(withoutHelpers).not.toBe(DEPLOY_README);
    expect(checkDeployReadme(withoutHelpers).join("; ")).toContain("test/helpers/deploy.ts");

    const withoutOptInTest = DEPLOY_README.replace("test/deploy-tools.test.ts", "opt-in test");
    expect(withoutOptInTest).not.toBe(DEPLOY_README);
    expect(checkDeployReadme(withoutOptInTest).join("; ")).toContain(
      "test/deploy-tools.test.ts",
    );

    const withoutComposeConfig = DEPLOY_README.replaceAll("docker compose config", "compose config");
    expect(withoutComposeConfig).not.toBe(DEPLOY_README);
    expect(checkDeployReadme(withoutComposeConfig).join("; ")).toContain("docker compose config");

    // Команда healthcheck записана в двух файлах — runbook называет оба.
    const withoutImageHealthcheck = DEPLOY_README.replaceAll("HEALTHCHECK", "HEALTH");
    expect(withoutImageHealthcheck).not.toBe(DEPLOY_README);
    expect(checkDeployReadme(withoutImageHealthcheck).join("; ")).toContain("HEALTHCHECK");

    const withoutComposeHealthcheck = DEPLOY_README.replaceAll("healthcheck.test", "healthcheck");
    expect(withoutComposeHealthcheck).not.toBe(DEPLOY_README);
    expect(checkDeployReadme(withoutComposeHealthcheck).join("; ")).toContain(
      "healthcheck.test",
    );

    // Обратная проверка: объявить критерий №6 доказанным нельзя.
    const falseClaim = `${DEPLOY_README}\n\nКритерий №6 T-021 доказан офлайн-гейтом.\n`;
    expect(checkDeployReadme(falseClaim).join("; ")).toContain(
      "не должен объявляться доказанным",
    );
  });

  it("переформулировка runbook не ломает гейт (проверяются не фразы)", () => {
    // Замечание ревью: якоря на точные фразы делали мутацию no-op при
    // переписывании. Теперь те же смыслы можно изложить другими словами.
    const reformulated = DEPLOY_README.replaceAll("подмножество", "часть")
      .replaceAll("не заменяет", "дополняет")
      .replace("офлайн-гейтом не доказан", "офлайн-гейт его не подтверждает");
    expect(reformulated).not.toBe(DEPLOY_README);
    expectNoProblems(checkDeployReadme(reformulated));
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
