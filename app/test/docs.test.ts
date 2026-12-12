/**
 * Документация запуска (T-017): README, `.env.example` и `AGENTS.md` — часть
 * критериев приёмки, поэтому проверяются тестом без сети и без запуска бота.
 *
 * Тест ловит два класса регрессий:
 * - документация перестала описывать обязательные шаги запуска, лимиты и
 *   сценарии US-1…US-6;
 * - в документацию попали значения секретов или строка подключения.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONFIG_ENV_KEYS } from "../src/config.js";

const readText = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const README = readText("../README.md");
const AGENTS = readText("../AGENTS.md");
const ENV_EXAMPLE = readText("../.env.example");
const DOCS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "README.md", text: README },
  { name: "AGENTS.md", text: AGENTS },
  { name: ".env.example", text: ENV_EXAMPLE },
];

/** Признаки настоящих секретов и строк подключения, которым не место в docs. */
const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "токен Telegram Bot API", pattern: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/ },
  { name: "ключ Google/Gemini", pattern: /AIza[0-9A-Za-z_-]{30,}/ },
  { name: "ключ Groq", pattern: /gsk_[A-Za-z0-9]{20,}/ },
  {
    name: "строка подключения Postgres с учётными данными",
    pattern: /postgres(?:ql)?:\/\/[^\s<>:]+:[^\s<>@]+@/,
  },
  {
    name: "непустое значение секретной переменной",
    pattern:
      /^[ \t]*(?:TELEGRAM_BOT_TOKEN|GEMINI_API_KEY|GROQ_API_KEY|DATABASE_URL|TEST_DATABASE_URL)=.+$/m,
  },
  { name: "маркер рукописи из e2e", pattern: /МАРКЕР-РУКОПИСИ|ОТМЕНЁННЫЙ-ФРАГМЕНТ/ },
];

describe("app/README.md: запуск MVP", () => {
  it("фиксирует требования Node.js 22 и Postgres 16", () => {
    expect(README).toMatch(/Node\.js 22/);
    expect(README).toMatch(/Postgres 16/);
  });

  it("содержит обязательные команды запуска и гейтов", () => {
    for (const command of [
      "npm ci",
      "cp .env.example .env",
      "npm run migrate",
      "npm run dev",
      "npm test",
      "npm run lint",
    ]) {
      expect(README).toContain(command);
    }
  });

  it("объясняет long polling и условие его запуска", () => {
    expect(README).toMatch(/long polling/);
    expect(README).toMatch(/webhook/);
    expect(README).toMatch(/TELEGRAM_BOT_TOKEN/);
    expect(README).toMatch(/DATABASE_URL/);
    expect(README).toMatch(/health-only/);
  });

  it("описывает TTL аудио 24 часа и лимит 10 минут", () => {
    expect(README).toMatch(/AUDIO_TTL_HOURS/);
    expect(README).toMatch(/24 часа|24 часа по умолчанию/);
    expect(README).toMatch(/10 минут|600 секунд/);
    expect(README).toMatch(/AUDIO_DIR/);
    expect(README).toMatch(/очистк/);
  });

  it("описывает форматы экспорта и очистку временных файлов", () => {
    expect(README).toMatch(/Markdown/);
    expect(README).toMatch(/DOCX/);
    expect(README).toMatch(/text\/markdown/);
    expect(README).toMatch(/application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/);
    expect(README).toMatch(/EXPORT_DIR/);
    expect(README).toMatch(/временн[а-яё]+ файл/);
    expect(README).toMatch(/удаля[а-яё]+ в `finally`/);
  });

  it("покрывает US-1…US-6 в пилотном чек-листе", () => {
    for (const story of ["US-1", "US-2", "US-3", "US-4", "US-5", "US-6"]) {
      expect(README).toContain(story);
    }
    expect(README).toMatch(/Пилотный чек-лист US-1…US-6/);
    // Чекбоксы чек-листа, а не только перечисление сценариев.
    expect(README.match(/- \[ \]/g)?.length ?? 0).toBeGreaterThanOrEqual(20);
  });

  it("включает ручную проверку DOCX, изоляцию двух авторов и замер p95", () => {
    expect(README).toMatch(/LibreOffice Writer/);
    expect(README).toMatch(/Heading 1/);
    expect(README).toMatch(/двух авторов|Второй Telegram-аккаунт/);
    expect(README).toMatch(/изоляц/);
    expect(README).toMatch(/npm run latency/);
    expect(README).toMatch(/p95/);
    expect(README).toMatch(/60 с/);
  });

  it("содержит troubleshooting без секретов", () => {
    expect(README).toMatch(/Troubleshooting/);
    for (const topic of ["DATABASE_URL", "GEMINI_API_KEY", "409 Conflict", "npm ci"]) {
      expect(README).toContain(topic);
    }
  });
});

