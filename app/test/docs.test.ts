/**
 * Документация запуска, TMA и гейтов (T-017, T-018, T-022).
 *
 * Тест проверяет не формулировки README, а контракт документации:
 * - каждый `npm run <script>` в документах существует в `package.json`;
 * - каждый упомянутый файл проекта существует;
 * - в документации есть обязательные env-ключи, маршруты, схемы и пути,
 *   включая UI-скрипты `build:web`/`dev:web` и каталог `web/`;
 * - документация T-017 не потеряла разделы-контракты: команды запуска
 *   (`npm ci`/`npm run build`/`npm start`), long polling вместо webhook,
 *   health-only, TTL аудио 24 ч и лимит 600 с, лимиты JSON/аудио
 *   (64 КиБ/20 МБ/90 с/180 с), `no-store`/SPA-fallback, `timingSafeEqual`,
 *   troubleshooting, пилотный чек-лист с чекбоксами, DOCX в LibreOffice Writer,
 *   `restoredWords` и opt-in тест на живом Postgres;
 * - T-022 добавила контракт TMA: локальный HTTPS-туннель (cloudflared/ngrok),
 *   `TMA_PUBLIC_URL`, лимиты/бюджет p95 и состояния, troubleshooting
 *   401/403/409/413/502, портируемость (`TelegramContext`,
 *   `window.__SOFIA_NATIVE__`, оболочка Android/iOS без React Native),
 *   пилотный чек-лист US-1…US-7 на двух последних мажорных версиях Android/iOS,
 *   откат на бота и на предыдущую версию, ADR-034…036 и индекс `MEMORY.md`;
 * - в документацию не попали значения секретов и строк подключения.
 *
 * Поэтому текст README можно переписывать, не ломая тест: проверяются ключи,
 * пути, скрипты и наличие разделов, а не их формулировки.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIG_ENV_KEYS } from "../src/config.js";
import { SECRET_PATTERNS as COMMON_SECRET_PATTERNS } from "./helpers/secrets.js";
import { EXPORT_FORMATS, EXPORT_SCOPES } from "../src/domain/export.js";

const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));

const readText = (path: string): string => readFileSync(resolve(APP_ROOT, path), "utf8");

const README = readText("README.md");
const AGENTS = readText("AGENTS.md");
const ENV_EXAMPLE = readText(".env.example");
const DEPLOY_README = readText("deploy/README.md");
const MEMORY = readText("memory/MEMORY.md");
const ADR_DOCS = [
  {
    name: "memory/decisions/034-tma-channel-initdata-and-origin.md",
    text: readText("memory/decisions/034-tma-channel-initdata-and-origin.md"),
  },
  {
    name: "memory/decisions/035-ui-portability-native-bridge.md",
    text: readText("memory/decisions/035-ui-portability-native-bridge.md"),
  },
  {
    name: "memory/decisions/036-deploy-docs-pilot-and-rollback.md",
    text: readText("memory/decisions/036-deploy-docs-pilot-and-rollback.md"),
  },
];
const PACKAGE = JSON.parse(readText("package.json")) as {
  scripts?: Record<string, string>;
};
const SCRIPTS = PACKAGE.scripts ?? {};

const DOCS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "README.md", text: README },
  { name: "AGENTS.md", text: AGENTS },
  { name: ".env.example", text: ENV_EXAMPLE },
  { name: "deploy/README.md", text: DEPLOY_README },
  ...ADR_DOCS,
];

/** Признаки настоящих секретов и строк подключения, которым не место в docs. */
const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  ...COMMON_SECRET_PATTERNS,
  { name: "маркер рукописи из e2e", pattern: /МАРКЕР-РУКОПИСИ|ОТМЕНЁННЫЙ-ФРАГМЕНТ/u },
];

/** `npm run <script>` из документации: имя скрипта, а не фраза вокруг него. */
function documentedScripts(text: string): string[] {
  return [...text.matchAll(/\bnpm run ([a-z][a-z0-9:-]*[a-z0-9])/gu)].map(
    (match) => match[1] ?? "",
  );
}

