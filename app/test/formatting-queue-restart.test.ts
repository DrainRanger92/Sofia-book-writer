/**
 * Интеграционный тест перезапуска очереди форматирования (007/T-008).
 *
 * На `pg-mem` сервис и очередь запускаются, одна задача захватывается в
 * `running` и виснет на управляемой задержке LLM, вторая остаётся `queued`.
 * Затем очередь останавливается (`stop()`) и поднимается заново поверх той же
 * базы (`app.restart()` — новые репозитории, сервис и очередь). Текст и статусы
 * не теряются, `running` возвращается в `queued` и обрабатывается заново;
 * LLM вызывается по одному разу на запись в новом процессе, поздний ответ
 * старого процесса не перезаписывает результат, дублей и записей в главу нет.
 * Сети и токенов нет.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDictationTextService,
  type DictationTextService,
} from "../src/services/dictation-texts.js";
import {
  createFormattingQueue,
  type FormattingQueue,
} from "../src/services/formatting-queue.js";
import { createFakeLlm, type FakeLlm } from "./helpers/dictation.js";
import { createCapturingLogger } from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const NOW = new Date("2026-12-16T09:00:00.000Z");
const QUEUED_RAW = "Первый текст в очереди.";
const RUNNING_RAW = "Второй текст прерван.";
const INITIAL_CHAPTER_TEXT = "Текст главы до форматирования.";
const RUNNING_FORMATTED = "Второй текст после перезапуска.";
const QUEUED_FORMATTED = "Первый текст после перезапуска.";
const LATE_OLD_RESPONSE = "Поздний ответ старого процесса.";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createTextService(
  app: Pick<TestApp, "repositories" | "chapters">,
): DictationTextService {
  return createDictationTextService({
    texts: app.repositories.dictationTexts,
    chapters: app.chapters,
    logger: createCapturingLogger(),
    now: () => NOW,
  });
}

function createQueue(
  app: Pick<TestApp, "repositories">,
  llm: FakeLlm,
  pollMs: number,
): FormattingQueue {
  return createFormattingQueue({
    texts: app.repositories.dictationTexts,
    queue: app.repositories.dictationTextQueue,
    llm,
    logger: createCapturingLogger(),
    now: () => NOW,
    pollMs,
  });
}

describe("FormattingQueue: перезапуск сервиса на pg-mem (007/T-008)", () => {
  let app: TestApp;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it("queued и running переживают остановку и перезапуск, прерванная задача перезапускается без дублей и записей в главу", async () => {
    const author = await createAuthor(app, 970_201);
    const book = await app.books.createBook(author.id, "Роман перезапуска");
    const added = await app.chapters.addChapter(author.id, {
      title: "Глава 1",
    });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    const chapterId = added.chapter.id;
    await app.chapters.appendToChapter(
      author.id,
      chapterId,
      INITIAL_CHAPTER_TEXT,
    );

    const serviceBefore = createTextService(app);
    const running = await serviceBefore.createFromAsr(author.id, RUNNING_RAW);
    const queued = await serviceBefore.createFromAsr(author.id, QUEUED_RAW);

    // Первый процесс: задача `running` виснет на LLM, вторая остаётся queued.
    const oldGate = createDeferred<string>();
    const llmBefore = createFakeLlm((rawText) => {
      expect(rawText).toBe(RUNNING_RAW);
      return oldGate.promise;
    });
    const queueBefore = createQueue(app, llmBefore, 5);
    await queueBefore.start();
    let llmAfter: FakeLlm;
    try {
      await serviceBefore.requestFormat(author.id, running.id);
      await vi.waitFor(() => expect(llmBefore.formatted).toHaveLength(1), {
        timeout: 5_000,
      });
      await serviceBefore.requestFormat(author.id, queued.id);

      const runningBefore = await app.repositories.dictationTexts.findById(
        author.id,
        running.id,
      );
      expect(runningBefore).toMatchObject({
        rawText: RUNNING_RAW,
        state: "unconfirmed",
        formatStatus: "running",
        formatAttempts: 1,
        formattedText: null,
        targetBookId: book.id,
        targetChapterId: chapterId,
      });
      const queuedBefore = await app.repositories.dictationTexts.findById(
        author.id,
        queued.id,
      );
      expect(queuedBefore).toMatchObject({
        rawText: QUEUED_RAW,
        state: "unconfirmed",
        formatStatus: "queued",
        formatAttempts: 0,
        formattedText: null,
        targetBookId: book.id,
        targetChapterId: chapterId,
      });
      const chapterRow = await app.repositories.chapters.findById(
        author.id,
        chapterId,
      );
      expect(chapterRow?.text).toBe(INITIAL_CHAPTER_TEXT);

      // Остановка старого процесса и перезапуск поверх той же базы: старый
      // воркер ещё ждёт LLM, но новые сервисы и очередь уже поднимаются.
      const stopping = queueBefore.stop();
      const restarted = app.restart();
      const serviceAfter = createTextService(restarted);
      llmAfter = createFakeLlm(async (rawText) => {
        if (rawText === RUNNING_RAW) {
          return RUNNING_FORMATTED;
        }
        if (rawText === QUEUED_RAW) {
          return QUEUED_FORMATTED;
        }
        throw new Error(`неожиданный вход LLM: ${rawText}`);
      });
      const queueAfter = createQueue(restarted, llmAfter, 5);
      await queueAfter.start();
      try {
        await vi.waitFor(
          async () => {
            const active = await serviceAfter.listActive(author.id);
            expect(active).toHaveLength(2);
            expect(
              active.every((text) => text.formatStatus === "ready"),
            ).toBe(true);
          },
          { timeout: 5_000 },
        );
      } finally {
        await queueAfter.stop();
      }

      // Поздний ответ старого процесса не перезаписывает готовый результат.
      oldGate.resolve(LATE_OLD_RESPONSE);
      await stopping;
    } catch (error) {
      oldGate.resolve(LATE_OLD_RESPONSE);
      await queueBefore.stop();
      throw error;
    }

    // Обе записи обработаны: прерванная running перезапущена (попыток 2),
    // queued — с первой попытки; сырой текст и цель сохранены.
    const queuedAfter = await app.repositories.dictationTexts.findById(
      author.id,
      queued.id,
    );
    expect(queuedAfter).toMatchObject({
      rawText: QUEUED_RAW,
      formattedText: QUEUED_FORMATTED,
      state: "unconfirmed",
      formatStatus: "ready",
      formatAttempts: 1,
      targetBookId: book.id,
      targetChapterId: chapterId,
    });
    const runningAfter = await app.repositories.dictationTexts.findById(
      author.id,
      running.id,
    );
    expect(runningAfter).toMatchObject({
      rawText: RUNNING_RAW,
      formattedText: RUNNING_FORMATTED,
      state: "unconfirmed",
      formatStatus: "ready",
      formatAttempts: 2,
      targetBookId: book.id,
      targetChapterId: chapterId,
    });
    expect(runningAfter?.formattedText).not.toBe(LATE_OLD_RESPONSE);

    // Новый LLM вызван ровно по одному разу на запись; старый — один раз и
    // его поздний ответ отброшен.
    expect(llmBefore.formatted).toEqual([RUNNING_RAW]);
    expect([...llmAfter.formatted].sort()).toEqual(
      [QUEUED_RAW, RUNNING_RAW].sort(),
    );
    expect(await app.repositories.dictationTextQueue.listQueued(10)).toEqual(
      [],
    );

    // Глава, фрагменты и pending не изменились: форматирование пишет только
    // `dictation_texts`, а не рукопись.
    const chapterAfter = await app.repositories.chapters.findById(
      author.id,
      chapterId,
    );
    expect(chapterAfter?.text).toBe(INITIAL_CHAPTER_TEXT);
    const fragmentsAfter = await app.database.pool.query<{ n: number }>(
      `select count(*)::int as n from fragments f
         join chapters c on c.id = f.chapter_id
         join books b on b.id = c.book_id
        where b.owner_id = $1`,
      [author.id],
    );
    expect(fragmentsAfter.rows[0]?.n).toBe(0);
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).toBeNull();
  });
});