describe("app/.env.example: полнота и пустые значения", () => {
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

describe("app/README.md: TMA, initData и /ready", () => {
  it("объясняет /ready и его отличие от /health", () => {
    expect(README).toContain("/ready");
    expect(README).toMatch(/readiness/);
    expect(README).toMatch(/пул подключений/);
    expect(README).toMatch(/миграци/);
    expect(README).toMatch(/503/);
  });

  it("документирует проверку initData и Origin", () => {
    expect(README).toContain("X-Telegram-Init-Data");
    expect(README).toMatch(/initData/);
    expect(README).toMatch(/HMAC-SHA256/);
    expect(README).toMatch(/timingSafeEqual/);
    expect(README).toMatch(/auth_date/);
    expect(README).toMatch(/Origin/);
    expect(README).toMatch(/tma_unavailable/);
    expect(README).toMatch(/401/);
    expect(README).toMatch(/403/);
  });

  it("документирует статику, SPA-fallback, кэш и заголовки безопасности", () => {
    expect(README).toMatch(/SPA-fallback/);
    expect(README).toMatch(/immutable/);
    expect(README).toMatch(/no-store/);
    expect(README).toContain("Content-Security-Policy");
    expect(README).toContain("X-Content-Type-Options");
    expect(README).toContain("Referrer-Policy");
    expect(README).toContain("Permissions-Policy");
    expect(README).toMatch(/TMA_STATIC_DIR/);
  });

  it("документирует лимиты JSON и аудио", () => {
    expect(README).toContain("TMA_JSON_MAX_BYTES");
    expect(README).toContain("TMA_AUDIO_MAX_BYTES");
    expect(README).toMatch(/64 КиБ/);
    expect(README).toMatch(/20 МБ/);
    expect(README).toMatch(/90 с/);
    expect(README).toMatch(/180 с/);
  });

  it("документирует идемпотентность создающих запросов", () => {
    expect(README).toContain("Idempotency-Key");
    expect(README).toMatch(/400 validation_error/);
    expect(README).toMatch(/409 busy/);
    expect(README).toMatch(/24 ч/);
    expect(README).toMatch(/120 с/);
    expect(README).toMatch(/api_requests/);
    expect(AGENTS).toContain("IDEMPOTENT_ROUTES");
    expect(AGENTS).toContain("api_requests");
  });

  it("документирует API книг, активную книгу и контракты", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("/api/books");
      expect(doc).toContain("activeBookId");
      expect(doc).toContain("isActive");
      expect(doc).toContain("author_settings");
      expect(doc).toMatch(/400 validation_error/);
      expect(doc).toMatch(/Idempotency-Key/);
    }
    expect(README).toContain("/api/books/:bookId/activate");
    expect(README).toMatch(/1…200 символов/);
    expect(README).toMatch(/404 not_found/);
    expect(README).toContain("src/api/contracts.ts");
    expect(AGENTS).toContain("src/api/contracts.ts");
    expect(AGENTS).toContain("handlers/books.ts");
    expect(AGENTS).toContain("test/api-books.test.ts");
  });

  it("документирует API глав, порядок и активную главу", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("/api/books/:bookId/chapters");
      expect(doc).toContain("/api/chapters/:chapterId");
      expect(doc).toContain("/api/chapters/:chapterId/move");
      expect(doc).toContain("/api/chapters/:chapterId/activate");
      expect(doc).toContain("totalWords");
      expect(doc).toContain("activeChapterId");
      expect(doc).toContain("wordCount");
      expect(doc).toContain("book_settings");
      expect(doc).toMatch(/0…N-1/);
      expect(doc).toMatch(/400 validation_error/);
      expect(doc).toMatch(/404 not_found/);
    }
    expect(README).toContain("Idempotency-Key");
    expect(AGENTS).toContain("handlers/chapters.ts");
    expect(AGENTS).toContain("test/api-chapters.test.ts");
    expect(AGENTS).toContain("chapterTitleRequestSchema");
    expect(AGENTS).toContain("chapterStructureSchema");
  });

  it("документирует полный текст главы и его контракт", () => {
    // Экран «Глава» (T-005) читает текст тем же маршрутом, что и правка.
    expect(README).toContain("GET /api/chapters/:chapterId");
    expect(README).toContain("chapterTextResponseSchema");
    expect(AGENTS).toContain("GET /api/chapters/:chapterId");
    expect(AGENTS).toContain("chapterTextResponseSchema");
    expect(AGENTS).toContain("apiChapterTextSchema");
    expect(AGENTS).toContain("getChapterContext");
    expect(AGENTS).toContain("test/api-chapter-text.test.ts");
  });

  it("документирует предпросмотр правки и его контракт", () => {
    // Проверяются маршруты, имена схем и файлов, а не формулировки: текст
    // документации можно править, контракт — нет.
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("/api/edits/text");
      expect(doc).toContain("/api/edits/audio");
      expect(doc).toContain("/api/edits/:editId");
      expect(doc).toContain("editPreviewResponseSchema");
      expect(doc).toContain("no_active_chapter");
    }
    expect(AGENTS).toContain("handlers/edits.ts");
    expect(AGENTS).toContain("domain/edit-preview.ts");
    expect(AGENTS).toContain("test/api-edits.test.ts");
    expect(AGENTS).toContain("editInstructionRequestSchema");
  });

  it("документирует применение, отказ и отмену правки", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("/api/edits/:editId/apply");
      expect(doc).toContain("/api/edits/:editId/reject");
      expect(doc).toContain("/api/edits/undo");
      expect(doc).toContain("editApplyResponseSchema");
      expect(doc).toContain("editRejectResponseSchema");
      expect(doc).toContain("editUndoResponseSchema");
      expect(doc).toContain("edit_already_decided");
      expect(doc).toContain("edit_stale");
      expect(doc).toContain("chapter_changed");
      expect(doc).toContain("nothing_to_undo");
      expect(doc).toContain("restoredWords");
    }
    expect(AGENTS).toContain("test/api-edit-decisions.test.ts");
    expect(AGENTS).toContain("edit-transaction-live.test.ts");
  });

  it("документирует экспорт TMA и его контракт", () => {
    for (const doc of [README, AGENTS]) {
      expect(doc).toContain("/api/export");
      expect(doc).toContain("exportRequestSchema");
      expect(doc).toContain("exportResponseSchema");
      expect(doc).toContain("empty-book");
      expect(doc).toContain("export_failed");
      expect(doc).toContain("409 busy");
      expect(doc).toContain("404 not_found");
    }
    expect(AGENTS).toContain("handlers/export.ts");
    expect(AGENTS).toContain("test/api-export.test.ts");
    expect(AGENTS).toContain("createTelegramMessagingPort");
  });
});

describe("app/AGENTS.md: финальный стек и правила", () => {
  it("ссылается на план MVP", () => {
    expect(AGENTS).toContain("specs/002-mvp/plan.md");
    expect(AGENTS).toContain("README.md");
  });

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
    ]) {
      expect(AGENTS).toContain(marker);
    }
  });

  it("содержит правила тестирования и секретов", () => {
    expect(AGENTS).toMatch(/Тесты не ходят во внешнюю сеть/);
    expect(AGENTS).toMatch(/без сети, токенов/);
    expect(AGENTS).toMatch(/Секреты и ключи — только через env/);
    expect(AGENTS).toMatch(/не попадают/);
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

  it("не обещает команды или файлы, которых нет в проекте", () => {
    for (const command of [
      "npm ci",
      "npm run dev",
      "npm run build",
      "npm start",
      "npm test",
      "npm run lint",
      "npm run migrate",
      "npm run latency",
    ]) {
      expect(README).toContain(command);
    }
    expect(AGENTS).toContain("src/db/migrations");
    expect(AGENTS).toContain("test/");
  });
});
