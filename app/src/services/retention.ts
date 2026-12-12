/**
 * Часовая очистка по TTL (specs/002-mvp/plan.md §5.4, specs/003-tma/plan.md §8).
 *
 * `cleanup()` удаляет с диска исходное аудио с истёкшим `expires_at` и только
 * после успешного удаления помечает запись `deleted_at`, а также удаляет
 * истёкшие ключи идемпотентности `api_requests`. Порядок важен: если файл
 * удалить не удалось, запись остаётся неотмеченной и следующий запуск повторит
 * попытку (отсутствующий файл для `AudioStoragePort.remove` — не ошибка).
 * Ошибка одной записи не прерывает очистку остальных.
 *
 * В логи попадают только число удалённых записей и статус; при сбое отдельной
 * записи — статус и описание ошибки без содержимого аудио, ключа и текста.
 * Таймер ставится `startRetentionScheduler`: первый запуск — при старте,
 * дальше раз в час, остановка — по SIGINT/SIGTERM через `shutdown`.
 */
import type { AudioFile } from "../domain/audio.js";
import { describeError, type Logger } from "../logging.js";
import type { AudioStoragePort } from "../ports/audio.js";
import type {
  ApiRequestRecord,
  ApiRequestRepository,
  ApiRequestRetentionRepository,
  RetentionRepository,
} from "../ports/repositories.js";

/** Период часовой очистки. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** Сколько истёкших ключей идемпотентности разбирается за один проход. */
export const API_REQUESTS_CLEANUP_LIMIT = 100;

export interface RetentionResult {
  /** Сколько файлов физически удалено за запуск. */
  deleted: number;
  /** Сколько файлов не удалось удалить или пометить; они будут повторены. */
  failed: number;
}

export interface RetentionService {
  /** Один проход очистки; повторный запуск безопасен. */
  cleanup(): Promise<RetentionResult>;
}

export interface RetentionServiceDeps {
  retention: RetentionRepository;
  storage: AudioStoragePort;
  logger: Logger;
  /** Фейковые часы в тестах: истёкшими считаются записи с `expires_at <= now`. */
  now?: () => Date;
  /** Ключи идемпотентности: истёкшие строки удаляются в том же проходе. */
  apiRequests?: ApiRequestRepository;
  apiRequestRetention?: ApiRequestRetentionRepository;
}

export function createRetentionService(deps: RetentionServiceDeps): RetentionService {
  const { retention, storage, logger } = deps;
  const now = deps.now ?? (() => new Date());

  async function cleanupAudio(at: Date): Promise<RetentionResult> {
    // Сбой чтения не роняет бота и не мешает следующему часовому запуску.
    let expired: AudioFile[];
    try {
      expired = await retention.listExpired(at);
    } catch (error) {
      logger.error("не удалось получить список аудио для очистки", {
        status: "list-failed",
        reason: describeError(error),
      });
      return { deleted: 0, failed: 0 };
    }

    let deleted = 0;
    let failed = 0;

    for (const file of expired) {
      try {
        // Сначала файл: только успешное удаление даёт право на `deleted_at`.
        await storage.remove(file.path);
      } catch (error) {
        // Ошибка одного файла не прерывает проход; путь и содержимое аудио
        // в лог не идут.
        failed += 1;
        logger.warn("не удалось удалить аудио", {
          status: "delete-failed",
          reason: describeError(error),
        });
        continue;
      }

      try {
        await retention.markDeleted(file.id, at);
      } catch (error) {
        // Файла уже нет; при повторе `remove` не упадёт, а отметка проставится.
        failed += 1;
        logger.error("не удалось пометить аудио удалённым", {
          status: "mark-failed",
          reason: describeError(error),
        });
        continue;
      }

      deleted += 1;
    }

    logger.info("очистка аудио завершена", {
      status: failed === 0 ? "ok" : "partial",
      deleted,
    });
    return { deleted, failed };
  }

  /**
   * Удаляет истёкшие ключи идемпотентности по одному. Сбой одной строки
   * логируется без `requestId`/`authorId` и не останавливает остальные:
   * следующая попытка доберёт её через час. Повторный проход безопасен —
   * `delete ... where expires_at <= now` уже удалённую строку не находит.
   */
  async function cleanupApiRequests(at: Date): Promise<void> {
    const { apiRequests, apiRequestRetention } = deps;
    if (apiRequests === undefined || apiRequestRetention === undefined) {
      return;
    }

    let expired: ApiRequestRecord[];
    try {
      expired = await apiRequestRetention.listExpired(at, API_REQUESTS_CLEANUP_LIMIT);
    } catch (error) {
      logger.error("не удалось получить список ключей идемпотентности", {
        status: "list-failed",
        reason: describeError(error),
      });
      return;
    }

    let deleted = 0;
    let failed = 0;

    for (const record of expired) {
      try {
        if (await apiRequests.deleteExpired(record.authorId, record.requestId, at)) {
          deleted += 1;
        }
      } catch (error) {
        failed += 1;
        logger.warn("не удалось удалить ключ идемпотентности", {
          status: "delete-failed",
          reason: describeError(error),
        });
      }
    }

    logger.info("очистка ключей идемпотентности завершена", {
      status: failed === 0 ? "ok" : "partial",
      deleted,
    });
  }

  return {
    async cleanup(): Promise<RetentionResult> {
      const at = now();
      // Обе очистки независимы: сбой одной не отменяет другую.
      const audio = await cleanupAudio(at);
      await cleanupApiRequests(at);
      return audio;
    },
  };
}

export interface RetentionScheduler {
  /** Снимает таймер; повторный вызов ничего не делает. */
  stop(): void;
}

export interface RetentionSchedulerOptions {
  retention: RetentionService;
  logger: Logger;
  /** Период проверки; по умолчанию — час. */
  intervalMs?: number;
  /** Первый проход сразу при старте, по умолчанию — да. */
  runAtStartup?: boolean;
}

/**
 * Запускает очистку при старте и раз в `intervalMs`. Ошибка прохода логируется
 * и не останавливает таймер: следующий час попробует снова. `stop()` вызывается
 * из `shutdown` по SIGINT/SIGTERM.
 */
export function startRetentionScheduler(
  options: RetentionSchedulerOptions,
): RetentionScheduler {
  const { retention, logger } = options;
  const intervalMs = options.intervalMs ?? RETENTION_INTERVAL_MS;

  const run = async (trigger: "startup" | "interval"): Promise<void> => {
    try {
      await retention.cleanup();
    } catch (error) {
      logger.error("очистка по TTL не выполнена", {
        trigger,
        status: "failed",
        reason: describeError(error),
      });
    }
  };

  if (options.runAtStartup ?? true) {
    void run("startup");
  }

  const timer = setInterval(() => {
    void run("interval");
  }, intervalMs);
  // Таймер не удерживает процесс: завершение идёт по SIGINT/SIGTERM.
  timer.unref?.();

  let stopped = false;
  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(timer);
    },
  };
}
