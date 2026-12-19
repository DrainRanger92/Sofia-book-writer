/**
 * Документация запуска, TMA и гейтов (T-017, T-018, T-022, 007/T-009).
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
 * - T-009 спеки 007 добавила контракт голосовой диктовки и черновиков:
 *   ASR-текст в `dictation_texts` (бессрочно, без TTL), маршруты
 *   `/api/dictation/texts*`, экран `/drafts`, статусы/этапы, фоновую очередь,
 *   подтверждение `raw`/`formatted`, `draft_saved` при удалённой целевой главе,
 *   неизменность `pending_dictations`, TTL аудио 24 ч и retention, отсутствие
 *   обработки голосовых ботом, ADR-029/ADR-057 и неизменность ручного
 *   чек-листа владельца с чекбоксами;
 * - T-012 спеки 008 добавила контракт удаления и визуального обновления:
 *   `DELETE /api/books/:bookId` и `DELETE /api/chapters/:chapterId` (`204`,
 *   без `Idempotency-Key`, `404 not_found`, `503 tma_unavailable`, каскад,
 *   перенумерация `0…N-1`, сохранность `dictation_texts`), удаление книги и
 *   главы в TMA с инлайн-подтверждением «Удалить?»/«Да»/«Отмена» и поведением
 *   активной сущности, обязательный `type` в `PLAN_EDIT_SYSTEM_PROMPT` и
 *   нормализацию однозначной обёртки в `parseModelEditPlan`, обновлённые
 *   визуальный стиль, темы и `prefers-reduced-motion`, ADR-059/ADR-067 и
 *   ссылку в `MEMORY.md`;
 * - в документацию не попали значения секретов и строк подключения.
 *
 * Поэтому текст README можно переписывать, не ломая тест: проверяются ключи,
 * пути, скрипты и наличие разделов, а не их формулировки.
 */
import { createHash } from "node:crypto";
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
const PHONE_README = readText("deploy/phone/README.md");
const PHONE_ENV_EXAMPLE = readText("deploy/phone/.env.example");
const PHONE_STAND = readText("deploy/phone/stand.sh");
const MEMORY = readText("memory/MEMORY.md");
const ADR_029 = readText(
  "memory/decisions/029-bot-entry-only-and-safe-legacy.md",
);
const ADR_057 = readText(
  "memory/decisions/057-dictation-confirmation-drafts-and-queue.md",
);
const ADR_067 = readText(
  "memory/decisions/067-edit-plan-wrapper-delete-and-visual-direction.md",
);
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
const ADR_009 = {
  titleSearch: {
    name: "memory/decisions/082-draft-title-search-and-book-rename.md",
    text: readText(
      "memory/decisions/082-draft-title-search-and-book-rename.md",
    ),
  },
  paragraphScope: {
    name: "memory/decisions/083-paragraph-scoped-edit-contract.md",
    text: readText("memory/decisions/083-paragraph-scoped-edit-contract.md"),
  },
  visualSystem: {
    name: "memory/decisions/084-tma-visual-system-lamp-and-navigation.md",
    text: readText(
      "memory/decisions/084-tma-visual-system-lamp-and-navigation.md",
    ),
  },
};
const PACKAGE = JSON.parse(readText("package.json")) as {
  scripts?: Record<string, string>;
};
const SCRIPTS = PACKAGE.scripts ?? {};

const DOCS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "README.md", text: README },
  { name: "AGENTS.md", text: AGENTS },
  { name: ".env.example", text: ENV_EXAMPLE },
  { name: "deploy/README.md", text: DEPLOY_README },
  { name: "deploy/phone/README.md", text: PHONE_README },
  { name: "deploy/phone/.env.example", text: PHONE_ENV_EXAMPLE },
  ...ADR_DOCS,
  { name: "memory/decisions/029-bot-entry-only-and-safe-legacy.md", text: ADR_029 },
  {
    name: "memory/decisions/057-dictation-confirmation-drafts-and-queue.md",
    text: ADR_057,
  },
  {
    name: "memory/decisions/067-edit-plan-wrapper-delete-and-visual-direction.md",
    text: ADR_067,
  },
  ADR_009.titleSearch,
  ADR_009.paragraphScope,
  ADR_009.visualSystem,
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