/** Пути файлов проекта, упомянутые в документации (без шаблонов и примеров). */
function documentedPaths(text: string): string[] {
  const matches = text.matchAll(
    /\b(?:src|web|test|scripts)\/[\w./-]+\.(?:tsx|ts|css|json|mjs|sql|html)/gu,
  );
  const paths = [...matches].map((match) => match[0]);
  return paths.filter(
    (path) => !path.includes("NNN") && !path.includes("*") && !path.includes("..."),
  );
}

/**
 * Путь из документации: дерево `web/` в AGENTS.md записано относительно `web/`
 * (`test/setup.ts`), поэтому файл ищется и в корне приложения, и в `web/`.
 */
function docPathExists(path: string): boolean {
  return (
    existsSync(resolve(APP_ROOT, path)) ||
    existsSync(resolve(APP_ROOT, "web", path)) ||
    existsSync(resolve(APP_ROOT, "web", "src", path))
  );
}

describe("package.json: скрипты сборки, тестов и типов", () => {
  it("build собирает backend и UI, build:web — только vite build", () => {
    expect(SCRIPTS["build"]).toContain("build:backend");
    expect(SCRIPTS["build"]).toContain("build:web");
    expect(SCRIPTS["build:backend"]).toContain("tsc -p tsconfig.build.json");
    expect(SCRIPTS["build:backend"]).toContain("copy-migrations");
    expect(SCRIPTS["build:web"]).toContain("vite build");
    expect(SCRIPTS["build:web"]).toContain("web");
  });

  it("dev:web поднимает Vite, lint проверяет оба tsconfig, test — vitest", () => {
    expect(SCRIPTS["dev:web"]).toContain("vite");
    expect(SCRIPTS["dev"]).toContain("tsx src/index.ts");
    expect(SCRIPTS["lint"]).toContain("tsc --noEmit");
    expect(SCRIPTS["lint"]).toContain("web/tsconfig.json");
    expect(SCRIPTS["test"]).toContain("vitest run");
    // Скан собранного бандла входит в штатный прогон, а не в opt-in.
    expect(SCRIPTS["test"]).toContain("SOFIA_TEST_BUILD=1");
    expect(SCRIPTS["test:build"]).toContain("vitest run");
    expect(SCRIPTS["start"]).toContain("node dist/index.js");
    expect(SCRIPTS["migrate"]).toBeDefined();
    expect(SCRIPTS["latency"]).toBeDefined();
  });

  it("все npm run из документации существуют в package.json", () => {
    for (const doc of DOCS) {
      for (const script of documentedScripts(doc.text)) {
        expect(Object.keys(SCRIPTS), `${doc.name}: npm run ${script}`).toContain(
          script,
        );
      }
    }
  });

  it("README и AGENTS описывают UI-скрипты и каталог web/", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("npm run build:web");
      expect(doc).toContain("npm run dev:web");
      expect(doc).toContain("web/");
      expect(doc).toContain("vitest");
    }
    expect(README).toContain("web/dist");
    expect(README).toContain("TMA_STATIC_DIR");
    expect(README).toContain("jsdom");
    expect(AGENTS).toContain("web/src/");
    expect(AGENTS).toContain("web/src/telegram/adapter.ts");
    expect(AGENTS).toContain("test/setup.ts");
    expect(AGENTS).toContain("test/web-build.test.ts");
    expect(AGENTS).toContain("vitest.config.ts");
  });

  it("упомянутые в документации файлы существуют", () => {
    for (const doc of DOCS) {
      for (const path of documentedPaths(doc.text)) {
        expect(docPathExists(path), `${doc.name}: ${path}`).toBe(true);
      }
    }
  });
});

