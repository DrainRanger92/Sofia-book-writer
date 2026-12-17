/**
 * Фоновая очередь форматирования в процессе приложения (specs/007-dictation-
 * drafts/plan.md §5).
 *
 * Воркер опрашивает `dictation_texts` с `format_status = 'queued'`, условно
 * захватывает одну задачу `queued -> running` (с `format_attempts + 1` и
 * `format_started_at`), вызывает `LlmPort.formatTranscript(raw_text)` и
 * сохраняет результат: `formatted_text` + `ready` либо `failed`. Ни глава, ни
 * `fragments`/`pending_dictations` не меняются: отформатированный текст живёт
 * только в записи `dictation_texts` до явного подтверждения автора.
 *
 * Инварианты:
 * - параллелизм — одна задача на процесс (`FORMAT_QUEUE_CONCURRENCY`), поэтому
 *   два тика/вызова не обрабатывают две записи одновременно; одну и ту же
 *   запись не захватят дважды из-за условного `update ... where format_status =
 *   'queued'` в репозитории;
 * - ошибка LLM (`PlanningError`, включая `quota-exhausted`, `timeout`,
 *   пустой/невалидный ответ, сбой провайдера) переводит запись в `failed`,
 *   сохраняя `raw_text`; автоматических бесконечных повторов нет;
 * - финальный `update` идёт только по активной строке в `running`, поэтому
 *   удалённая или подтверждённая во время вызова LLM запись не перезаписывается
 *   и не возвращается в активный список;
 * - при старте зависшие `running` возвращаются в `queued` (прошлый процесс мог
 *   упасть), а по истечении аренды — при тике, когда воркер не занят задачей;
 * - очередь не использует и не держит блокировку `inFlight` диктовки: новая
 *   диктовка не ждёт форматирования предыдущей;
 * - в логи идут только идентификатор записи, статус, длительность и причина
 *   ошибки (код `PlanningError`/имя ошибки), но не `raw_text`,
 *   `formatted_text`, промпт, ключи и `initData`.
 */
import type { DictationText } from "../domain/dictation-texts.js";
import { PlanningError } from "../domain/errors.js";
import type { Logger } from "../logging.js";
import type { LlmPort } from "../ports/llm.js";
import type {
  DictationTextQueueRepository,
  DictationTextRepository,
} from "../ports/repositories.js";

/** Период опроса очереди; константа кода, без новой переменной окружения. */
export const FORMAT_QUEUE_POLL_MS = 2_000;

/** Аренда задачи `running`: начатая раньше этого срока возвращается в `queued`. */
export const FORMAT_QUEUE_LEASE_MS = 5 * 60 * 1000;

/** Параллелизм очереди: одна задача на процесс. */
export const FORMAT_QUEUE_CONCURRENCY = 1;

/** Итог обработки одной задачи воркером. */
export type FormattingTaskOutcome =
  | { kind: "ready"; textId: string; durationMs: number }
  | { kind: "failed"; textId: string; durationMs: number; reason: string }
  | {
      kind: "discarded";
      textId: string;
      durationMs: number;
      reason: string;
    };

export interface FormattingQueueDeps {
  texts: DictationTextRepository;
  queue: DictationTextQueueRepository;
  llm: LlmPort;
  logger: Logger;
  /** Часы для отметок времени и длительности; в тестах — управляемые. */
  now?: () => Date;
  /** Период опроса; по умолчанию `FORMAT_QUEUE_POLL_MS`. */
  pollMs?: number;
  /** Аренда зависшей задачи; по умолчанию `FORMAT_QUEUE_LEASE_MS`. */
  leaseMs?: number;
}

