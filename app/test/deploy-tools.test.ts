/**
 * Opt-in гейт деплоя настоящими инструментами (T-028).
 *
 * Офлайн-гейт `test/deploy-config.test.ts` разбирает YAML/Caddyfile/Dockerfile
 * самописными парсерами и доказывает только подмножество форматов; критерий
 * №6 T-021 он не закрывает. Здесь `docker compose config --quiet` и
 * `caddy validate` запускаются на копиях артефактов во временном каталоге с
 * пустым `.env` и `-e APP_DOMAIN=…`.
 *
 * Почему opt-in: `npm test` не должен требовать Docker, сети и секретов.
 * Обычный прогон видит только контракт переключателя, детект инструментов и
 * самопроверки запуска/таймаута (они работают без Docker). Включается
 * `npm run test:deploy` (`SOFIA_DEPLOY_TOOLS=1`); отсутствие Docker/Caddy —
 * явный skip с причиной, а не зелёная проверка. `docker compose config` не
 * требует живого демона, поэтому детект проверяет CLI и плагин Compose
 * отдельно от `docker info`. Гейт не объявляет критерий №6 доказанным: живые
 * HTTPS и развёртывание — T-023.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_DOMAIN_FOR_VALIDATE,
  APP_ROOT,
  KILL_GRACE_MS,
  TOOL_TEST_TIMEOUT_MS,
  TOOL_TIMEOUT_MS,
  assertToolSuccess,
  caddyValidate,
  collectSecretValues,
  composeConfig,
  detectDeployTools,
  formatToolFailure,
  prepareDeployWorkspace,
  redactSecrets,
  runTool,
  toolEnv,
  type ProbeFn,
} from "./helpers/deploy-tools.js";

/** Переключатель: `npm run test:deploy` выставляет его явно. */
const ENABLED = process.env["SOFIA_DEPLOY_TOOLS"] === "1";

const PACKAGE = JSON.parse(readFileSync(resolve(APP_ROOT, "package.json"), "utf8")) as {
  scripts?: Record<string, string>;
};
const SCRIPTS = PACKAGE.scripts ?? {};
const DEPLOY_README = readFileSync(resolve(APP_ROOT, "deploy/README.md"), "utf8");

/** Фейковый детект: доступность по ключу «команда аргументы». */
const fakeProbe = (
  available: Readonly<Record<string, boolean>>,
  reasons: Readonly<Record<string, string>> = {},
): ProbeFn => {
  return (command, args) => {
    const key = [command, ...args].join(" ");
    return available[key] === true
      ? { available: true }
      : { available: false, reason: reasons[key] ?? `${key}: недоступен` };
  };
};