describe(".env.example: полнота и пустые значения", () => {
  it("содержит все переменные, которые читает src/config.ts", () => {
    for (const key of CONFIG_ENV_KEYS) {
      expect(ENV_EXAMPLE).toMatch(new RegExp(`^${key}=$`, "m"));
    }
  });

  it("не содержит переменных вне конфига и непустых значений", () => {
    const keys = ENV_EXAMPLE.split(/\r?\n/)
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => line.slice(0, line.indexOf("=")));
    expect(new Set(keys)).toEqual(new Set(CONFIG_ENV_KEYS));
    expect(keys).toHaveLength(CONFIG_ENV_KEYS.length);

    const withValues = ENV_EXAMPLE.split(/\r?\n/).filter((line) =>
      /^[A-Z][A-Z0-9_]*=.+/.test(line),
    );
    expect(withValues).toEqual([]);
  });

  it("документирует каждую переменную в README", () => {
    for (const key of CONFIG_ENV_KEYS) {
      expect(README).toContain(key);
    }
  });
});

describe("README: запуск, лимиты и данные", () => {
  it("фиксирует требования Node.js 22 и Postgres 16", () => {
    expect(README).toMatch(/Node\.js 22/u);
    expect(README).toMatch(/Postgres 16/u);
    // Режим без бота: условие запуска long polling по env-ключам и health-only.
    expect(README).toContain("TELEGRAM_BOT_TOKEN");
    expect(README).toContain("DATABASE_URL");
  });

  it("содержит обязательные команды запуска и гейтов", () => {
    for (const command of [
      "npm ci",
      "cp .env.example .env",
      "npm run migrate",
      "npm run dev",
      "npm run dev:web",
      "npm run build",
      "npm run build:web",
      "npm start",
      "npm test",
      "npm run lint",
      "npm run test:build",
    ]) {
      expect(README, command).toContain(command);
    }
  });

  it("объясняет long polling, webhook и режим health-only", () => {
    expect(README).toMatch(/long polling/u);
    expect(README).toMatch(/webhook/u);
    expect(README).toMatch(/health-only/u);
  });

  it("описывает TTL аудио 24 ч, лимит 600 с, каталоги и лимиты по env-ключам", () => {
    for (const key of [
      "AUDIO_TTL_HOURS",
      "AUDIO_DIR",
      "PENDING_TTL_MINUTES",
      "TMA_AUDIO_MAX_BYTES",
      "TMA_JSON_MAX_BYTES",
    ]) {
      expect(README).toContain(key);
    }
    expect(README).toMatch(/24 ч|24 часа/u);
    expect(README).toMatch(/600 с|600 секунд/u);
    expect(README).toMatch(/10 минут/u);
    expect(README).toContain("20000000");
    expect(README).toContain("65536");
    expect(README).toMatch(/20 МБ/u);
    expect(README).toMatch(/64 КиБ/u);
    expect(README).toMatch(/90 с/u);
    expect(README).toMatch(/180 с/u);
    expect(README).toContain("EXPORT_DIR");
  });

  it("описывает бюджет p95, состояния интерфейса и голосовой fallback", () => {
    expect(README).toContain("npm run latency");
    expect(README).toMatch(/p95/u);
    expect(README).toMatch(/60 с/u);
    for (const marker of [
      "Расшифровываю…",
      "Готовлю правку…",
      "Файл отправлен в чат бота",
      "Дождитесь окончания обработки.",
    ]) {
      expect(README, marker).toContain(marker);
    }
    // Резервный путь: голосовое в чат бота проходит тот же конвейер.
    expect(README).toMatch(/резервн/u);
    expect(README).toMatch(/голосов/u);
  });

  it("описывает локальный HTTPS-туннель и открытие TMA из бота", () => {
    for (const marker of [
      "cloudflared",
      "ngrok",
      "TMA_PUBLIC_URL",
      "https://",
      "Открыть TMA",
      "npm run dev:web",
      "initData",
      "web/dist",
      "/health",
      "/ready",
    ]) {
      expect(README, marker).toContain(marker);
    }
    expect(README).toMatch(/туннел/u);
  });

  it("описывает форматы и цели экспорта из контракта", () => {
    for (const format of EXPORT_FORMATS) {
      expect(README, format).toContain(format);
    }
    for (const scope of EXPORT_SCOPES) {
      expect(README, scope).toContain(scope);
    }
    expect(README).toContain("EXPORT_FORMATS");
    expect(README).toContain("EXPORT_SCOPES");
    // DOCX проверяется вручную в LibreOffice Writer, а не в гейте.
    expect(README).toMatch(/DOCX/u);
    expect(README).toMatch(/LibreOffice Writer/u);
    expect(README).toMatch(/Heading 1/u);
  });
});

