import { ConfigError, loadConfig, type Config } from "../src/config.js";
import { closePool, createPool } from "../src/db/pool.js";
import { runMigrations } from "../src/db/migrator.js";
import { loadDotEnvFile } from "../src/env-file.js";
import { createLogger, describeError } from "../src/logging.js";

const EXIT_OK = 0;
const EXIT_ERROR = 1;

/**
 * `npm run migrate` — ручное применение миграций.
 *
 * - Без `DATABASE_URL` завершается кодом 1 и подсказывает переменную.
 * - При заданном URL применяет недостающие файлы из `src/db/migrations`.
 * - Идемпотентен: повторный запуск ничего не делает и завершается кодом 0.
 * - Ошибки логируются без значения `DATABASE_URL`.
 */
async function main(): Promise<number> {
  loadDotEnvFile();

  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`ошибка конфигурации: ${error.message}\n`);
      return EXIT_ERROR;
    }
    throw error;
  }

  if (config.databaseUrl === undefined) {
    process.stderr.write(
      "DATABASE_URL не задан: миграции не применены. " +
        "Укажите строку подключения Postgres в DATABASE_URL (см. .env.example).\n",
    );
    return EXIT_ERROR;
  }

  const logger = createLogger(config.logLevel);
  const databaseUrl = config.databaseUrl;
  const pool = createPool({ url: databaseUrl, ssl: config.databaseSsl });

  const onSignal = (signal: string): void => {
    void closePool(pool)
      .catch(() => undefined)
      .finally(() => {
        logger.warn("применение миграций прервано сигналом", { signal });
        process.exit(EXIT_ERROR);
      });
  };
  const onSigint = (): void => onSignal("SIGINT");
  const onSigterm = (): void => onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  let exitCode = EXIT_OK;
  try {
    const result = await runMigrations(pool, { logger });
    logger.info("миграции применены", {
      applied: result.applied,
      skipped: result.skipped,
      ssl: config.databaseSsl,
    });
  } catch (error) {
    logger.error("не удалось применить миграции", {
      reason: describeError(error, [databaseUrl]),
    });
    exitCode = EXIT_ERROR;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    await closePool(pool).catch((error: unknown) => {
      logger.error("не удалось закрыть пул подключений", {
        reason: describeError(error, [databaseUrl]),
      });
      exitCode = EXIT_ERROR;
    });
  }
  return exitCode;
}

process.exitCode = await main();
