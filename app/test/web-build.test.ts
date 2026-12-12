/**
 * Гейт клиентского бандла (T-006): сборка `web/dist` не содержит секретов,
 * Telegram SDK и живого `initData`, а единственный файл, читающий
 * `window.Telegram.WebApp`, — адаптер.
 *
 * Тест собирает UI через настоящий `vite build` во временный каталог, поэтому
 * проверяется фактический билд, а не только исходники. Сеть не нужна:
 * `vite` и плагины стоят локально.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB_ROOT = join(APP_ROOT, "web");
const VITE_BIN = join(APP_ROOT, "node_modules", "vite", "bin", "vite.js");

const SECRET_NAMES = [
  "TELEGRAM_BOT_TOKEN",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "DATABASE_URL",
] as const;

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".css", ".html"] as const;

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

function listFiles(root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      result.push(...listFiles(path));
    } else if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      result.push(path);
    }
  }
  return result;
}

const sourceFiles = listFiles(join(WEB_ROOT, "src"));
const sourceEntries = sourceFiles.map((path) => ({
  path,
  text: readText(path),
}));
const productionSources = sourceEntries.filter(
  (entry) => !entry.path.endsWith(".test.ts") && !entry.path.endsWith(".test.tsx"),
);

const readScripts = (): Record<string, string> => {
  const packageJson = JSON.parse(readText(join(APP_ROOT, "package.json"))) as {
    scripts?: Record<string, string>;
  };
  return packageJson.scripts ?? {};
};

describe("npm-скрипты сборки и проверки типов", () => {
  const scripts = readScripts();

  it("build собирает backend и web/dist через vite build", () => {
    expect(scripts["build"]).toBeDefined();
    expect(scripts["build"]).toContain("build:backend");
    expect(scripts["build"]).toContain("build:web");
    expect(scripts["build:backend"]).toContain("tsc -p tsconfig.build.json");
    expect(scripts["build:web"]).toContain("vite build");
  });

  it("dev раздаёт собранный UI тем же сервером, dev:web поднимает Vite", () => {
    expect(scripts["dev"]).toContain("tsx src/index.ts");
    expect(scripts["dev:web"]).toContain("vite");
    const viteConfig = readText(join(WEB_ROOT, "vite.config.ts"));
    expect(viteConfig).toMatch(/proxy:\s*\{/);
    expect(viteConfig).toContain('"/api"');
    expect(viteConfig).toContain("outDir: \"dist\"");

    // `npm run dev` раздаёт web/dist тем же сервером: конфиг по умолчанию
    // указывает на него, а HTTP-слой передаёт каталог в serveStatic.
    const configSource = readText(join(APP_ROOT, "src", "config.ts"));
    expect(configSource).toContain('default("./web/dist")');
    const serverSource = readText(join(APP_ROOT, "src", "http", "server.ts"));
    expect(serverSource).toContain("deps.config.tmaStaticDir");
  });

  it("lint проверяет web/tsconfig.json", () => {
    expect(scripts["lint"]).toContain("web/tsconfig.json");
    expect(existsSync(join(WEB_ROOT, "tsconfig.json"))).toBe(true);
  });
});

describe("web/dist в .gitignore", () => {
  it("собранный UI не коммитится", () => {
    const gitignore = readText(join(APP_ROOT, ".gitignore"));
    expect(gitignore).toMatch(/^web\/dist\/$/m);
  });
});

describe("исходники UI: границы адаптера и безопасность", () => {
  it("только telegram/adapter.ts читает window.Telegram.WebApp", () => {
    const readers = productionSources
      .filter((entry) => /window\.Telegram|Telegram\.WebApp|__SOFIA_NATIVE__/.test(entry.text))
      .map((entry) => entry.path);
    expect(readers).toHaveLength(1);
    expect(readers[0]?.endsWith(join("telegram", "adapter.ts"))).toBe(true);
  });

  it("экраны и компоненты не подключают Telegram SDK", () => {
    for (const entry of productionSources) {
      expect(entry.text, entry.path).not.toMatch(
        /@telegram-apps|telegram-web-app\.js|telegram\.org/,
      );
    }
    const indexHtml = readText(join(WEB_ROOT, "index.html"));
    expect(indexHtml).not.toMatch(/telegram\.org|telegram-web-app/);
  });

  it("не использует innerHTML и dangerouslySetInnerHTML", () => {
    for (const entry of productionSources) {
      expect(entry.text, entry.path).not.toMatch(/dangerouslySetInnerHTML/);
      expect(entry.text, entry.path).not.toMatch(/\.innerHTML\s*=/);
    }
  });

  it("не содержит имён секретных переменных и значений initData", () => {
    for (const entry of productionSources) {
      for (const secret of SECRET_NAMES) {
        expect(entry.text, `${entry.path}: ${secret}`).not.toContain(secret);
      }
      // Значение initData приходит из адаптера в рантайме: в коде и фикстурах
      // не должно быть ни готовой строки, ни её характерных полей.
      expect(entry.text, entry.path).not.toMatch(/query_id=|auth_date=|hash=/);
      expect(entry.text, entry.path).not.toMatch(
        /initData\s*[:=]\s*["'`][^"'`]+["'`]/,
      );
    }
  });

  it("все экраны объявлены в routes.tsx, а URL-пути — в paths.ts", () => {
    const routes = readText(join(WEB_ROOT, "src", "routes.tsx"));
    const paths = readText(join(WEB_ROOT, "src", "paths.ts"));

    // Шаблоны маршрутов с параметрами остаются в таблице маршрутов.
    for (const path of [
      "/books/:bookId/chapters",
      "/chapters/:chapterId",
      "/chapters/:chapterId/dictate",
      "/chapters/:chapterId/edit",
      "/edits/:editId",
    ]) {
      expect(routes).toContain(`"${path}"`);
    }
    expect(routes).toContain('path: "*"');
    expect(routes).toContain("PATHS.books");
    expect(routes).toContain("PATHS.export");

    // Ссылки экранов строятся из PATHS, а не из строк по месту.
    for (const path of [
      '"/books"',
      '"/export"',
      "`/books/${bookId}/chapters`",
      "`/chapters/${chapterId}`",
      "`/edits/${editId}`",
    ]) {
      expect(paths).toContain(path);
    }
  });
});

describe("собранный клиентский бандл", () => {
  let outDir = "";

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), "sofia-web-dist-"));
    execFileSync(
      process.execPath,
      [VITE_BIN, "build", WEB_ROOT, "--outDir", outDir, "--emptyOutDir", "--logLevel", "warn"],
      {
        cwd: APP_ROOT,
        stdio: "pipe",
        env: { ...process.env, NODE_ENV: "production" },
        timeout: 120_000,
      },
    );
  }, 180_000);

  afterAll(() => {
    if (outDir) {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  const bundleFiles = (): string[] => {
    const assets = join(outDir, "assets");
    const names = existsSync(assets)
      ? readdirSync(assets).map((name) => join(assets, name))
      : [];
    return [...names, join(outDir, "index.html")];
  };

  it("собирает index.html и JS-ассеты без внешних скриптов", () => {
    const indexHtml = readText(join(outDir, "index.html"));
    expect(indexHtml).toContain('<div id="root"></div>');
    expect(indexHtml).toContain('lang="ru"');
    expect(indexHtml).not.toMatch(/src="https?:/);

    const assets = readdirSync(join(outDir, "assets"));
    expect(assets.some((name) => name.endsWith(".js"))).toBe(true);
    expect(assets.some((name) => name.endsWith(".css"))).toBe(true);
  });

  it("не содержит секретных переменных, SDK и живого initData", () => {
    const bundle = bundleFiles()
      .filter((path) => existsSync(path))
      .map((path) => ({ path, text: readText(path) }));

    for (const { path, text } of bundle) {
      for (const secret of SECRET_NAMES) {
        expect(text, `${path}: ${secret}`).not.toContain(secret);
      }
      expect(text, path).not.toMatch(/telegram-web-app|telegram\.org|@telegram-apps/);
      // Живое значение initData приходит из WebApp в рантайме: в бандле нет
      // ни характерных полей строки, ни непустой константы initData.
      expect(text, path).not.toMatch(/query_id=|auth_date=/);
      expect(text, path).not.toMatch(/initData["']?\s*[:=]\s*["'][^"']+["']/);
    }
  });

  it("отправляет initData заголовком и читает WebApp только из адаптера", () => {
    const js = bundleFiles()
      .filter((path) => path.endsWith(".js"))
      .map((path) => readText(path))
      .join("\n");

    expect(js).toContain("X-Telegram-Init-Data");
    expect(js).toContain("initData");
    const telegramReads = js.match(/Telegram\s*\??\.\s*WebApp/g) ?? [];
    // После минификации единственное чтение window.Telegram.WebApp остаётся
    // внутри адаптера; SDK-пакета и второго чтения в экранах нет.
    expect(telegramReads).toHaveLength(1);
    expect(js).toContain("__SOFIA_NATIVE__");
  });
});