describe("README: портируемость и оболочка Android/iOS", () => {
  it("фиксирует TelegramContext и мост window.__SOFIA_NATIVE__", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("TelegramContext");
      expect(doc).toContain("__SOFIA_NATIVE__");
      expect(doc).toContain("initData");
    }
  });

  it("описывает переиспользование сборки, API-клиента и экранов без React Native", () => {
    for (const marker of [
      "Android",
      "iOS",
      "React Native",
      "WebView",
      "web/dist",
      "API-клиент",
      "экраны",
      "оболочк",
    ]) {
      expect(README, marker).toContain(marker);
    }
    expect(README).toMatch(/без React Native|React Native не нужен/u);
    expect(README).toMatch(/переиспольз/u);
  });

  it("AGENTS фиксирует стек, структуру web/ и границы домена", () => {
    for (const marker of [
      "React 19",
      "Vite",
      "TanStack Query",
      "React Router",
      "web/src/telegram/adapter.ts",
      "src/api/contracts.ts",
      "src/domain/",
      "src/services/",
      "src/ports/",
      "window.Telegram.WebApp",
    ]) {
      expect(AGENTS, marker).toContain(marker);
    }
    // Правила «домен не знает HTTP/React» и «тесты без сети».
    expect(AGENTS).toMatch(/Домен не знает HTTP и React/u);
    expect(AGENTS).toMatch(/не импортируют/u);
    expect(AGENTS).toMatch(/Тесты без сети/u);
    expect(AGENTS).toMatch(/без сети/u);
  });
});