/** Пункты ручного чек-листа владельца: строки `- [ ]` и их продолжения. */
function checkboxBlock(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let inCheckbox = false;
  for (const line of lines) {
    if (/^- \[ \]/.test(line)) {
      inCheckbox = true;
      kept.push(line);
      continue;
    }
    if (inCheckbox && /^ {6}\S/.test(line)) {
      kept.push(line);
      continue;
    }
    inCheckbox = false;
  }
  return kept.join("\n");
}

/** Документация без пунктов ручного чек-листа (он заморожен отдельно). */
function withoutCheckboxItems(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let inCheckbox = false;
  for (const line of lines) {
    if (/^- \[ \]/.test(line)) {
      inCheckbox = true;
      continue;
    }
    if (inCheckbox && /^ {6}\S/.test(line)) {
      continue;
    }
    inCheckbox = false;
    kept.push(line);
  }
  return kept.join("\n");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Ручной чек-лист владельца (US-1…US-7 и откат) заморожен: T-009 спеки 007
 * его не меняет. Хеш обновляется только осознанным решением владельца.
 */
const OWNER_CHECKLIST_SHA256 =
  "0b93ca12703acb4dceb42a829e721ebb2c264766b05bfad8067c0a3130f58ef7";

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

describe("README: переменные окружения", () => {
  /**
   * Полноту `.env.example` проверяет ровно один тест — `test/config.test.ts`
   * (T-025). Здесь только документация: каждая переменная конфига названа в
   * README, чтобы сценарии проходили без чтения кода.
   */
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

  it("описывает бюджет p95 и состояния интерфейса диктовки и черновиков", () => {
    expect(README).toContain("npm run latency");
    expect(README).toMatch(/p95/u);
    expect(README).toMatch(/60 с/u);
    for (const marker of [
      "Расшифровываю…",
      "Готовлю правку…",
      "Файл отправлен в чат бота",
      "Дождитесь окончания обработки.",
      "Не подтверждено",
      "В очереди на форматирование",
      "Форматируется…",
      "Готово: выберите вариант",
      "Ошибка форматирования",
      "Черновик",
      "Отформатировать",
      "Сохранить в черновик",
      "Удалить/отклонить",
      "Записать в главу",
    ]) {
      expect(README, marker).toContain(marker);
    }
    // Голосовые в чат бота больше не являются резервной диктовкой.
    expect(README).toMatch(/игнорир\p{L}* голосов/iu);
    expect(README).not.toMatch(/резервн\p{L}*\s+голосов\p{L}*\s+диктов/iu);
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

  it("объясняет квоту LLM и отличие временного 429", () => {
    for (const marker of [
      "429",
      "RESOURCE_EXHAUSTED",
      "generate_content_free_tier_requests",
      "quota-exhausted",
      "unformatted",
      "formatted",
      "notice",
      "llm_failed",
    ]) {
      expect(README, marker).toContain(marker);
    }
  });
});

describe("стенд на Linux-телефоне: runbook, env, скрипт и чек-лист", () => {
  const lower = (text: string): string => text.toLowerCase();

  it("README ссылается на runbook, а runbook содержит требования, env, операции и файлы", () => {
    expect(README).toContain("deploy/phone/README.md");
    expect(README).toContain("deploy/phone/stand.sh");
    for (const marker of [
      "Linux",
      "Node.js 22",
      "Postgres 16",
      "initdb",
      "pg_ctl",
      "psql",
      "cloudflared",
      "Whisper",
      "VPN",
      "VPS",
      "WireGuard",
      "Dockerfile",
      "docker-compose.yml",
      "Caddyfile",
      "cp .env.example .env",
      "chmod 600",
      "/health",
      "/ready",
      "state/logs/app.log",
      "state/logs/cloudflared.log",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_BOT_USERNAME",
      "GROQ_API_KEY",
      "OPENCODE_GO_API_KEY",
      "OPENCODE_GO_MODEL",
      "OPENCODE_GO_SESSION",
      "DATABASE_URL",
    ]) {
      expect(PHONE_README, marker).toContain(marker);
    }
    for (const file of [
      "deploy/phone/README.md",
      "deploy/phone/.env.example",
      "deploy/phone/stand.sh",
      "deploy/README.md",
      "deploy/.env.example",
      "deploy/Dockerfile",
      "deploy/docker-compose.yml",
      "deploy/Caddyfile",
    ]) {
      expect(existsSync(resolve(APP_ROOT, file)), file).toBe(true);
    }
    // Операции скрипта: документация не должна терять ни одну команду usage.
    const usageStart = PHONE_STAND.indexOf("usage() {");
    const usageEnd = PHONE_STAND.indexOf("\nUSAGE", usageStart);
    const usageBlock = PHONE_STAND.slice(usageStart, usageEnd);
    const operations = [
      ...usageBlock.matchAll(/^ {2}([a-z][a-z0-9-]*)(?: \[[^\]]+\])?\s+(?!<)/gmu),
    ].map((match) => match[1] ?? "");
    expect(operations).toContain("install");
    expect(operations).toContain("tunnel-stop");
    for (const op of operations) {
      expect(PHONE_README, op).toContain(`./stand.sh ${op}`);
      expect(README, op).toContain(op);
    }
  });

  it("описывает провайдеров по умолчанию и хранение ключа opencode-go", () => {
    for (const doc of [README, PHONE_README, AGENTS]) {
      for (const key of [
        "ASR_PROVIDER",
        "LLM_PROVIDER",
        "GROQ_API_KEY",
        "GEMINI_API_KEY",
        "OPENCODE_GO_API_KEY",
        "OPENCODE_GO_MODEL",
        "OPENCODE_GO_SESSION",
      ]) {
        expect(doc, key).toContain(key);
      }
    }
    for (const doc of [README, PHONE_README]) {
      expect(lower(doc)).toContain("groq");
      expect(lower(doc)).toContain("opencode-go");
      expect(lower(doc)).toContain("gemini");
      expect(doc).toContain("0600");
      expect(doc).toMatch(/бандл/u);
      expect(doc).toMatch(/лог/u);
    }
    expect(PHONE_README).toContain("deploy/.env.example");
    expect(PHONE_README).toContain("deploy/phone/.env.example");
    expect(PHONE_ENV_EXAMPLE).not.toMatch(/^GEMINI_API_KEY=/mu);
  });

  it("описывает quick tunnel cloudflared, смену URL и меню-кнопку", () => {
    for (const marker of [
      "cloudflared",
      "trycloudflare.com",
      "TMA_PUBLIC_URL",
      "setChatMenuButton",
      "tunnel",
      "tunnel-stop",
      "forbidden_origin",
      "403",
      "TMA",
    ]) {
      expect(PHONE_README, marker).toContain(marker);
      expect(README, marker).toContain(marker);
    }
  });

  it("содержит ручной чек-лист с чекбоксами на сценарий TMA стенда", () => {
    expect(PHONE_README.match(/^- \[ \]/gmu)?.length ?? 0).toBeGreaterThanOrEqual(20);
    expect(README.match(/^- \[ \]/gmu)?.length ?? 0).toBeGreaterThanOrEqual(40);
    for (const doc of [README, PHONE_README]) {
      for (const marker of [
        "planEdit",
        "apply",
        "reject",
        "undo",
        "Markdown",
        "DOCX",
        "groq",
        "opencode-go",
        "Gemini",
      ]) {
        expect(doc, marker).toContain(marker);
      }
    }
    // Проверка логов по провайдерам и отсутствию вызовов Gemini — отдельный пункт.
    expect(PHONE_README).toContain('"provider":"groq"');
    expect(PHONE_README).toContain('"provider":"opencode-go"');
    expect(PHONE_README).toContain('"provider":"gemini"');
  });

  it("troubleshooting покрывает отказы стенда и не печатает секреты", () => {
    for (const marker of [
      "VPN",
      "403",
      "cloudflared",
      "forbidden_origin",
      "OPENCODE_GO_API_KEY",
      "Postgres",
      "chmod 600",
      "initData",
      "секрет",
      "рукопис",
    ]) {
      expect(PHONE_README, marker).toContain(marker);
    }
    expect(PHONE_README).toMatch(/порт/iu);
    expect(PHONE_README).toMatch(/занят/iu);
  });

  it("AGENTS фиксирует ключи провайдеров, правила стенда и ограничение приёмки", () => {
    for (const marker of [
      "deploy/phone/stand.sh",
      "deploy/phone/README.md",
      "deploy/phone/.env",
      "deploy/phone/.env.example",
      "deploy/.env.example",
      "0600",
      "cloudflared",
      "forbidden_origin",
      "VPN",
      "Whisper",
      "Docker",
      "GEMINI_API_KEY",
      "OPENCODE_GO_API_KEY",
      "ASR_PROVIDER",
      "LLM_PROVIDER",
      "человек",
      "задачи-приёмки",
    ]) {
      expect(AGENTS, marker).toContain(marker);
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

describe("голосовая диктовка, черновики и роль бота (007/T-009)", () => {
  it("README и AGENTS описывают новые маршруты, статусы и экран /drafts", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "/api/dictation/texts",
        "/api/dictation/texts/:textId",
        "/api/dictation/texts/:textId/format",
        "/api/dictation/texts/:textId/draft",
        "/api/dictation/texts/:textId/confirm",
        "DELETE /api/dictation/texts/:textId",
        "/drafts",
        "DraftsScreen",
        "dictation_texts",
        "pending_dictations",
        "unconfirmed",
        "draft",
        "idle",
        "queued",
        "running",
        "ready",
        "failed",
        "raw",
        "formatted",
        "format_not_ready",
        "chapter_busy",
        "empty_result",
        "draft_saved",
        "appended",
        "dictationAudioResponseSchema",
        "dictationTextsListResponseSchema",
        "dictationTextDetailResponseSchema",
        "dictationTextFormatResponseSchema",
        "dictationTextDraftResponseSchema",
        "dictationTextConfirmRequestSchema",
        "dictationTextConfirmResponseSchema",
        "005_dictation_texts.sql",
        "Форматируется…",
        "Готово: выберите вариант",
        "Ошибка форматирования",
        "Не подтверждено",
        "Черновик",
        "Отформатировать",
        "Сохранить в черновик",
        "Удалить/отклонить",
        "Записать в главу",
        "ADR-055",
      ]) {
        expect(doc, marker).toContain(marker);
      }
    }
  });

  it("README описывает хранение, очередь, TTL/retention, идемпотентность и бота", () => {
    expect(README).toMatch(/бессрочн/u);
    expect(README).toMatch(/фонов\p{L}+ очеред/iu);
    expect(README).toMatch(/24 ч/u);
    expect(README).toContain("retention");
    expect(README).toContain("Idempotency-Key");
    expect(README).toContain("Черновиков пока нет");
    expect(README).toContain("refetchInterval");
    expect(README).toMatch(/игнорир\p{L}* голосов/iu);
    expect(README).not.toMatch(/резервн\p{L}*\s+голосов\p{L}*\s+диктов/iu);
  });

  it("AGENTS фиксирует новые модули структуры src/ и web/src/", () => {
    for (const marker of [
      "domain/dictation-texts.ts",
      "services/dictation-texts.ts",
      "services/formatting-queue.ts",
      "handlers/dictation-texts.ts",
      "db/repositories/",
      "dictation-texts",
      "web/src/api/dictation-texts.ts",
      "web/src/screens/DraftsScreen.tsx",
      "web/src/screens/DraftsScreen.test.tsx",
      "test/api-dictation-texts.test.ts",
      "test/formatting-queue.test.ts",
      "test/formatting-queue-restart.test.ts",
      "web/src/test/e2e-drafts.test.tsx",
      "web/src/test/ui-gates.test.tsx",
      "семь экранов",
    ]) {
      expect(AGENTS, marker).toContain(marker);
    }
  });

  it("в документации нет обещаний обработки голосовых ботом и автозаписи голоса", () => {
    for (const doc of [README, AGENTS, ADR_029, ADR_057]) {
      const prose = withoutCheckboxItems(doc);
      expect(prose).not.toMatch(/резервн\p{L}*\s+голосов/iu);
      expect(prose).not.toMatch(/голосов\p{L}*\s+в\s+чат\s+бота/iu);
      expect(prose).not.toMatch(/скачива\p{L}*\s+голосов\p{L}*\s+бот/iu);
      expect(prose).not.toMatch(/автоматическ\p{L}*\s+запис\p{L}*\s+голос/iu);
    }
    for (const doc of [README, AGENTS, ADR_029, ADR_057]) {
      expect(doc).toMatch(
        /игнорир\p{L}* голосов|голосов\p{L}* игнорир/iu,
      );
    }
  });
});

describe("ADR-029, ADR-057 и индекс памяти (007/T-009)", () => {
  it("ADR-029 обновлён: бот игнорирует голосовые, резервной диктовки нет", () => {
    expect(ADR_029).toContain("ADR-055");
    expect(ADR_029).toContain("ADR-057");
    expect(ADR_029).toMatch(/игнорир\p{L}+ голосов/iu);
    expect(ADR_029).toContain("dictation_texts");
    expect(ADR_029).toContain("pending_dictations");
    expect(ADR_029).toContain("callback-data.ts");
    expect(ADR_029).toContain("keyboards.ts");
    expect(ADR_029).not.toMatch(/резервн\p{L}*\s+голосов\p{L}*\s+диктов/iu);
  });

  it("ADR-057 описывает хранение, очередь, подтверждение и удалённую главу", () => {
    for (const marker of [
      "dictation_texts",
      "бессрочн",
      "FormattingQueue",
      "raw",
      "formatted",
      "draft_saved",
      "on delete set null",
      "pending_dictations",
      "retention",
      "chapter_busy",
      "appendToChapter",
      "ADR-052",
      "ADR-055",
      "24 ч",
    ]) {
      expect(ADR_057, marker).toContain(marker);
    }
  });

  it("индекс MEMORY.md ссылается на обновлённый ADR-029 и новый ADR-057", () => {
    expect(MEMORY).toContain("decisions/029-bot-entry-only-and-safe-legacy.md");
    expect(MEMORY).toContain(
      "decisions/057-dictation-confirmation-drafts-and-queue.md",
    );
    expect(MEMORY).toContain("ADR-057");
  });
});

describe("спека 008: удаление, план правки и визуальный слой (T-012)", () => {
  it("README и AGENTS описывают DELETE-маршруты, удаление в TMA и активную сущность", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "DELETE /api/books/:bookId",
        "DELETE /api/chapters/:chapterId",
        "204",
        "Idempotency-Key",
        "404 not_found",
        "503 tma_unavailable",
        "dictation_texts",
        "0…N-1",
        "Удалить?",
        "Да",
        "Отмена",
        "BooksScreen.tsx",
        "ChaptersScreen.tsx",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/каскад/iu);
      expect(doc).toMatch(/активн\p{L}*/iu);
    }
    expect(README).toContain("BooksApi.remove");
    expect(README).toContain("ChaptersApi.remove");
    expect(AGENTS).toContain("deleteBook");
    expect(AGENTS).toContain("deleteChapter");
  });

  it("документирует обязательный type и правило разбора обёртки плана", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "PLAN_EDIT_SYSTEM_PROMPT",
        "parseModelEditPlan",
        "modelEditPlanSchema",
        "adapters/llm-prompts.ts",
        "type",
        "shorten_paragraph",
        "move_block",
        "delete_last",
        "replace_text",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/обёртк/iu);
      expect(doc).toMatch(/строг\p{L}+ схем/iu);
    }
    expect(AGENTS).toContain("domain/edit-plan.ts");
    expect(README).toContain("invalid-schema");
  });

  it("документирует визуальный стиль, темы и prefers-reduced-motion", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "prefers-reduced-motion",
        "tokens.css",
        "global.css",
        "components.css",
        "light/dark",
        "--focus-ring",
        "--transition-base",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/контраст/iu);
      expect(doc).toMatch(/тем(?:а|ы|у)/iu);
    }
    expect(README).toContain("tokens.test.ts");
    expect(AGENTS).toContain("web/src/styles/tokens.test.ts");
  });

  it("ADR-067 фиксирует решения спеки 008, индекс MEMORY.md ссылается на него", () => {
    for (const marker of [
      "PLAN_EDIT_SYSTEM_PROMPT",
      "parseModelEditPlan",
      "modelEditPlanSchema",
      "type",
      "DELETE /api/books/:bookId",
      "DELETE /api/chapters/:chapterId",
      "Idempotency-Key",
      "204",
      "404 not_found",
      "503 tma_unavailable",
      "dictation_texts",
      "Удалить?",
      "Да",
      "Отмена",
      "prefers-reduced-motion",
      "light/dark",
      "ADR-059",
      "ADR-060",
      "ADR-061",
      "ADR-066",
    ]) {
      expect(ADR_067, marker).toContain(marker);
    }
    expect(MEMORY).toContain(
      "decisions/067-edit-plan-wrapper-delete-and-visual-direction.md",
    );
    expect(MEMORY).toContain("ADR-067");
  });
});