describe("opt-in гейт деплоя: контракт переключателя и красный отчёт без Docker", () => {
  it("npm run test:deploy включает SOFIA_DEPLOY_TOOLS=1 и запускает только этот файл", () => {
    expect(SCRIPTS["test:deploy"]).toContain("SOFIA_DEPLOY_TOOLS=1");
    expect(SCRIPTS["test:deploy"]).toContain("test/deploy-tools.test.ts");
    // Runbook обязан называть opt-in прогон, иначе гейт не найти.
    expect(DEPLOY_README).toContain("npm run test:deploy");
  });

  it("обычный npm test не включает инструменты: Docker и сеть не требуются", () => {
    expect(SCRIPTS["test"]).not.toContain("SOFIA_DEPLOY_TOOLS");
  });

  it("маскирует значения секретов в отчёте инструмента", () => {
    const fakeToken = ["123456789", "A".repeat(35)].join(":");
    const fakeDatabaseUrl = `postgres://user:${"B".repeat(12)}@db:5432/sofia`;
    const text = `stderr: token=${fakeToken} db=${fakeDatabaseUrl} domain=sofia.example.test`;
    const masked = redactSecrets(text, [fakeToken, fakeDatabaseUrl]);
    expect(masked).not.toContain(fakeToken);
    expect(masked).not.toContain(fakeDatabaseUrl);
    expect(masked).toContain("domain=sofia.example.test");
    expect(masked).toContain("[redacted]");
  });

  it("окружение инструментов не наследует секретные переменные процесса", () => {
    expect(collectSecretValues({ TELEGRAM_BOT_TOKEN: "secret-token", APP_DOMAIN: "x" })).toEqual([
      "secret-token",
    ]);

    const env = toolEnv({ TELEGRAM_BOT_TOKEN: "secret-token", APP_DOMAIN: "sofia.example.test" });
    expect(env["TELEGRAM_BOT_TOKEN"]).toBeUndefined();
    expect(env["DATABASE_URL"]).toBeUndefined();
    expect(env["APP_DOMAIN"]).toBe("sofia.example.test");
    expect(env["PATH"]).toBe(process.env["PATH"]);
  });

  it("docker compose config не требует демона: CLI и плагин хватает", () => {
    // Сценарий из замечания ревью: Docker CLI установлен, демон не запущен.
    // Реальная проверка обязана остаться реальной, а не уйти в skip.
    const tools = detectDeployTools(
      fakeProbe(
        {
          "docker --version": true,
          "docker compose version": true,
          "caddy version": true,
        },
        { "docker info --format {{.ServerVersion}}": "Cannot connect to the Docker daemon" },
      ),
    );
    expect(tools.compose.available).toBe(true);
    expect(tools.docker.available).toBe(false);
    expect(tools.docker.reason).toContain("Cannot connect");
    expect(tools.caddy).toEqual({ available: true, provider: "binary" });
  });

  it("без CLI или плагина Compose skip называет настоящую причину", () => {
    const withoutCli = detectDeployTools(fakeProbe({}));
    expect(withoutCli.compose.available).toBe(false);
    expect(withoutCli.compose.reason).toContain("docker");

    const withoutPlugin = detectDeployTools(
      fakeProbe({ "docker --version": true }, {
        "docker compose version": "docker: 'compose' is not a docker command",
      }),
    );
    expect(withoutPlugin.compose.available).toBe(false);
    expect(withoutPlugin.compose.reason).toContain("compose");
  });

  it("Caddy из локального образа берётся только при живом демоне", () => {
    const withDaemon = detectDeployTools(
      fakeProbe({
        "docker --version": true,
        "docker info --format {{.ServerVersion}}": true,
        "docker compose version": true,
        "docker image inspect caddy:2-alpine": true,
      }),
    );
    expect(withDaemon.caddy).toEqual({ available: true, provider: "docker" });

    const noImage = detectDeployTools(
      fakeProbe({
        "docker --version": true,
        "docker info --format {{.ServerVersion}}": true,
        "docker compose version": true,
      }),
    );
    expect(noImage.caddy.available).toBe(false);
    expect(noImage.caddy.reason).toContain("caddy");
  });

  it("лимиты opt-in гейта укладываются в калибровку T-026", () => {
    // node: testTimeout 60 с (T-026); инструмент ограничен теми же 60 с, тест —
    // 2×, чтобы отчёт об остановке попал в сообщение, а не срезался Vitest.
    expect(TOOL_TIMEOUT_MS).toBe(60_000);
    expect(TOOL_TEST_TIMEOUT_MS).toBe(2 * TOOL_TIMEOUT_MS);
    expect(TOOL_TEST_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
    expect(KILL_GRACE_MS).toBeLessThanOrEqual(TOOL_TIMEOUT_MS);
  });

  it("зависший инструмент останавливается по таймауту с пометкой, а не молчаливым null", async () => {
    const run = await runTool(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 200,
      killGraceMs: 1_000,
    });
    expect(run.timedOut).toBe(true);
    expect(run.status).toBeNull();
    expect(run.stderr).toContain("превышен таймаут 200 мс");
    expect(formatToolFailure(run, [])).toContain("таймаут");
  });

  it("SIGTERM без ответа добивается SIGKILL, процесс не остаётся висеть", async () => {
    const started = Date.now();
    const run = await runTool(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { timeoutMs: 200, killGraceMs: 200 },
    );
    expect(run.timedOut).toBe(true);
    expect(run.status).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("ошибка spawn даёт status null и отчёт «не запустился», отличимый от красного", async () => {
    const run = await runTool(`sofia-deploy-missing-tool-${process.pid}`, []);
    expect(run.status).toBeNull();
    expect(run.timedOut).toBe(false);
    expect(run.stderr).toContain("ENOENT");
    const message = formatToolFailure(run, []);
    expect(message).toContain("не запустился");
    expect(message).not.toContain("кодом");
  });

  it("заведомо ошибочная команда даёт красный тест со stderr, а не skip", async () => {
    const run = await runTool(process.execPath, [
      "-e",
      "process.stderr.write('tool failed: invalid Caddyfile'); process.exit(7)",
    ]);
    expect(run.status).toBe(7);
    expect(run.timedOut).toBe(false);
    const message = formatToolFailure(run, []);
    expect(message).toContain("tool failed: invalid Caddyfile");
    expect(message).toContain("кодом 7");
    expect(() => assertToolSuccess(run, [])).toThrow(/tool failed/);
    expect(() => assertToolSuccess({ ...run, status: 0 }, [])).not.toThrow();
    expect(() => assertToolSuccess({ ...run, status: 0, timedOut: true }, [])).toThrow(
      /таймаут/u,
    );
  });

  it("prepareDeployWorkspace убирает временный каталог, если копирование сорвалось", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "sofia-deploy-fail-"));
    const sourceDir = join(tmpRoot, "empty-source");
    mkdirSync(sourceDir);
    try {
      expect(() => prepareDeployWorkspace({ sourceDir, tmpRoot })).toThrow();
      expect(readdirSync(tmpRoot)).toEqual(["empty-source"]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

if (ENABLED) {
  const tools = detectDeployTools();

  /**
   * Регистрирует тест, если инструмент доступен, иначе — явный skip с причиной:
   * отсутствие Docker/Caddy не должно выглядеть пройденной проверкой.
   */
  const toolTest = (
    available: boolean,
    reason: string | undefined,
    name: string,
    run: () => Promise<void>,
  ): void => {
    if (available) {
      it(name, run, TOOL_TEST_TIMEOUT_MS);
      return;
    }
    it.skip(`${name} — пропущен: ${reason ?? "инструмент недоступен"}`, () => {});
  };

  describe("настоящие docker compose config и caddy validate (SOFIA_DEPLOY_TOOLS=1)", () => {
    toolTest(
      tools.compose.available,
      tools.compose.reason,
      "docker compose config --quiet принимает копии артефактов с пустым .env",
      async () => {
        const workspace = prepareDeployWorkspace();
        try {
          const run = await composeConfig(workspace);
          assertToolSuccess(run);
        } finally {
          workspace.cleanup();
        }
      },
    );

    toolTest(
      tools.caddy.available,
      tools.caddy.reason,
      `caddy validate принимает Caddyfile с -e APP_DOMAIN=${APP_DOMAIN_FOR_VALIDATE}`,
      async () => {
        const workspace = prepareDeployWorkspace();
        try {
          const run = await caddyValidate(workspace, tools.caddy.provider ?? "binary");
          assertToolSuccess(run);
        } finally {
          workspace.cleanup();
        }
      },
    );

    toolTest(
      tools.caddy.available,
      tools.caddy.reason,
      "самопроверка: подложенный невалидный Caddyfile краснит гейт",
      async () => {
        const workspace = prepareDeployWorkspace();
        try {
          // Незакрытый блок — синтаксическая ошибка, которую ловит настоящий
          // Caddy; если validate её примет, самопроверка упадёт.
          writeFileSync(
            resolve(workspace.deployDir, "Caddyfile"),
            `{\$APP_DOMAIN} {\n  respond "ok"\n`,
            "utf8",
          );
          const run = await caddyValidate(workspace, tools.caddy.provider ?? "binary");
          // `status === null` — сбой spawn (ENOENT/EACCES), а не красный по
          // делу: такой тест обязан упасть здесь, а не пройти по стечению
          // обстоятельств (замечание ревью).
          expect(run.timedOut, "caddy validate не уложился в таймаут").toBe(false);
          expect(run.status, "caddy validate принял невалидный Caddyfile").toBeGreaterThan(0);
          expect(`${run.stderr}${run.stdout}`, "ожидалась ошибка Caddy, а не сбой запуска").toMatch(
            /Caddyfile/u,
          );
        } finally {
          workspace.cleanup();
        }
      },
    );

    toolTest(
      tools.compose.available,
      tools.compose.reason,
      "самопроверка: битый docker-compose.yml краснит гейт",
      async () => {
        const workspace = prepareDeployWorkspace();
        try {
          writeFileSync(
            resolve(workspace.deployDir, "docker-compose.yml"),
            "services:\n  app: [unclosed\n",
            "utf8",
          );
          const run = await composeConfig(workspace);
          expect(run.timedOut, "docker compose config не уложился в таймаут").toBe(false);
          expect(run.status, "docker compose config принял битый YAML").toBeGreaterThan(0);
          expect(
            `${run.stderr}${run.stdout}`,
            "ожидалась ошибка YAML, а не сбой запуска",
          ).toMatch(/yaml|unexpected|line \d+/iu);
        } finally {
          workspace.cleanup();
        }
      },
    );
  });
} else {
  describe("настоящие инструменты деплоя (opt-in)", () => {
    it.skip(
      "docker compose config и caddy validate запускаются только с SOFIA_DEPLOY_TOOLS=1 (`npm run test:deploy`); npm test не требует Docker и сети",
      () => {},
    );
  });
}
