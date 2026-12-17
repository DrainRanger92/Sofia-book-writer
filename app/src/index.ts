import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { createTelegramBot, type TelegramBotHandle } from "./adapters/telegram/bot.js";
import { createAsrAdapter } from "./adapters/asr.js";
import { createFileAudioStorage } from "./adapters/audio/store.js";
import { createFileExportStorage } from "./adapters/export/store.js";
import { createLlmAdapter } from "./adapters/llm.js";
import { createTelegramMessagingPort } from "./adapters/telegram/messaging.js";
import { ConfigError, describeConfig, loadConfig, type Config } from "./config.js";
import { closePool, createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrator.js";
import { createRepositories } from "./db/repositories/index.js";
import {
  createDatabaseReadiness,
  createUnavailableReadiness,
} from "./db/readiness.js";
import { createTransactionRunner } from "./db/transaction.js";
import { loadDotEnvFile } from "./env-file.js";
import { startAppServer } from "./http/server.js";
import { createLogger, describeError, type Logger } from "./logging.js";
import { createAuthorService } from "./services/authors.js";
import { createAudioService } from "./services/audio.js";
import { createBookService } from "./services/books.js";
import { createChapterService } from "./services/chapters.js";
import { createDictationService } from "./services/dictation.js";
import { createDictationTextService } from "./services/dictation-texts.js";
import { createEditService } from "./services/edits.js";
import { createExportService } from "./services/export.js";
import { createFormattingQueue } from "./services/formatting-queue.js";
import { createIntakeService } from "./services/intake.js";
import {
  createRetentionService,
  startRetentionScheduler,
  type RetentionScheduler,
} from "./services/retention.js";
import { createRouter } from "./services/router.js";
import { createSessionService } from "./services/session.js";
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

  // Пул и миграции — до HTTP-сервера: `db: ok` в /health не должен появляться
  // раньше, чем схема готова, а `/ready` проверяет именно пул и миграции.
  let pool: Pool | undefined;
  try {
    pool = await initializeDatabase(config, logger);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "ошибка базы данных"}\n`);
    process.exitCode = 1;
    return;
  }

  // Репозитории и хранилище аудио нужны боту, HTTP API и часовой очистке по
  // TTL: создаём их один раз, если база с применёнными миграциями есть.
  const repositories = pool === undefined ? undefined : createRepositories(pool);
  const transactions = pool === undefined ? undefined : createTransactionRunner(pool);
  const audioStorage =
    repositories === undefined ? undefined : createFileAudioStorage(config.audioDir);
  const authors = repositories === undefined ? undefined : createAuthorService(repositories.authors);
  // Книги и главы пишут «строку и активную строку» одной транзакцией, поэтому
  // сервисам нужен тот же `TransactionRunner`, что и правкам.
  const books =
    repositories === undefined || transactions === undefined
      ? undefined
      : createBookService({ books: repositories.books, transactions });
  const chapters =
    repositories === undefined || transactions === undefined
      ? undefined
      : createChapterService({
          books: repositories.books,
          chapters: repositories.chapters,
          transactions,
        });
  // Сессия TMA — ровно те же авторы/книги/главы, что и у бота: активные книга
  // и глава читаются из Postgres и общие для обоих каналов.
  const session =
    authors === undefined || books === undefined || chapters === undefined
      ? undefined
      : createSessionService({ authors, books, chapters });
  // ASR и LLM — адаптеры с инъекцией fetch: в приложении сеть, в тестах фейк.
  // Один экземпляр на процесс: им пользуются и бот, и HTTP API.
  const asr = createAsrAdapter({ config, fetch: globalThis.fetch, logger });
  const llm = createLlmAdapter({ config, fetch: globalThis.fetch, logger });
  // Один слой доступности аудио для диктовки и правок: TTL проверяется до ASR
  // в обоих сценариях.
  const audio =
    repositories === undefined
      ? undefined
      : createAudioService({ audioFiles: repositories.audioFiles });
  // Блокировка «одна диктовка на автора» общая для бота и TMA: каналы делят
  // её в одном процессе, поэтому два одновременных запроса не перемешают текст.
  const dictationInFlight = new Set<string>();
  // Не подтверждённые тексты и черновики (T-002…T-004 спеки 007): очередь
  // форматирования и сервис поверх тех же репозиториев и LLM. В health-only
  // репозиториев нет — ни очередь, ни сервис не создаются.
  const formattingQueue =
    repositories === undefined || chapters === undefined
      ? undefined
      : createFormattingQueue({
          texts: repositories.dictationTexts,
          queue: repositories.dictationTextQueue,
          llm,
          logger,
        });
  const apiDictationTexts =
    repositories === undefined || chapters === undefined
      ? undefined
      : createDictationTextService({
          texts: repositories.dictationTexts,
          chapters,
          logger,
          ...(formattingQueue === undefined
            ? {}
            : { onFormatRequested: () => formattingQueue.wake() }),
        });
  // Диктовка TMA (T-010, 007/T-005): то же аудиохранилище, те же ASR/LLM и
  // главы, что у бота; голос сохраняется только в `dictation_texts`, поэтому
  // сервису текстов передаётся тот же экземпляр. Вход — сырое тело запроса.
  const apiDictation =
    repositories === undefined ||
    audioStorage === undefined ||
    audio === undefined ||
    chapters === undefined ||
    apiDictationTexts === undefined
      ? undefined
      : createDictationService({
          intake: createIntakeService({
            audioFiles: repositories.audioFiles,
            storage: audioStorage,
            logger,
            audioTtlHours: config.audioTtlHours,
          }),
          audio,
          asr,
          llm,
          chapters,
          dictationTexts: apiDictationTexts,
          fragments: repositories.fragments,
          runs: repositories.dictationRuns,
          pending: repositories.pendingDictations,
          pendingTtlMinutes: config.pendingTtlMinutes,
          inFlight: dictationInFlight,
          logger,
        });
  // Правки TMA (T-011): тот же сценарий и те же порты, что у правки голосом в
  // боте; вход — текст инструкции или сырое аудио из WebView.
  const apiEdits =
    repositories === undefined ||
    audioStorage === undefined ||
    audio === undefined ||
    chapters === undefined ||
    transactions === undefined
      ? undefined
      : createEditService({
          intake: createIntakeService({
            audioFiles: repositories.audioFiles,
            storage: audioStorage,
            logger,
            audioTtlHours: config.audioTtlHours,
          }),
          audio,
          asr,
          llm,
          chapters,
          edits: repositories.edits,
          transactions,
          logger,
        });
  const readiness =
    pool === undefined ? createUnavailableReadiness() : createDatabaseReadiness(pool);
  // Экспорт TMA (T-013): отдельный `ExportService` с доставкой в личный чат
  // автора; `MessagingPort` создаётся без запуска второго long polling. Без
  // токена и базы отправлять некуда — маршрут отвечает 503.
  const apiMessaging =
    config.telegramBotToken === undefined
      ? undefined
      : createTelegramMessagingPort(config.telegramBotToken);
  const apiExporter =
    repositories === undefined || apiMessaging === undefined
      ? undefined
      : createExportService({
          books: repositories.books,
          chapters: repositories.chapters,
          storage: createFileExportStorage(config.exportDir),
          messaging: apiMessaging,
          logger,
        });
  let handle: Awaited<ReturnType<typeof startAppServer>>;
  try {
    handle = await startAppServer({
      config,
      readiness,
      session,
      logger,
      ...(authors === undefined ? {} : { authors }),
      ...(books === undefined ? {} : { books }),
      ...(chapters === undefined ? {} : { chapters }),
      ...(apiDictation === undefined ? {} : { dictation: apiDictation }),
      ...(apiDictationTexts === undefined
        ? {}
        : { dictationTexts: apiDictationTexts }),
      ...(formattingQueue === undefined ? {} : { formattingQueue }),
      ...(apiEdits === undefined ? {} : { edits: apiEdits }),
      ...(apiExporter === undefined ? {} : { exporter: apiExporter }),
      ...(repositories === undefined ? {} : { apiRequests: repositories.apiRequests }),
    });
  } catch (error) {
    if (pool !== undefined) {
      await closePool(pool).catch(() => undefined);
    }
    throw error;
  }

  logger.info("http-сервер слушает", {
    url: handle.url,
    port: handle.port,
    host: config.host,
  });

  let retention: RetentionScheduler | undefined;
  if (repositories !== undefined && audioStorage !== undefined) {
    retention = startRetentionScheduler({
      retention: createRetentionService({
        retention: repositories.retention,
        storage: audioStorage,
        apiRequests: repositories.apiRequests,
        apiRequestRetention: repositories.apiRequestRetention,
        logger,
      }),
      logger,
    });
  }

  // Очередь форматирования запускается после миграций и HTTP-сервера; её
  // `stop()` входит в `shutdown` до закрытия пула.
  if (formattingQueue !== undefined) {
    await formattingQueue.start();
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
    audioStorage !== undefined &&
    audio !== undefined &&
    authors !== undefined &&
    books !== undefined &&
    chapters !== undefined &&
    apiDictationTexts !== undefined
  ) {
    bot = createTelegramBot({
      token: plan.token,
      logger,
      // Меню-кнопка с тем же `web_app`, что и inline-кнопка `/start`.
      ...(config.tmaPublicUrl === undefined
        ? {}
        : { menuButtonUrl: config.tmaPublicUrl }),
      routerFactory: (messaging) => {
        const botIntake = createIntakeService({
          audioFiles: repositories.audioFiles,
          storage: audioStorage,
          messaging,
          logger,
          audioTtlHours: config.audioTtlHours,
        });
        // T-017: в боте остались вход в TMA и голосовой fallback; книги, главы,
        // диктовка текстом, правки и экспорт живут в мини-приложении.
        return createRouter({
          authors,
          dictation: createDictationService({
            intake: botIntake,
            audio,
            asr,
            llm,
            chapters,
            dictationTexts: apiDictationTexts,
            fragments: repositories.fragments,
            runs: repositories.dictationRuns,
            pending: repositories.pendingDictations,
            pendingTtlMinutes: config.pendingTtlMinutes,
            inFlight: dictationInFlight,
            logger,
          }),
          messaging,
          logger,
          tmaPublicUrl: config.tmaPublicUrl,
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
    ...(formattingQueue === undefined ? {} : { formattingQueue }),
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
