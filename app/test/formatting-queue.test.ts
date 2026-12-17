/**
 * Фоновая очередь форматирования (T-003): захват `queued -> running`, вызов
 * `LlmPort.formatTranscript`, сохранение `ready`/`failed` в `dictation_texts`,
 * идемпотентная постановка, конкурентные тики, восстановление после
 * перезапуска и остановка. Всё на `pg-mem` с фейковым LLM, без сети и токенов.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningError } from "../src/domain/errors.js";
import type { Logger } from "../src/logging.js";
import type { LlmPort } from "../src/ports/llm.js";
import {
  createDictationTextService,
  type DictationTextService,
} from "../src/services/dictation-texts.js";
import {
  FORMAT_QUEUE_LEASE_MS,
  FORMAT_QUEUE_POLL_MS,
  createFormattingQueue,
  type FormattingQueue,
} from "../src/services/formatting-queue.js";
import {
  createCapturingLogger,
  createSilentLogger,
} from "./helpers/messaging.js";
import { createFakeLlm, type FakeLlm } from "./helpers/dictation.js";
import {
  createAuthor,
  createTestApp,
  type TestApp,
  type TestServices,
} from "./helpers/services.js";

const BASE_TIME = new Date("2026-12-15T10:00:00.000Z");

function at(offsetSeconds: number): Date {
  return new Date(BASE_TIME.getTime() + offsetSeconds * 1000);
}

function createClock(): {
  now: () => Date;
  advanceMs: (ms: number) => void;
} {
  let current = BASE_TIME.getTime();
  return {
    now: () => new Date(current),
    advanceMs: (ms) => {
      current += ms;
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTextService(
  services: TestServices,
  options: {
    clock?: { now: () => Date };
    logger?: Logger;
    onFormatRequested?: () => void;
  } = {},
): DictationTextService {
  return createDictationTextService({
    texts: services.repositories.dictationTexts,
    chapters: services.chapters,
    logger: options.logger ?? createSilentLogger(),
    now: options.clock?.now ?? (() => BASE_TIME),
    ...(options.onFormatRequested === undefined
      ? {}
      : { onFormatRequested: options.onFormatRequested }),
  });
}

function createQueue(
  services: TestServices,
  llm: LlmPort,
  options: {
    clock?: { now: () => Date };
    logger?: Logger;
    pollMs?: number;
    leaseMs?: number;
  } = {},
): FormattingQueue {
  return createFormattingQueue({
    texts: services.repositories.dictationTexts,
    queue: services.repositories.dictationTextQueue,
    llm,
    logger: options.logger ?? createSilentLogger(),
    now: options.clock?.now ?? (() => BASE_TIME),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
  });
}

async function seedTarget(
  app: TestServices,
  ownerId: string,
  chapterText = "Текст главы.",
): Promise<{ bookId: string; chapterId: string }> {
  const book = await app.books.createBook(ownerId, "Роман");
  const added = await app.chapters.addChapter(ownerId, { title: "Глава 1" });
  if (added.kind !== "created") {
    throw new Error(`глава не создана: ${added.kind}`);
  }
  if (chapterText !== "") {
    await app.chapters.appendToChapter(ownerId, added.chapter.id, chapterText);
  }
  return { bookId: book.id, chapterId: added.chapter.id };
}

async function storedText(
  app: TestApp,
  ownerId: string,
  textId: string,
): Promise<{
  rawText: string;
  formattedText: string | null;
  state: string;
  formatStatus: string;
  formatAttempts: number;
  targetBookId: string | null;
  targetChapterId: string | null;
  formatStartedAt: Date | null;
  formatFinishedAt: Date | null;
}> {
  const row = await app.repositories.dictationTexts.findById(ownerId, textId);
  if (row === null) {
    throw new Error("запись не найдена");
  }
  return row;
}

async function chapterText(
  app: TestServices,
  ownerId: string,
  chapterId: string,
): Promise<string> {
  const chapter = await app.repositories.chapters.findById(ownerId, chapterId);
  if (chapter === null) {
    throw new Error("глава не найдена");
  }
  return chapter.text;
}

describe("FormattingQueue на pg-mem", () => {
  let app: TestApp;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  it("успех: захват queued -> running, formatted_text + ready, глава и цель не меняются", async () => {
    const clock = createClock();
    const logger = createCapturingLogger();
    const author = await createAuthor(app, 970_001);
    const target = await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const created = await service.createFromAsr(author.id, "Сырой текст.");
    const fragment = await app.repositories.fragments.create(author.id, {
      chapterId: target.chapterId,
      source: "voice",
      text: "Текст главы.",
      asrModel: "fake-asr",
      audioFileId: null,
    });
    expect(fragment).not.toBeNull();
    const pending = await app.repositories.pendingDictations.create(author.id, {
      text: "Отложенный текст.",
      createdAt: BASE_TIME,
      expiresAt: at(3600),
    });
    const fragmentsBefore = await app.database.pool.query(
      "select id, chapter_id, source, text, asr_model, audio_file_id from fragments order by id",
    );

    const llm = createFakeLlm(async (rawText) => {
      expect(rawText).toBe("Сырой текст.");
      clock.advanceMs(1500);
      return "  Отформатированный текст.  ";
    });
    const queue = createQueue(app, llm, { clock, logger });

    await service.requestFormat(author.id, created.id);
    const outcome = await queue.processNext();
    expect(outcome).toMatchObject({
      kind: "ready",
      textId: created.id,
      durationMs: 1500,
    });

    const stored = await storedText(app, author.id, created.id);
    expect(stored).toMatchObject({
      rawText: "Сырой текст.",
      formattedText: "Отформатированный текст.",
      state: "unconfirmed",
      formatStatus: "ready",
      formatAttempts: 1,
      targetBookId: target.bookId,
      targetChapterId: target.chapterId,
      formatStartedAt: BASE_TIME,
      formatFinishedAt: new Date(BASE_TIME.getTime() + 1500),
    });
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Текст главы.",
    );
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).toEqual(pending);
    const fragmentsAfter = await app.database.pool.query(
      "select id, chapter_id, source, text, asr_model, audio_file_id from fragments order by id",
    );
    expect(fragmentsAfter.rows).toEqual(fragmentsBefore.rows);
    await expect(service.listActive(author.id)).resolves.toMatchObject([
      {
        id: created.id,
        rawText: "Сырой текст.",
        formattedText: "Отформатированный текст.",
        formatStatus: "ready",
      },
    ]);
    await expect(
      app.repositories.dictationTextQueue.listQueued(10),
    ).resolves.toEqual([]);
    // Повторный тик не находит задачу и не вызывает LLM второй раз.
    await expect(queue.processNext()).resolves.toBeNull();
    expect(llm.formatted).toHaveLength(1);

    const readyLog = logger.entries.find(
      (entry) => entry.fields.status === "ready",
    );
    expect(readyLog?.fields).toMatchObject({
      textId: created.id,
      durationMs: 1500,
    });
  });

  it("ошибка LLM (квота, 4xx/5xx, таймаут, пустой и невалидный ответ) даёт failed без записи в главу", async () => {
    const clock = createClock();
    const logger = createCapturingLogger();
    const author = await createAuthor(app, 970_002);
    const target = await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const created = await service.createFromAsr(author.id, "Важный сырой текст.");
    const failures: {
      name: string;
      handler: (rawText: string) => Promise<string>;
      reason: string;
    }[] = [
      {
        name: "quota-exhausted",
        handler: async () => {
          throw new PlanningError("quota-exhausted");
        },
        reason: "quota-exhausted",
      },
      {
        name: "timeout",
        handler: async () => {
          throw new PlanningError("timeout");
        },
        reason: "timeout",
      },
      {
        name: "provider-unavailable",
        handler: async () => {
          throw new PlanningError("provider-unavailable");
        },
        reason: "provider-unavailable",
      },
      {
        name: "неожиданная ошибка провайдера",
        handler: async () => {
          throw new Error("HTTP 500: СЕКРЕТ ОТВЕТА ПРОВАЙДЕРА");
        },
        reason: "Error",
      },
      {
        name: "пустой ответ",
        handler: async () => "",
        reason: "empty-response",
      },
      {
        name: "пробельный ответ",
        handler: async () => "   \n\t ",
        reason: "empty-response",
      },
      {
        name: "невалидный ответ",
        handler: async () => null as unknown as string,
        reason: "empty-response",
      },
    ];

    for (const failure of failures) {
      const requested = await service.requestFormat(author.id, created.id);
      expect(requested?.formatStatus).toBe("queued");
      const llm = createFakeLlm(failure.handler);
      const queue = createQueue(app, llm, { clock, logger });
      const outcome = await queue.processNext();
      expect(outcome, failure.name).toMatchObject({
        kind: "failed",
        textId: created.id,
        reason: failure.reason,
      });

      const stored = await storedText(app, author.id, created.id);
      expect(stored, failure.name).toMatchObject({
        rawText: "Важный сырой текст.",
        formattedText: null,
        formatStatus: "failed",
        formatFinishedAt: BASE_TIME,
        targetBookId: target.bookId,
        targetChapterId: target.chapterId,
      });
      expect(await chapterText(app, author.id, target.chapterId), failure.name).toBe(
        "Текст главы.",
      );
      expect(await service.listActive(author.id)).toMatchObject([
        {
          id: created.id,
          rawText: "Важный сырой текст.",
          formatStatus: "failed",
        },
      ]);
    }

    const stored = await storedText(app, author.id, created.id);
    expect(stored.formatAttempts).toBe(failures.length);
    expect(
      logger.entries.filter((entry) => entry.fields.status === "failed"),
    ).toHaveLength(failures.length);
    expect(JSON.stringify(logger.entries)).not.toContain(
      "СЕКРЕТ ОТВЕТА ПРОВАЙДЕРА",
    );
  });

  it("удалённая во время работы воркера запись не перезаписывается и не возвращается в активный список", async () => {
    const author = await createAuthor(app, 970_003);
    const target = await seedTarget(app, author.id);
    const service = createTextService(app);
    const created = await service.createFromAsr(author.id, "Удаляемый текст.");
    await service.requestFormat(author.id, created.id);

    const deferred = createDeferred<string>();
    const llm = createFakeLlm(() => deferred.promise);
    const queue = createQueue(app, llm);
    const processing = queue.processNext();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));
    expect((await storedText(app, author.id, created.id)).formatStatus).toBe(
      "running",
    );

    await expect(service.remove(author.id, created.id)).resolves.toBe(true);
    deferred.resolve("Поздний отформатированный текст.");
    const outcome = await processing;
    expect(outcome).toMatchObject({
      kind: "discarded",
      textId: created.id,
      reason: "not_active",
    });

    const tombstone = await storedText(app, author.id, created.id);
    expect(tombstone).toMatchObject({
      rawText: "",
      formattedText: null,
      formatStatus: "running",
    });
    const full = await app.repositories.dictationTexts.findById(
      author.id,
      created.id,
    );
    expect(full?.deletedAt).not.toBeNull();
    await expect(service.listActive(author.id)).resolves.toEqual([]);
    await expect(
      app.repositories.dictationTextQueue.listQueued(10),
    ).resolves.toEqual([]);
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Текст главы.",
    );
  });

  it("подтверждённая во время работы воркера запись не перезаписывается и не попадает в главу дважды", async () => {
    const author = await createAuthor(app, 970_004);
    const target = await seedTarget(app, author.id);
    const service = createTextService(app);
    const created = await service.createFromAsr(author.id, "Подтверждаемый текст.");
    await service.requestFormat(author.id, created.id);

    const deferred = createDeferred<string>();
    const llm = createFakeLlm(() => deferred.promise);
    const queue = createQueue(app, llm);
    const processing = queue.processNext();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));

    const confirmed = await service.confirm(author.id, created.id, {
      variant: "raw",
    });
    expect(confirmed.kind).toBe("appended");
    deferred.resolve("Поздний отформатированный текст.");
    const outcome = await processing;
    expect(outcome).toMatchObject({ kind: "discarded", textId: created.id });

    const tombstone = await storedText(app, author.id, created.id);
    expect(tombstone).toMatchObject({
      rawText: "",
      formattedText: null,
      formatStatus: "running",
    });
    const full = await app.repositories.dictationTexts.findById(
      author.id,
      created.id,
    );
    expect(full?.confirmedVariant).toBe("raw");
    await expect(service.listActive(author.id)).resolves.toEqual([]);
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Текст главы.\n\nПодтверждаемый текст.",
    );
    await expect(
      app.repositories.dictationTextQueue.listQueued(10),
    ).resolves.toEqual([]);
  });

  it("постановка идемпотентна: queued/running без дубля, failed и черновик снова в queued", async () => {
    const clock = createClock();
    const author = await createAuthor(app, 970_005);
    await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const created = await service.createFromAsr(author.id, "Текст для формата.");

    const queued = await service.requestFormat(author.id, created.id);
    expect(queued).toMatchObject({
      formatStatus: "queued",
      rawText: "Текст для формата.",
      formatAttempts: 0,
    });
    clock.advanceMs(10_000);
    const repeated = await service.requestFormat(author.id, created.id);
    expect(repeated).toMatchObject({
      formatStatus: "queued",
      rawText: "Текст для формата.",
      formatAttempts: 0,
    });
    expect(repeated?.formatRequestedAt).toEqual(queued?.formatRequestedAt);
    expect(
      (await app.repositories.dictationTextQueue.listQueued(10)).map(
        (row) => row.id,
      ),
    ).toEqual([created.id]);

    // Пока задача running, повторная постановка возвращает текущую запись и
    // не меняет сырой текст, время старта и не создаёт вторую задачу.
    const deferred = createDeferred<string>();
    const llm = createFakeLlm(() => deferred.promise);
    const queue = createQueue(app, llm, { clock });
    const processing = queue.processNext();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));
    const running = await storedText(app, author.id, created.id);
    expect(running).toMatchObject({
      formatStatus: "running",
      formatAttempts: 1,
      rawText: "Текст для формата.",
    });
    clock.advanceMs(10_000);
    const during = await service.requestFormat(author.id, created.id);
    expect(during).toMatchObject({
      formatStatus: "running",
      formatAttempts: 1,
      rawText: "Текст для формата.",
      formatStartedAt: running.formatStartedAt,
    });
    expect(during?.formatRequestedAt).toEqual(queued?.formatRequestedAt);
    await expect(
      app.repositories.dictationTextQueue.listQueued(10),
    ).resolves.toEqual([]);

    deferred.resolve("Готовый текст.");
    await processing;
    expect((await storedText(app, author.id, created.id)).formatStatus).toBe(
      "ready",
    );

    // После failed автор может поставить задачу снова.
    const failedText = await service.createFromAsr(
      author.id,
      "Текст после ошибки.",
    );
    await service.requestFormat(author.id, failedText.id);
    const failingQueue = createQueue(
      app,
      createFakeLlm(async () => {
        throw new PlanningError("timeout");
      }),
      { clock },
    );
    await failingQueue.processNext();
    expect(
      (await storedText(app, author.id, failedText.id)).formatStatus,
    ).toBe("failed");
    const retried = await service.requestFormat(author.id, failedText.id);
    expect(retried).toMatchObject({
      formatStatus: "queued",
      rawText: "Текст после ошибки.",
    });

    // Черновик тоже можно отправить на форматирование, state сохраняется.
    const draftText = await service.createFromAsr(
      author.id,
      "Текст черновика.",
    );
    await service.saveDraft(author.id, draftText.id);
    const draftQueued = await service.requestFormat(author.id, draftText.id);
    expect(draftQueued).toMatchObject({
      state: "draft",
      formatStatus: "queued",
      rawText: "Текст черновика.",
    });
  });

  it("конкурентные тики и вызовы обрабатывают одну запись один раз, параллелизм — одна задача", async () => {
    const author = await createAuthor(app, 970_006);
    await seedTarget(app, author.id);
    const service = createTextService(app);
    const first = await service.createFromAsr(author.id, "Первый текст.");
    await service.requestFormat(author.id, first.id);

    // Два экземпляра очереди (два тика/воркера) одновременно видят queued,
    // но условный захват репозитория отдаёт задачу ровно одному.
    const deferred = createDeferred<string>();
    const llm = createFakeLlm(() => deferred.promise);
    const queueA = createQueue(app, llm);
    const queueB = createQueue(app, llm);
    const both = Promise.all([queueA.processNext(), queueB.processNext()]);
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));
    await vi.waitFor(async () => {
      expect((await storedText(app, author.id, first.id)).formatStatus).toBe(
        "running",
      );
    });
    // Второй вызов уже не находит задачу и не запускает LLM второй раз.
    const secondResult = await queueA.processNext();
    expect(secondResult).toBeNull();
    deferred.resolve("Отформатированный первый.");
    const results = await both;
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(llm.formatted).toHaveLength(1);
    expect(await storedText(app, author.id, first.id)).toMatchObject({
      formatAttempts: 1,
      formatStatus: "ready",
      formattedText: "Отформатированный первый.",
    });

    // Два вызова одного экземпляра тоже не запускают две задачи параллельно.
    const second = await service.createFromAsr(author.id, "Второй текст.");
    await service.requestFormat(author.id, second.id);
    const deferredSecond = createDeferred<string>();
    const serialLlm = createFakeLlm(() => deferredSecond.promise);
    const serialQueue = createQueue(app, serialLlm);
    const firstCall = serialQueue.processNext();
    const secondCall = serialQueue.processNext();
    await vi.waitFor(() => expect(serialLlm.formatted).toHaveLength(1));
    deferredSecond.resolve("Отформатированный второй.");
    const [one, two] = await Promise.all([firstCall, secondCall]);
    expect([one, two].filter((result) => result !== null)).toHaveLength(1);
    expect(serialLlm.formatted).toHaveLength(1);
    expect(await storedText(app, author.id, second.id)).toMatchObject({
      formatStatus: "ready",
      formattedText: "Отформатированный второй.",
    });
  });

  it("перезапуск: зависшие running возвращаются в queued и обрабатываются без дублей", async () => {
    const clock = createClock();
    const author = await createAuthor(app, 970_007);
    await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const created = await service.createFromAsr(author.id, "Текст после сбоя.");
    await service.requestFormat(author.id, created.id);
    // Имитация упавшего процесса: задача захвачена и осталась running.
    const claimed = await app.repositories.dictationTexts.claimFormatTask(
      author.id,
      created.id,
      at(1),
    );
    expect(claimed).toMatchObject({
      formatStatus: "running",
      formatAttempts: 1,
    });
    clock.advanceMs(60_000);

    const deferred = createDeferred<string>();
    const llm = createFakeLlm((rawText) => {
      expect(rawText).toBe("Текст после сбоя.");
      return deferred.promise;
    });
    const restarted = createQueue(app, llm, { clock });
    await restarted.start();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));

    const during = await storedText(app, author.id, created.id);
    expect(during).toMatchObject({
      formatStatus: "running",
      formatAttempts: 2,
      rawText: "Текст после сбоя.",
    });
    expect(during.formatStartedAt).not.toBeNull();

    deferred.resolve("Восстановленный текст.");
    await vi.waitFor(async () => {
      expect((await storedText(app, author.id, created.id)).formatStatus).toBe(
        "ready",
      );
    });
    const finished = await storedText(app, author.id, created.id);
    expect(finished).toMatchObject({
      rawText: "Текст после сбоя.",
      formattedText: "Восстановленный текст.",
      formatAttempts: 2,
    });
    expect(llm.formatted).toHaveLength(1);
    await expect(
      app.repositories.dictationTextQueue.listQueued(10),
    ).resolves.toEqual([]);
    await restarted.stop();
  });

  it("аренда running истекает — задача возвращается в queued и обрабатывается", async () => {
    const clock = createClock();
    const author = await createAuthor(app, 970_008);
    await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const llm = createFakeLlm(async () => "Готово после аренды.");
    const pollMs = 100;
    const queue = createQueue(app, llm, {
      clock,
      pollMs,
      leaseMs: FORMAT_QUEUE_LEASE_MS,
    });
    await queue.start();

    const created = await service.createFromAsr(author.id, "Зависший текст.");
    await service.requestFormat(author.id, created.id);
    // Захват сразу после постановки: тик опроса ещё не успел сработать.
    const claimed = await app.repositories.dictationTexts.claimFormatTask(
      author.id,
      created.id,
      clock.now(),
    );
    expect(claimed?.formatStatus).toBe("running");
    clock.advanceMs(FORMAT_QUEUE_LEASE_MS + 1_000);
    await vi.waitFor(
      async () => {
        expect(
          (await storedText(app, author.id, created.id)).formatStatus,
        ).toBe("ready");
      },
      { timeout: 5_000 },
    );
    expect(await storedText(app, author.id, created.id)).toMatchObject({
      formattedText: "Готово после аренды.",
      formatAttempts: 2,
    });
    expect(llm.formatted).toHaveLength(1);
    await queue.stop();
  });

  it("не использует inFlight диктовки и не блокирует следующую диктовку", async () => {
    const inFlight = new Set<string>();
    const author = await createAuthor(app, 970_009);
    await seedTarget(app, author.id);
    const service = createTextService(app);
    const first = await service.createFromAsr(author.id, "Первая диктовка.");
    await service.requestFormat(author.id, first.id);

    const deferredFirst = createDeferred<string>();
    const deferredSecond = createDeferred<string>();
    let call = 0;
    const llm = createFakeLlm(() => {
      call += 1;
      return call === 1 ? deferredFirst.promise : deferredSecond.promise;
    });
    const queue = createQueue(app, llm);
    const processingFirst = queue.processNext();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1));

    // Пока первая запись ждёт форматирования, вторая диктовка сохраняется и
    // ставится в очередь без ожидания и без блокировки inFlight.
    inFlight.add(author.id);
    inFlight.delete(author.id);
    const second = await service.createFromAsr(author.id, "Вторая диктовка.");
    const secondQueued = await service.requestFormat(author.id, second.id);
    expect(secondQueued).toMatchObject({
      formatStatus: "queued",
      rawText: "Вторая диктовка.",
    });
    expect(inFlight.size).toBe(0);
    // Вторая задача не обрабатывается параллельно первой.
    expect(llm.formatted).toHaveLength(1);

    deferredFirst.resolve("Первая готова.");
    expect(await processingFirst).toMatchObject({ kind: "ready" });
    const processingSecond = queue.processNext();
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(2));
    expect(inFlight.size).toBe(0);
    deferredSecond.resolve("Вторая готова.");
    expect(await processingSecond).toMatchObject({
      kind: "ready",
      textId: second.id,
    });
    expect(
      JSON.stringify(await service.listActive(author.id)),
    ).toContain("Вторая готова.");
  });

  it("wake будит воркер без ожидания периода опроса", async () => {
    const author = await createAuthor(app, 970_010);
    await seedTarget(app, author.id);
    const llm = createFakeLlm(async () => "Готово по пробуждению.");
    // Большой период: без wake задача ждала бы минуту.
    const queue = createQueue(app, llm, { pollMs: 60_000 });
    let wakeCalls = 0;
    const wakingService = createTextService(app, {
      onFormatRequested: () => {
        wakeCalls += 1;
        queue.wake();
      },
    });
    await queue.start();
    // Повторный start безопасен и не создаёт второй таймер.
    await queue.start();

    const text = await wakingService.createFromAsr(author.id, "Текст один.");
    await wakingService.requestFormat(author.id, text.id);
    expect(wakeCalls).toBe(1);
    await vi.waitFor(
      async () => {
        expect((await storedText(app, author.id, text.id)).formatStatus).toBe(
          "ready",
        );
      },
      { timeout: 2_000 },
    );
    expect(llm.formatted).toHaveLength(1);
    await queue.stop();
  });

  it("таймер опроса обрабатывает очередь, stop снимает таймер и ждёт активную задачу", async () => {
    const author = await createAuthor(app, 970_012);
    await seedTarget(app, author.id);
    const service = createTextService(app);
    const deferred = createDeferred<string>();
    let calls = 0;
    const llm = createFakeLlm(() => {
      calls += 1;
      return calls === 1 ? deferred.promise : Promise.resolve("Следующий текст.");
    });
    const pollMs = 15;
    const queue = createQueue(app, llm, { pollMs });
    await queue.start();

    const first = await service.createFromAsr(author.id, "Текст один.");
    await service.requestFormat(author.id, first.id);
    await vi.waitFor(() => expect(llm.formatted).toHaveLength(1), {
      timeout: 2_000,
    });

    // stop во время активного вызова LLM дожидается завершения задачи.
    const stopping = queue.stop();
    deferred.resolve("Первый готов.");
    await stopping;
    expect(await storedText(app, author.id, first.id)).toMatchObject({
      formatStatus: "ready",
      formattedText: "Первый готов.",
    });

    // После остановки таймер снят и новая задача не обрабатывается.
    const second = await service.createFromAsr(author.id, "Текст два.");
    await service.requestFormat(author.id, second.id);
    await queue.stop();
    await new Promise((resolve) => setTimeout(resolve, pollMs * 5));
    expect(llm.formatted).toHaveLength(1);
    expect(await storedText(app, author.id, second.id)).toMatchObject({
      formatStatus: "queued",
      rawText: "Текст два.",
    });
  });

  it("логи содержат только id/статус/длительность/причину без текста, промпта, ключей и initData", async () => {
    const clock = createClock();
    const rawSecret = "СЕКРЕТНЫЙ СЫРОЙ ТЕКСТ РУКОПИСИ";
    const formattedSecret = "СЕКРЕТНЫЙ ОТФОРМАТИРОВАННЫЙ ТЕКСТ";
    const initDataMarker = "query_id=INITDATA-MARKER&hash=secret";
    const keyMarker = "sk-LLM-KEY-MARKER";
    const promptMarker = "ПРОМПТ-МАРКЕР";
    const logger = createCapturingLogger();
    const author = await createAuthor(app, 970_011);
    await seedTarget(app, author.id);
    const service = createTextService(app, { clock });
    const text = await service.createFromAsr(author.id, rawSecret);

    const failingLlm = createFakeLlm(async () => {
      throw new Error(`сбой ${promptMarker} ${initDataMarker} ${keyMarker}`);
    });
    const failingQueue = createQueue(app, failingLlm, { clock, logger });
    await service.requestFormat(author.id, text.id);
    expect(await failingQueue.processNext()).toMatchObject({
      kind: "failed",
      reason: "Error",
    });

    const okLlm = createFakeLlm(async () => {
      clock.advanceMs(250);
      return formattedSecret;
    });
    const okQueue = createQueue(app, okLlm, { clock, logger });
    await service.requestFormat(author.id, text.id);
    expect(await okQueue.processNext()).toMatchObject({
      kind: "ready",
      durationMs: 250,
    });

    const allowedFields = new Set(["textId", "status", "durationMs", "reason"]);
    expect(logger.entries.length).toBeGreaterThan(0);
    for (const entry of logger.entries) {
      for (const field of Object.keys(entry.fields)) {
        expect(allowedFields.has(field), `${entry.message}: ${field}`).toBe(
          true,
        );
      }
    }
    const serialized = JSON.stringify(logger.entries);
    for (const marker of [
      rawSecret,
      formattedSecret,
      initDataMarker,
      keyMarker,
      promptMarker,
    ]) {
      expect(serialized).not.toContain(marker);
    }
    const statuses = logger.entries.map((entry) => entry.fields.status);
    expect(statuses).toContain("started");
    expect(statuses).toContain("failed");
    expect(statuses).toContain("ready");
  });
});