describe("README: пилотный чек-лист US-1…US-7 и откат", () => {
  it("покрывает US-1…US-7 в пилотном чек-листе с чекбоксами", () => {
    expect(README).toMatch(/^## .*US-1…US-7/mu);
    for (const story of ["US-1", "US-2", "US-3", "US-4", "US-5", "US-6", "US-7"]) {
      expect(README, story).toContain(story);
    }
    // Чекбоксы, а не только перечисление сценариев: пилот проходят по пунктам.
    expect(README.match(/^- \[ \]/gmu)?.length ?? 0).toBeGreaterThanOrEqual(40);
    expect(README).toContain("npm run latency");
  });

  it("покрывает Android и iOS (две последние мажорные версии) и матрицу сценариев", () => {
    expect(README).toMatch(/Android/u);
    expect(README).toMatch(/iOS/u);
    expect(README).toMatch(/(?:две|2) последние мажорные версии/iu);
    for (const marker of [
      "Открыть TMA",
      "10 минут",
      "600 с",
      "Применить",
      "Отменить",
      "Markdown",
      "DOCX",
      "LibreOffice Writer",
      "initData",
      "light/dark",
    ]) {
      expect(README, marker).toContain(marker);
    }
    // Два аккаунта, старая кнопка и прямая ссылка без initData — отдельные пункты.
    expect(README).toMatch(/второй\s+Telegram-аккаунт/iu);
    expect(README).toMatch(/старые\s+inline-кнопки/iu);
    expect(README).toMatch(/без\s+`?initData`?/iu);
  });

  it("описывает откат на бота и предыдущую версию", () => {
    expect(README).toMatch(/^## .*Откат/mu);
    for (const marker of [
      "TMA_PUBLIC_URL",
      "tma_unavailable",
      "голосов",
      "pg_dump",
      "docker compose",
      "/health",
      "/ready",
    ]) {
      expect(README, marker).toContain(marker);
    }
    expect(DEPLOY_README).toMatch(/Откат/u);
    expect(DEPLOY_README).toContain("US-1…US-7");
    expect(DEPLOY_README).toContain("TMA_PUBLIC_URL");
  });
});

describe("README: TMA, initData, статика и API", () => {
  it("документирует /health и /ready без привязки к формулировкам", () => {
    expect(README).toContain("/health");
    expect(README).toContain("/ready");
    expect(README).toContain("503");
  });

  it("документирует проверку initData и Origin", () => {
    for (const marker of [
      "X-Telegram-Init-Data",
      "HMAC-SHA256",
      "timingSafeEqual",
      "auth_date",
      "Origin",
      "tma_unavailable",
      "401",
      "403",
    ]) {
      expect(README).toContain(marker);
    }
  });

  it("документирует статику, кэш и заголовки безопасности", () => {
    for (const marker of [
      "SPA-fallback",
      "no-store",
      "immutable",
      "Content-Security-Policy",
      "X-Content-Type-Options",
      "Referrer-Policy",
      "Permissions-Policy",
      "TMA_STATIC_DIR",
    ]) {
      expect(README).toContain(marker);
    }
  });

  it("документирует идемпотентность создающих запросов", () => {
    for (const marker of ["Idempotency-Key", "400 validation_error", "409 busy", "api_requests"]) {
      expect(README).toContain(marker);
    }
    expect(AGENTS).toContain("IDEMPOTENT_ROUTES");
    expect(AGENTS).toContain("api_requests");
  });

  it("документирует API книг, глав и текст главы по контрактам", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "/api/books",
        "/api/books/:bookId/chapters",
        "/api/chapters/:chapterId",
        "/api/chapters/:chapterId/move",
        "/api/chapters/:chapterId/activate",
        "activeBookId",
        "activeChapterId",
        "totalWords",
        "wordCount",
        "400 validation_error",
        "404 not_found",
        "book_settings",
        "author_settings",
      ]) {
        expect(doc, marker).toContain(marker);
      }
    }
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("chapterTextResponseSchema");
    }
    expect(AGENTS).toContain("apiChapterTextSchema");
    expect(AGENTS).toContain("handlers/books.ts");
    expect(AGENTS).toContain("handlers/chapters.ts");
    expect(AGENTS).toContain("test/api-books.test.ts");
    expect(AGENTS).toContain("test/api-chapters.test.ts");
    expect(AGENTS).toContain("test/api-chapter-text.test.ts");
    expect(AGENTS).toContain("getChapterContext");
    expect(AGENTS).toContain("chapterTitleRequestSchema");
    expect(AGENTS).toContain("chapterStructureSchema");
  });

  it("документирует диктовку, предпросмотр и решение по правке", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "/api/dictation/text",
        "/api/dictation/audio",
        "/api/dictation/pending",
        "/api/edits/text",
        "/api/edits/audio",
        "/api/edits/:editId",
        "/api/edits/:editId/apply",
        "/api/edits/:editId/reject",
        "/api/edits/undo",
        "editPreviewResponseSchema",
        "editApplyResponseSchema",
        "editRejectResponseSchema",
        "editUndoResponseSchema",
        "asr_failed",
        "edit_stale",
        "edit_already_decided",
        "chapter_changed",
        "nothing_to_undo",
        "no_active_chapter",
        "restoredWords",
      ]) {
        expect(doc, marker).toContain(marker);
      }
    }
    expect(AGENTS).toContain("llm_failed");
    expect(AGENTS).toContain("test/api-dictation.test.ts");
    expect(AGENTS).toContain("test/api-edits.test.ts");
    expect(AGENTS).toContain("test/api-edit-decisions.test.ts");
    // Транзакции и блокировки на живом Postgres — opt-in, но упомянуты.
    expect(AGENTS).toContain("edit-transaction-live.test.ts");
    expect(AGENTS).toContain("domain/edit-preview.ts");
    expect(AGENTS).toContain("editInstructionRequestSchema");
  });

  it("документирует экспорт TMA и его контракт", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "/api/export",
        "exportRequestSchema",
        "exportResponseSchema",
        "empty-book",
        "export_failed",
        "409 busy",
        "404 not_found",
      ]) {
        expect(doc, marker).toContain(marker);
      }
    }
    expect(AGENTS).toContain("handlers/export.ts");
    expect(AGENTS).toContain("test/api-export.test.ts");
    expect(AGENTS).toContain("createTelegramMessagingPort");
  });
});

