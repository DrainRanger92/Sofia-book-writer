import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { createTelegramBot, type TelegramBotHandle } from "./adapters/telegram/bot.js";
import { createAsrAdapter } from "./adapters/asr.js";
import { createFileAudioStorage } from "./adapters/audio/store.js";
import { createFileExportStorage } from "./adapters/export/store.js";
import { createLlmAdapter } from "./adapters/llm.js";
import { ConfigError, describeConfig, loadConfig, type Config } from "./config.js";
import { closePool, createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrator.js";
import { createRepositories } from "./db/repositories/index.js";
import { createTransactionRunner } from "./db/transaction.js";
import { loadDotEnvFile } from "./env-file.js";
import { startHealthServer } from "./http/health.js";
import { createLogger, describeError, type Logger } from "./logging.js";
import { createAuthorService } from "./services/authors.js";
import { createAudioService } from "./services/audio.js";
import { createBookService } from "./services/books.js";
import { createChapterService } from "./services/chapters.js";
import { createDictationService } from "./services/dictation.js";
import { createEditService } from "./services/edits.js";
import { createExportService } from "./services/export.js";
import { createIntakeService } from "./services/intake.js";
import {
  createRetentionService,
  startRetentionScheduler,
  type RetentionScheduler,
} from "./services/retention.js";
import { createRouter } from "./services/router.js";
import { shutdown, type ShutdownTarget } from "./shutdown.js";
import { planStartup } from "./startup.js";

/**
 * Подключает базу и применяет миграции при старте, если задан `DATABASE_URL`.
 * Без переменной приложение работает в режиме health-only. Ошибка подключения
 * или миграций не печатает строку подключения и завершает запуск.
 */
async function initializeDatabase(config: Config, logger: Logger): Promise<Pool | undefined> {
  if (config.databaseUrl === undefined) {
    return undefined;
  }

  const pool = createPool({ url: config.databaseUrl, ssl: config.databaseSsl });
  try {
    const result = await runMigrations(pool, { logger });
    logger.info("миграции применены", {
      applied: result.applied,
      skipped: result.skipped,
    });
    return pool;
  } catch (error) {
    await closePool(pool).catch(() => undefined);
    logger.error("не удалось применить миграции", {
      reason: describeError(error, [config.databaseUrl]),
    });
    throw new Error("база данных недоступна: миграции не применены");
  }
}

export async function main(): Promise<void> {
  loadDotEnvFile();

  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Сообщение ConfigError содержит имена переменных, но не значения.
      process.stderr.write(`ошибка конфигурации: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const logger = createLogger(config.logLevel);
  logger.info("конфигурация загружена", describeConfig(config));

  // Пулы и миграции — до health-сервера: `db: ok` в /health не должен
  // появляться раньше, чем схема готова.
  let pool: Pool | undefined;
  try {
    pool = await initializeDatabase(config, logger);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "ошибка базы данных"}\n`);
    process.exitCode = 1;
    return;
  }

  let handle: Awaited<ReturnType<typeof startHealthServer>>;
  try {
    handle = await startHealthServer(config);
  } catch (error) {
    if (pool !== undefined) {
      await closePool(pool).catch(() => undefined);
    }
    throw error;
  }

  logger.info("health-сервер слушает", {
    url: handle.url,
    port: handle.port,
  });

  // Репозитории и хранилище аудио нужны и боту, и часовой очистке по TTL:
  // создаём их один раз, если база с применёнными миграциями есть. Очистка
  // стартует сразу и работает раз в час даже в health-only-режиме с базой.
  const repositories = pool === undefined ? undefined : createRepositories(pool);
  // Транзакции нужны правкам: подтверждение и отмена меняют статус и текст
  // главы одной операцией с блокировкой строки.
  const transactions = pool === undefined ? undefined : createTransactionRunner(pool);
  const audioStorage =
    repositories === undefined ? undefined : createFileAudioStorage(config.audioDir);
  let retention: RetentionScheduler | undefined;
  if (repositories !== undefined && audioStorage !== undefined) {
    retention = startRetentionScheduler({
      retention: createRetentionService({
        retention: repositories.retention,
        storage: audioStorage,
        logger,
      }),
      logger,
    });
  }

  // Long polling запускается только когда есть и токен, и база с применёнными
  // миграциями. Иначе приложение остаётся health-only и smoke-гейт проходит без
  // секретов.
  const plan = planStartup(config);
  let bot: TelegramBotHandle | undefined;
  if (
    plan.mode === "bot" &&
    repositories !== undefined &&
    transactions !== undefined &&
    audioStorage !== undefined
  ) {
    // ASR и LLM — адаптеры с инъекцией fetch: в приложении сеть, в тестах фейк.
    const asr = createAsrAdapter({ config, fetch: globalThis.fetch, logger });
    const llm = createLlmAdapter({ config, fetch: globalThis.fetch, logger });
    bot = createTelegramBot({
      token: plan.token,
      logger,
      routerFactory: (messaging) => {
        const chapters = createChapterService({
          books: repositories.books,
          chapters: repositories.chapters,
        });
        const intake = createIntakeService({
          audioFiles: repositories.audioFiles,
          storage: audioStorage,
          messaging,
          logger,
          audioTtlHours: config.audioTtlHours,
        });
        // Один слой доступности аудио для диктовки и правок: TTL проверяется
        // до ASR в обоих сценариях.
        const audio = createAudioService({ audioFiles: repositories.audioFiles });
        return createRouter({
          authors: createAuthorService(repositories.authors),
          books: createBookService(repositories.books),
          chapters,
          dictation: createDictationService({
            intake,
            audio,
            asr,
            llm,
            chapters,
            fragments: repositories.fragments,
            runs: repositories.dictationRuns,
            pending: repositories.pendingDictations,
            pendingTtlMinutes: config.pendingTtlMinutes,
            logger,
          }),
          edits: createEditService({
            intake,
            audio,
            asr,
            llm,
            chapters,
            edits: repositories.edits,
            transactions,
            logger,
          }),
          // Экспорт (T-014): временный файл в EXPORT_DIR удаляется после отправки.
          exporter: createExportService({
            books: repositories.books,
            chapters: repositories.chapters,
            storage: createFileExportStorage(config.exportDir),
            messaging,
            logger,
          }),
          messaging,
          logger,
        });
      },
    });
    bot.start();
    logger.info("режим запуска: long polling", { mode: "bot" });
  } else {
    logger.warn("режим health-only: не заданы TELEGRAM_BOT_TOKEN и/или DATABASE_URL", {
      reason: plan.mode === "health-only" ? plan.reason : "no-database-pool",
    });
  }

  const target: ShutdownTarget = {
    server: handle.server,
    pool,
    ...(bot === undefined ? {} : { bot }),
    ...(retention === undefined ? {} : { retention }),
  };

  process.once("SIGTERM", () => shutdown(target, logger, "SIGTERM"));
  process.once("SIGINT", () => shutdown(target, logger, "SIGINT"));
}

const entryPoint = process.argv[1];
const invokedDirectly =
  entryPoint !== undefined && pathToFileURL(entryPoint).href === import.meta.url;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `не удалось запустить приложение: ${describeError(error)}\n`,
    );
    process.exit(1);
  });
}