export interface FormattingQueue {
  /**
   * Запускает очередь: возвращает зависшие `running` в `queued`, ставит
   * таймер опроса и сразу запускает фоновую обработку поставленных задач.
   * Повторный вызов безопасен и не создаёт второй таймер.
   */
  start(): Promise<void>;
  /**
   * Снимает таймер и дожидается завершения уже начатой задачи; новые задачи
   * после остановки не захватываются. Повторный вызов безопасен.
   */
  stop(): Promise<void>;
  /** Будит воркер после постановки задачи; до `start()` ничего не запускает. */
  wake(): void;
  /**
   * Обрабатывает одну задачу из очереди. `null` — задач нет, запись уже
   * захвачена параллельным вызовом или воркер занят другой задачей.
   */
  processNext(): Promise<FormattingTaskOutcome | null>;
}

function errorReason(error: unknown): string {
  if (error instanceof PlanningError) {
    return error.reason;
  }
  if (error instanceof Error) {
    return error.name;
  }
  return "UnknownError";
}

function elapsedMs(startedAt: Date, finishedAt: Date): number {
  return Math.max(0, finishedAt.getTime() - startedAt.getTime());
}

export function createFormattingQueue(
  deps: FormattingQueueDeps,
): FormattingQueue {
  const { texts, queue, llm, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const pollMs = deps.pollMs ?? FORMAT_QUEUE_POLL_MS;
  const leaseMs = deps.leaseMs ?? FORMAT_QUEUE_LEASE_MS;

  let started = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let activeDrain: Promise<void> | null = null;
  let wakePending = false;
  /** Одна задача на процесс: параллельный вызов не начинает вторую. */
  let processing = false;

  async function persistFailure(
    claimed: DictationText,
    reason: string,
    finishedAt: Date,
    durationMs: number,
  ): Promise<FormattingTaskOutcome> {
    try {
      const failed = await texts.finishFormatFailed(
        claimed.ownerId,
        claimed.id,
        finishedAt,
      );
      if (failed === null) {
        logger.warn("очередь форматирования: запись уже не активна", {
          status: "discarded",
          textId: claimed.id,
          durationMs,
          reason,
        });
        return {
          kind: "discarded",
          textId: claimed.id,
          durationMs,
          reason,
        };
      }
      logger.warn("очередь форматирования: текст не отформатирован", {
        status: "failed",
        textId: claimed.id,
        durationMs,
        reason,
      });
      return { kind: "failed", textId: claimed.id, durationMs, reason };
    } catch (error) {
      logger.error("очередь форматирования: не удалось сохранить ошибку", {
        status: "finish_failed",
        textId: claimed.id,
        durationMs,
        reason: errorReason(error),
      });
      return { kind: "failed", textId: claimed.id, durationMs, reason };
    }
  }

  async function processNext(): Promise<FormattingTaskOutcome | null> {
    if (processing) {
      return null;
    }
    processing = true;
    try {
      let queued: DictationText[];
      try {
        queued = await queue.listQueued(FORMAT_QUEUE_CONCURRENCY);
      } catch (error) {
        logger.error("очередь форматирования: не удалось прочитать задачи", {
          status: "list_failed",
          reason: errorReason(error),
        });
        return null;
      }
      const candidate = queued[0];
      if (candidate === undefined) {
        return null;
      }

      const startedAt = now();
      let claimed: DictationText | null;
      try {
        claimed = await texts.claimFormatTask(
          candidate.ownerId,
          candidate.id,
          startedAt,
        );
      } catch (error) {
        logger.error("очередь форматирования: не удалось захватить задачу", {
          status: "claim_failed",
          textId: candidate.id,
          reason: errorReason(error),
        });
        return null;
      }
      if (claimed === null) {
        // Задачу уже захватил параллельный тик/вызов или запись перестала
        // быть активной: LLM не вызываем.
        return null;
      }

      logger.info("очередь форматирования: задача взята", {
        status: "started",
        textId: claimed.id,
      });

      let formatted: string | null = null;
      let failureReason: string | null = null;
      try {
        const response: unknown = await llm.formatTranscript(claimed.rawText);
        if (typeof response !== "string" || response.trim() === "") {
          failureReason = "empty-response";
        } else {
          formatted = response.trim();
        }
      } catch (error) {
        failureReason = errorReason(error);
      }

      const finishedAt = now();
      const durationMs = elapsedMs(startedAt, finishedAt);
      if (failureReason !== null || formatted === null) {
        return await persistFailure(
          claimed,
          failureReason ?? "empty-response",
          finishedAt,
          durationMs,
        );
      }

      let ready: DictationText | null;
      try {
        ready = await texts.finishFormatReady(
          claimed.ownerId,
          claimed.id,
          formatted,
          finishedAt,
        );
      } catch (error) {
        const reason = errorReason(error);
        logger.error("очередь форматирования: не удалось сохранить результат", {
          status: "finish_failed",
          textId: claimed.id,
          durationMs,
          reason,
        });
        return { kind: "failed", textId: claimed.id, durationMs, reason };
      }
      if (ready === null) {
        // Запись удалили или подтвердили во время работы воркера: поздний
        // результат не перезаписывает tombstone и не возвращает её в список.
        logger.warn("очередь форматирования: запись уже не активна", {
          status: "discarded",
          textId: claimed.id,
          durationMs,
          reason: "not_active",
        });
        return {
          kind: "discarded",
          textId: claimed.id,
          durationMs,
          reason: "not_active",
        };
      }
      logger.info("очередь форматирования: текст готов", {
        status: "ready",
        textId: claimed.id,
        durationMs,
      });
      return { kind: "ready", textId: claimed.id, durationMs };
    } finally {
      processing = false;
    }
  }

  async function recoverRunning(staleBefore?: Date): Promise<void> {
    const at = now();
    try {
      const requeued =
        staleBefore === undefined
          ? await queue.requeueRunning(at)
          : await queue.requeueRunning(at, staleBefore);
      if (requeued > 0) {
        logger.info("очередь форматирования: задачи возвращены в очередь", {
          status: "requeued",
        });
      }
    } catch (error) {
      logger.error("очередь форматирования: не удалось вернуть задачи", {
        status: "requeue_failed",
        reason: errorReason(error),
      });
    }
  }

  async function drain(recoverStaleFirst: boolean): Promise<void> {
    if (recoverStaleFirst) {
      const at = now();
      await recoverRunning(new Date(at.getTime() - leaseMs));
      if (!started) {
        return;
      }
    }
    do {
      wakePending = false;
      while (started) {
        const outcome = await processNext();
        if (outcome === null) {
          break;
        }
      }
    } while (wakePending && started);
  }

  function kick(recoverStaleFirst: boolean): Promise<void> {
    if (!started) {
      return Promise.resolve();
    }
    if (activeDrain !== null) {
      wakePending = true;
      return activeDrain;
    }
    const run = drain(recoverStaleFirst)
      .catch((error: unknown) => {
        logger.error("очередь форматирования: сбой обработчика", {
          status: "worker_failed",
          reason: errorReason(error),
        });
      })
      .finally(() => {
        activeDrain = null;
        if (wakePending && started) {
          wakePending = false;
          void kick(false);
        }
      });
    activeDrain = run;
    return run;
  }

  async function start(): Promise<void> {
    if (started) {
      return;
    }
    started = true;
    // Прошлый процесс мог оставить задачи в running: при старте возвращаем
    // все активные running в queued, чтобы перезапуск ничего не потерял.
    await recoverRunning();
    if (!started) {
      return;
    }
    timer = setInterval(() => {
      void kick(true);
    }, pollMs);
    // Таймер не удерживает процесс: завершение идёт по SIGINT/SIGTERM.
    timer.unref?.();
    void kick(false);
  }

  async function stop(): Promise<void> {
    started = false;
    wakePending = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    const active = activeDrain;
    if (active !== null) {
      await active;
    }
  }

  function wake(): void {
    wakePending = true;
    if (!started) {
      return;
    }
    void kick(false);
  }

  return { start, stop, wake, processNext };
}