describe("README: troubleshooting по кодам и туннелю", () => {
  it("содержит troubleshooting с типовыми сбоями", () => {
    expect(README).toMatch(/Troubleshooting/u);
    for (const topic of ["DATABASE_URL", "GEMINI_API_KEY", "npm ci"]) {
      expect(README, topic).toContain(topic);
    }
  });

  it("объясняет 401, 403, 409, 413 и 502", () => {
    for (const code of ["401", "403", "409", "413", "502"]) {
      expect(README, code).toContain(code);
    }
    for (const marker of [
      "forbidden_origin",
      "busy",
      "payload_too_large",
      "asr_failed",
      "planning_failed",
      "export_failed",
      "TMA_PUBLIC_URL",
      "cloudflared",
      "ngrok",
    ]) {
      expect(README, marker).toContain(marker);
    }
  });
});

describe("AGENTS.md: стек, структура и правила", () => {
  it("фиксирует стек, структуру и команды", () => {
    for (const marker of [
      "Node.js 22",
      "Postgres 16",
      "grammY",
      "Vitest",
      "src/",
      "npm ci",
      "npm test",
      "npm run lint",
      "npm run migrate",
      "specs/002-mvp/plan.md",
      "README.md",
      "deploy/README.md",
      "src/db/migrations",
      "test/",
    ]) {
      expect(AGENTS).toContain(marker);
    }
  });

  it("фиксирует правила тестов и секретов по ключам", () => {
    expect(AGENTS).toMatch(/без сети/u);
    expect(AGENTS).toMatch(/токен/u);
    expect(AGENTS).toMatch(/\.env/u);
    expect(AGENTS).toMatch(/секрет/u);
  });
});

describe("ADR-034…036 и индекс памяти", () => {
  it("ADR-файлы существуют и описывают свои темы", () => {
    const [channel, portability, deploy] = ADR_DOCS;
    expect(channel?.text).toMatch(/initData/u);
    expect(channel?.text).toMatch(/HTTPS/u);
    expect(channel?.text).toMatch(/туннел/u);
    // Номера из tasks.md заняты старыми ADR — связь с ними зафиксирована.
    expect(channel?.text).toContain("ADR-018");
    expect(portability?.text).toContain("ADR-019");
    expect(deploy?.text).toContain("ADR-020");
    expect(portability?.text).toContain("TelegramContext");
    expect(portability?.text).toContain("__SOFIA_NATIVE__");
    expect(portability?.text).toMatch(/Android/u);
    expect(portability?.text).toMatch(/iOS/u);
    expect(deploy?.text).toMatch(/откат/u);
    expect(deploy?.text).toMatch(/US-1…US-7/u);
    expect(deploy?.text).toMatch(/Compose|Caddy/u);
  });

  it("индекс MEMORY.md ссылается на ADR-034…036", () => {
    for (const adr of ADR_DOCS) {
      expect(MEMORY).toContain(adr.name.replace("memory/", ""));
    }
  });
});

describe("документация без секретов и рукописей", () => {
  it("не содержит ключей, токенов, строк подключения и текстов рукописей", () => {
    for (const doc of DOCS) {
      for (const { name, pattern } of SECRET_PATTERNS) {
        expect(doc.text, `${doc.name}: ${name}`).not.toMatch(pattern);
      }
    }
  });
});
