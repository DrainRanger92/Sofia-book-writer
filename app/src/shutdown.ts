import type { Server } from "node:http";
import type { Pool } from "pg";
import { closePool } from "./db/pool.js";
import { closeServer } from "./http/server.js";
import { describeError, type Logger } from "./logging.js";

/** Предел мягкой остановки: дольше приложение не ждёт закрытия ресурсов. */
export const SHUTDOWN_TIMEOUT_MS = 5_000;

export interface ShutdownTarget {
  server: Server;
  /** Пул может отсутствовать: без `DATABASE_URL` приложение health-only. */
  pool: Pool | undefined;
  /** Long polling; без токена и базы бота нет. */
  bot?: { stop(): Promise<void> };
  /** Часовая очистка аудио; без базы таймера нет. */
  retention?: { stop(): void };
  /** Фоновая очередь форматирования; без базы/LLM очереди нет. */
  formattingQueue?: { stop(): void | Promise<void> };
}

export interface ShutdownOptions {
  timeoutMs?: number;
  /** Инъекция для тестов: по умолчанию `process.exit`. */
  exit?: (code: number) => void;
  closeServer?: (server: Server) => Promise<void>;
  closePool?: (pool: Pool) => Promise<void>;
}

/**
 * Останавливает приложение по SIGTERM/SIGINT: закрывает HTTP-сервер, пул
 * подключений и long polling, затем завершает процесс с кодом 0. Если ресурс не
 * закрылся за `timeoutMs` — принудительный выход с кодом 1. Ошибки логируются
 * без секретов.
 */
export function shutdown(
  target: ShutdownTarget,
  logger: Logger,
  signal: string,
  options: ShutdownOptions = {},
): void {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const closeServerImpl = options.closeServer ?? closeServer;
  const closePoolImpl = options.closePool ?? closePool;

  logger.info("остановка приложения", { signal });

  // Таймер очистки снимаем до ожидания закрытия ресурсов: после сигнала он не
  // должен запускать новый проход.
  try {
    target.retention?.stop();
  } catch (error) {
    logger.warn("не удалось остановить таймер очистки", {
      status: "retention-stop-failed",
      reason: describeError(error),
    });
  }

  const forceExit = setTimeout(() => {
    logger.error("принудительное завершение: приложение не закрылось вовремя");
    exit(1);
  }, options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // Очередь форматирования останавливаем до закрытия пула: воркер может
  // дописывать результат текущей задачи в базу, таймер опроса снимается сразу.
  let stopFormatting: Promise<void> = Promise.resolve();
  if (target.formattingQueue !== undefined) {
    try {
      stopFormatting = Promise.resolve(target.formattingQueue.stop()).catch(
        (error: unknown) => {
          logger.warn("не удалось остановить очередь форматирования", {
            status: "formatting-queue-stop-failed",
            reason: describeError(error),
          });
        },
      );
    } catch (error) {
      logger.warn("не удалось остановить очередь форматирования", {
        status: "formatting-queue-stop-failed",
        reason: describeError(error),
      });
    }
  }

  const pool = target.pool;
  const closeDatabase =
    pool === undefined
      ? Promise.resolve()
      : stopFormatting.then(() => closePoolImpl(pool));
  const stopBot = target.bot === undefined ? Promise.resolve() : target.bot.stop();
  void Promise.allSettled([
    closeServerImpl(target.server),
    closeDatabase,
    stopBot,
    stopFormatting,
  ]).then((results) => {
    clearTimeout(forceExit);
    const failure = results.find((result) => result.status === "rejected");
    if (failure !== undefined && failure.status === "rejected") {
      logger.error("ошибка при остановке", { reason: describeError(failure.reason) });
      exit(1);
      return;
    }
    logger.info("приложение остановлено");
    exit(0);
  });
}
