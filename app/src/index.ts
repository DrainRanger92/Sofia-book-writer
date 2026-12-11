import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { createTelegramBot, type TelegramBotHandle } from "./adapters/telegram/bot.js";
import { ConfigError, describeConfig, loadConfig, type Config } from "./config.js";
import { closePool, createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrator.js";
import { createRepositories } from "./db/repositories/index.js";
import { loadDotEnvFile } from "./env-file.js";
import { startHealthServer } from "./http/health.js";
import { createLogger, describeError, type Logger } from "./logging.js";
import { createAuthorService } from "./services/authors.js";
import { createBookService } from "./services/books.js";
import { createChapterService } from "./services/chapters.js";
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

  // Long polling запускается только когда есть и токен, и база с применёнными
  // миграциями. Иначе приложение остаётся health-only и smoke-гейт проходит без
  // секретов.
  const plan = planStartup(config);
  let bot: TelegramBotHandle | undefined;
  if (plan.mode === "bot" && pool !== undefined) {
    const repositories = createRepositories(pool);
    bot = createTelegramBot({
      token: plan.token,
      logger,
      routerFactory: (messaging) =>
        createRouter({
          authors: createAuthorService(repositories.authors),
          books: createBookService(repositories.books),
          chapters: createChapterService({
            books: repositories.books,
            chapters: repositories.chapters,
          }),
          messaging,
          logger,
        }),
    });
    bot.start();
    logger.info("режим запуска: long polling", { mode: "bot" });
  } else {
    logger.warn("режим health-only: не заданы TELEGRAM_BOT_TOKEN и/или DATABASE_URL", {
      reason: plan.mode === "health-only" ? plan.reason : "no-database-pool",
    });
  }

  const target: ShutdownTarget =
    bot === undefined
      ? { server: handle.server, pool }
      : { server: handle.server, pool, bot };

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