describe("спека 009: TMA-прототип, лампа, поиск/название и область правки (T-018)", () => {
  it("README и AGENTS описывают новую структуру TMA, маршруты, шторки и редиректы", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "/toc",
        "/dictation",
        "/drafts",
        "/export",
        "/chapters/:chapterId",
        "/chapters/:chapterId/edit",
        "/edits/:editId",
        "/chapters/:chapterId/dictate",
        "/books/:bookId/chapters",
        "TocScreen",
        "EditSheet",
        "DraftSheet",
        "BottomSheet",
        "TmaHeader",
        "BindingDrawer",
        "AppLayout",
        "TmaLayoutContext",
        "меню-переплёт",
        "кореш",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/`\/`|маршрут `\/`|экран «Глава» `\/`/u);
      expect(doc).toMatch(/редирект/iu);
    }
    expect(README).toContain("/chapters/:id");
  });

  it("описывает шапку, ручной режим лампы, компоненты и CSS-контракты", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "TmaHeader",
        "LampToggle",
        "BindingDrawer",
        "LampProvider",
        "useLampMode",
        "theme/lamp.ts",
        "Daylight",
        "Evening Lamp",
        "evening",
        "data-lamp",
        "sessionStorage",
        "sofia.lamp.mode",
        "colorScheme",
        "theme-color",
        "prefers-reduced-motion",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/в памяти/u);
      expect(doc).toMatch(/по умолчанию/u);
    }
    for (const marker of [
      "BottomSheet",
      "SegmentedTabs",
      "Badge",
      "StatusBadge",
      "SearchField",
      "Waveform",
      "InlineConfirm",
      "Icon",
      "AppLayout",
      "tokens.css",
      "global.css",
      "components.css",
      "--motion-state",
      "--motion-surface",
      "--motion-book-rise",
      "--motion-wave",
      ".sheet",
      ".binding-drawer",
      ".app-layout__spine",
      ".lamp-toggle",
      ".chapter-view__text",
      ".edit-preview__fragment-text",
      ".drafts__full-text",
      "sheet-in",
      "drawer-in",
      "wavePulse",
      "bookRise",
      "pageTurnOut",
      "hidden",
    ]) {
      expect(README, marker).toContain(marker);
    }
    expect(AGENTS).toContain("web/src/theme/lamp.ts");
    expect(AGENTS).toContain("BottomSheet.tsx");
    expect(AGENTS).toContain("BindingDrawer.tsx");
    expect(AGENTS).toContain("TmaHeader.tsx");
    expect(AGENTS).toContain("EditSheet.tsx");
  });

  it("описывает название и серверный поиск черновиков и переименование книги", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "PATCH /api/dictation/texts/:textId",
        "GET /api/dictation/texts?q=",
        "title",
        "006_dictation_texts_title.sql",
        "title_too_long",
        "400 validation_error",
        "404 not_found",
        "503 tma_unavailable",
        "Без названия",
        "PATCH /api/books/:bookId",
        "renameBook",
        "IDEMPOTENT_ROUTES",
        "domain/dictation-texts.ts",
        "service",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/200/u);
      expect(doc).toMatch(/название/iu);
      expect(doc).toMatch(/поиск/iu);
      expect(doc).toMatch(/русск/iu);
    }
    expect(README).toContain("Строка поиска не длиннее 200 символов.");
    expect(AGENTS).toContain("normalizeDictationTitle");
    expect(AGENTS).toContain("updateTitle");
  });

  it("описывает область правки абзаца и сохранение CAS/идемпотентности", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "paragraphIndex",
        "X-Edit-Paragraph-Index",
        "400 invalid_paragraph",
        "422 scope_violation",
        "validateEditParagraphScope",
        "shorten_paragraph",
        "replace_text",
        "move_block",
        "delete_last",
        "?paragraph=N",
        "edit_stale",
        "Idempotency-Key",
        "Правка абзаца",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/глава не изменена|главу не меняет|не меняет/u);
      expect(doc).toMatch(/409/u);
    }
    expect(README).toContain("EDIT_PARAGRAPH_INDEX_MESSAGE");
    expect(AGENTS).toContain("api/edits.ts");
    expect(AGENTS).toContain("api/upload.ts");
  });

  it("описывает поток «Диктовка → Черновики», гарантии 007 и troubleshooting", () => {
    for (const doc of [README, AGENTS]) {
      for (const marker of [
        "POST /api/dictation/audio",
        "/draft",
        "/format",
        "/drafts",
        "Остановить и сохранить",
        "промежуточной расшифровки",
        "бессрочн",
        "FormattingQueue",
        "draft_saved",
        "format_not_ready",
        "chapter_busy",
        "Idempotency-Key",
        "pending_dictations",
      ]) {
        expect(doc, marker).toContain(marker);
      }
      expect(doc).toMatch(/стоп записи|остановк/iu);
    }
    for (const marker of [
      "Troubleshooting",
      "invalid_paragraph",
      "scope_violation",
      "title_too_long",
      "data-lamp",
      "sessionStorage",
      "sofia.lamp.mode",
      "PATCH /api/books/:bookId",
    ]) {
      expect(README, marker).toContain(marker);
    }
  });

  it("новые ADR-082…084 фиксируют решения, индекс MEMORY.md ссылается на них", () => {
    for (const marker of [
      "dictation_texts.title",
      "006_dictation_texts_title.sql",
      "PATCH /api/dictation/texts/:textId",
      "GET /api/dictation/texts?q=",
      "title_too_long",
      "404 not_found",
      "PATCH /api/books/:bookId",
      "renameBook",
      "Без названия",
      "бессрочн",
    ]) {
      expect(ADR_009.titleSearch.text, marker).toContain(marker);
    }
    for (const marker of [
      "paragraphIndex",
      "X-Edit-Paragraph-Index",
      "400 invalid_paragraph",
      "422 scope_violation",
      "validateEditParagraphScope",
      "shorten_paragraph",
      "replace_text",
      "move_block",
      "delete_last",
      "edit_stale",
      "Idempotency-Key",
      "PlanningError",
    ]) {
      expect(ADR_009.paragraphScope.text, marker).toContain(marker);
    }
    for (const marker of [
      "data-lamp",
      "Evening Lamp",
      "Daylight",
      "sessionStorage",
      "sofia.lamp.mode",
      "LampProvider",
      "useLampMode",
      "prefers-reduced-motion",
      "/toc",
      "/dictation",
      "/drafts",
      "/export",
      "TocScreen",
      "EditSheet",
      "DraftSheet",
      "BindingDrawer",
      "TmaHeader",
      "LampToggle",
      "POST /api/dictation/audio",
      "ADR-070",
      "ADR-081",
    ]) {
      expect(ADR_009.visualSystem.text, marker).toContain(marker);
    }
    for (const adr of Object.values(ADR_009)) {
      expect(MEMORY).toContain(adr.name.replace("memory/", ""));
      for (const secret of ["МАРКЕР-РУКОПИСИ", "TELEGRAM_BOT_TOKEN="]) {
        expect(adr.text).not.toContain(secret);
      }
    }
    for (const marker of ["ADR-082", "ADR-083", "ADR-084", "Состояние спеки 009"]) {
      expect(MEMORY, marker).toContain(marker);
    }
    expect(MEMORY).toMatch(/T-001…T-018/u);
    expect(MEMORY).not.toContain("T-001…T-018 закрыты");
  });

  it("документация не отрицает запрос сессии на «Диктовке» и помечает старые описания историческими", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).not.toMatch(/без\s+запроса\s+`GET \/api\/session`/u);
      expect(doc).toMatch(/запрашивает\s+`GET \/api\/session`/u);
    }
    expect(README).not.toMatch(/этот\s+запрос\s+не\s+делает/u);
    expect(AGENTS).toContain("Исторические описания экранов (спеки 003/007/008)");
    expect(AGENTS).toMatch(/не\s+описывают\s+текущее поведение/u);
  });
});

describe("ручной чек-лист владельца с чекбоксами", () => {
  it("сохранён без изменений (US-1…US-7 и откат)", () => {
    expect(README).toContain("## Пилотный чек-лист US-1…US-7");
    expect(README).toMatch(/^## .*Откат/mu);
    expect(sha256(checkboxBlock(README))).toBe(OWNER_CHECKLIST_SHA256);
    expect((README.match(/^- \[ \]/gmu) ?? []).length).toBeGreaterThanOrEqual(40);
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
