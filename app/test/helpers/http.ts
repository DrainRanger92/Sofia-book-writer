/**
 * HTTP-обвязка тестов TMA: приложение на `pg-mem`, фейковый логгер и сервер на
 * loopback. Сеть наружу не нужна, порт выбирает ОС, сервер закрывается после
 * проверки.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, type Config } from "../../src/config.js";
import type { ReadinessProbe, ReadinessState } from "../../src/db/readiness.js";
import {
  startAppServer,
  closeServer,
  type AppServerHandle,
} from "../../src/http/server.js";
import type { ApiRoute } from "../../src/http/api/router.js";
import type { Logger } from "../../src/logging.js";
import type { BookService } from "../../src/services/books.js";
import type { ChapterService } from "../../src/services/chapters.js";
import type { DictationService } from "../../src/services/dictation.js";
import type { DictationTextService } from "../../src/services/dictation-texts.js";
import type { EditService } from "../../src/services/edits.js";
import type { ExportService } from "../../src/services/export.js";
import type { FormattingQueue } from "../../src/services/formatting-queue.js";
import { createSessionService, type SessionService } from "../../src/services/session.js";
import { TEST_BOT_TOKEN, TEST_PUBLIC_URL } from "./init-data.js";
import type { TestApp } from "./services.js";

export interface LogEntry {
  level: "error" | "warn" | "info" | "debug";
  message: string;
  fields: Record<string, unknown>;
}

/** Логгер, складывающий записи в массив: тест проверяет, чего в логах нет. */
export function createRecordingLogger(entries: LogEntry[] = []): Logger {
  const add =
    (level: LogEntry["level"]) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      entries.push({ level, message, fields });
    };
  return {
    error: add("error"),
    warn: add("warn"),
    info: add("info"),
    debug: add("debug"),
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    TMA_PUBLIC_URL: TEST_PUBLIC_URL,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    LOG_LEVEL: "error",
    ...overrides,
  });
}

export function fixedReadiness(
  state: ReadinessState | (() => Promise<ReadinessState>),
): ReadinessProbe {
  return {
    async check() {
      return typeof state === "function" ? state() : state;
    },
  };
}

export const READY_STATE: ReadinessState = {
  ready: true,
  db: "ok",
  migrations: "ok",
};

export const NOT_READY_STATE: ReadinessState = {
  ready: false,
  db: "unavailable",
  migrations: "unknown",
};

export interface TestServerOptions {
  app?: TestApp;
  config?: Config;
  readiness?: ReadinessProbe;
  staticDir?: string;
  now?: () => number;
  startedAt?: number;
  /** Полная подмена таблицы маршрутов: проверка механизма роутера. */
  routes?: readonly ApiRoute[];
  /** Подмена сервиса книг: детерминированная проверка `409 busy`. */
  books?: BookService;
  /** Подмена сервиса глав: структура и операции с главами в тестах. */
  chapters?: ChapterService;
  /** Диктовка TMA: тот же сервис, что у бота, с фейковыми ASR/LLM. */
  dictation?: DictationService;
  /** Не подтверждённые тексты и черновики (007/T-004). */
  dictationTexts?: DictationTextService;
  /** Фоновая очередь форматирования (007/T-003). */
  formattingQueue?: FormattingQueue;
  /** Предпросмотр правки TMA (T-011): тот же сервис, что у бота. */
  edits?: EditService;
  /** Экспорт TMA (T-013): настоящий сервис с фейковым `MessagingPort`. */
  exporter?: ExportService;
  /** Каталог временных загрузок аудио: тест проверяет его пустоту. */
  uploadTmpDir?: string;
  /** Короткий таймаут загрузки для проверки `408` без ожидания 180 с. */
  audioBodyTimeoutMs?: number;
}

export interface TestServer {
  handle: AppServerHandle;
  baseUrl: string;
  config: Config;
  logs: LogEntry[];
  close(): Promise<void>;
}

/** Поднимает общий HTTP-сервер на loopback с фейковым логгером. */
export async function startTestServer(
  options: TestServerOptions = {},
): Promise<TestServer> {
  const baseConfig = options.config ?? testConfig();
  const config =
    options.staticDir === undefined
      ? baseConfig
      : { ...baseConfig, tmaStaticDir: options.staticDir };
  const logs: LogEntry[] = [];
  const logger = createRecordingLogger(logs);
  const session = options.app === undefined ? undefined : createSession(options.app);
  const now = options.now;
  const books = options.books ?? options.app?.books;
  const chapters = options.chapters ?? options.app?.chapters;

  const handle = await startAppServer(
    {
      config,
      readiness: options.readiness ?? fixedReadiness(READY_STATE),
      session,
      logger,
      ...(now === undefined ? {} : { now }),
      ...(options.app === undefined
        ? {}
        : {
            authors: options.app.authors,
            apiRequests: options.app.repositories.apiRequests,
          }),
      ...(books === undefined ? {} : { books }),
      ...(chapters === undefined ? {} : { chapters }),
      ...(options.dictation === undefined ? {} : { dictation: options.dictation }),
      ...(options.dictationTexts === undefined
        ? {}
        : { dictationTexts: options.dictationTexts }),
      ...(options.formattingQueue === undefined
        ? {}
        : { formattingQueue: options.formattingQueue }),
      ...(options.edits === undefined ? {} : { edits: options.edits }),
      ...(options.exporter === undefined ? {} : { exporter: options.exporter }),
      ...(options.uploadTmpDir === undefined ? {} : { uploadTmpDir: options.uploadTmpDir }),
      ...(options.audioBodyTimeoutMs === undefined
        ? {}
        : { audioBodyTimeoutMs: options.audioBodyTimeoutMs }),
      ...(options.routes === undefined ? {} : { routes: options.routes }),
    },
    {
      host: "127.0.0.1",
      port: 0,
      ...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
    },
  );

  return {
    handle,
    baseUrl: handle.url,
    config,
    logs,
    close: async () => {
      if (handle.server.listening) {
        // Тесты не должны ждать keep-alive: соединения клиента закрываем сразу.
        handle.server.closeAllConnections();
        await closeServer(handle.server);
      }
    },
  };
}

function createSession(app: TestApp): SessionService {
  return createSessionService({
    authors: app.authors,
    books: app.books,
    chapters: app.chapters,
  });
}

/** Временный каталог собранного UI: `files` — путь внутри каталога → содержимое. */
export async function createStaticBuild(
  files: Record<string, string>,
): Promise<{ dir: string; cleanup(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "sofia-tma-"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
