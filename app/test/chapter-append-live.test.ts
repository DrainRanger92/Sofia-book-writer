import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import type { QueryRow, Queryable } from "../src/db/query.js";
import { runMigrations } from "../src/db/migrator.js";
import { closePool, createPool } from "../src/db/pool.js";
import { createChapterRepository } from "../src/db/repositories/chapters.js";
import {
  createRepositories,
  type Repositories,
} from "../src/db/repositories/index.js";
import { createTransactionRunner } from "../src/db/transaction.js";
import type { EditOperation, EditPlan } from "../src/domain/types.js";
import type { Author, Chapter } from "../src/domain/types.js";
import { createAuthorService } from "../src/services/authors.js";
import { createBookService } from "../src/services/books.js";
import {
  createChapterService,
  type ChapterService,
} from "../src/services/chapters.js";
import type { EditService } from "../src/services/edits.js";
import { createFakeLlm } from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import { createFakeMessagingPort, createSilentLogger } from "./helpers/messaging.js";
import { createAuthor, type TestServices } from "./helpers/services.js";

const LIVE_DATABASE_URL = process.env["TEST_DATABASE_URL"];

/**
 * Opt-in проверка настоящей гонки «диктовка ↔ подтверждение/отмена правки»:
 * без `TEST_DATABASE_URL` блок пропускается, поэтому `npm test` не требует
 * базы и сети.
 *
 * `pg-mem` выполняет запросы последовательно, его `select ... for update` и
 * блокировки не настоящие, поэтому там доказан только CAS-повтор (тест
 * `chapters-append.test.ts`). Здесь проверяется то, чего `pg-mem` не умеет:
 * `appendText` ждёт блокировку строки, после `confirm`/`undo` его update по
 * устаревшему тексту возвращает 0 строк, и глава перечитывается — в итоге в
 * тексте остаются и решение по правке, и добавленный фрагмент.
 *
 * Оба порядка фиксируются барьерами: «диктовка во время подтверждения/отмены»
 * (решение держит блокировку, дописывание читает старый текст) и «подтверждение/
 * отмена во время диктовки» (дописывание прочитало текст и ждёт перед update,
 * решение успевает закоммититься).
 */
function describeLive(name: string, body: () => void): void {
  if (LIVE_DATABASE_URL === undefined) {
    describe.skip(`${name} — пропущено: TEST_DATABASE_URL не задан`, body);
    return;
  }
  describe(name, body);
}

const CHAPTER_TEXT = ["Первый абзац.", "Второй абзац."].join("\n\n");
const AFTER_DELETE = "Первый абзац.";
const FRAGMENT = "Новый фрагмент диктовки.";

function modelPlan(operations: EditOperation[], summary = "План правки"): EditPlan {
  return { summary, operations, previewText: "", baseHash: "model-hash" };
}

function plannerFor(operations: EditOperation[]) {
  return createFakeLlm(
    async (text) => text,
    async () => modelPlan(operations),
  );
}

interface LiveEnvironment {
  pool: Pool;
  repositories: Repositories;
  services: TestServices;
  close(): Promise<void>;
}

async function openLiveEnvironment(url: string): Promise<LiveEnvironment> {
  const ssl = loadConfig({ DATABASE_SSL: process.env["DATABASE_SSL"] }).databaseSsl;
  const pool = createPool({ url, ssl });
  await runMigrations(pool);
  const repositories = createRepositories(pool);
  const transactions = createTransactionRunner(pool);
  const services: TestServices = {
    repositories,
    transactions,
    authors: createAuthorService(repositories.authors),
    books: createBookService({ books: repositories.books, transactions }),
    chapters: createChapterService({
      books: repositories.books,
      chapters: repositories.chapters,
      transactions,
    }),
  };
  return { pool, repositories, services, close: () => closePool(pool) };
}

async function seed(
  live: LiveEnvironment,
  telegramId: number,
): Promise<{ author: Author; chapter: Chapter }> {
  const author = await createAuthor(live.services, telegramId);
  await live.services.books.createBook(author.id, "Роман");
  const added = await live.services.chapters.addChapter(author.id, { title: "Глава 1" });
  if (added.kind !== "created") {
    throw new Error(`глава не создана: ${added.kind}`);
  }
  await live.repositories.chapters.appendText(author.id, added.chapter.id, CHAPTER_TEXT);
  return { author, chapter: added.chapter };
}

function editService(live: LiveEnvironment, chapters?: ChapterService): EditService {
  return createTestEditService({
    app: live.services,
    messaging: createFakeMessagingPort(),
    logger: createSilentLogger(),
    ...(chapters === undefined ? {} : { chapters }),
    llm: plannerFor([{ type: "delete_last" }]),
  }).service;
}

async function propose(edits: EditService, author: Author): Promise<string> {
  const result = await edits.handleTextInstruction(author, "удали последнее");
  if (result.kind !== "proposed") {
    throw new Error(`план не построен: ${result.kind}`);
  }
  return result.editId;
}

async function storedText(
  live: LiveEnvironment,
  author: Author,
  chapter: Chapter,
): Promise<string> {
  const row = await live.repositories.chapters.findById(author.id, chapter.id);
  if (row === null) {
    throw new Error("глава исчезла");
  }
  return row.text;
}

/** Дописывание через репозиторий с барьером вокруг CAS-update. */
function gatedChapters(
  live: LiveEnvironment,
  gate: AppendGate,
): ChapterService {
  return createChapterService({
    books: live.repositories.books,
    chapters: createChapterRepository(withAppendGate(live.pool, gate)),
    transactions: live.services.transactions,
  });
}

interface AppendGate {
  /** Дописывание прочитало главу и готово писать. */
  onReady?: () => void;
  /** Ждать перед самим update; разрешает тест. */
  beforeUpdate?: () => Promise<void>;
}

function withAppendGate(pool: Queryable, gate: AppendGate): Queryable {
  return {
    async query<Row extends QueryRow = QueryRow>(
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Row[] }> {
      if (isAppendUpdate(text)) {
        gate.onReady?.();
        if (gate.beforeUpdate !== undefined) {
          await gate.beforeUpdate();
        }
      }
      return pool.query<Row>(text, values);
    },
  };
}

/** Update дописывания: `update chapters set text = …` (гейт только у append-репозитория). */
function isAppendUpdate(text: string): boolean {
  return text.includes("update chapters") && text.includes("set text = $1");
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describeLive("дописывание главы на живом Postgres (opt-in TEST_DATABASE_URL)", () => {
  it(
    "диктовка во время подтверждения и подтверждение во время диктовки сохраняют правку и фрагмент",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        // Порядок 1: подтверждение уже держит блокировку главы, дописывание
        // читает старый текст, ждёт блокировку и после commit перечитывает главу.
        const first = await seed(live, Date.now());
        const editedText = `${AFTER_DELETE}\n\n${FRAGMENT}`;
        const appendReady = deferred();
        const confirmLocked = deferred();
        const confirmChapters: ChapterService = {
          ...live.services.chapters,
          async replaceTextIfCurrent(ownerId, chapterId, expectedText, nextText, executor) {
            confirmLocked.resolve();
            await appendReady.promise;
            return live.services.chapters.replaceTextIfCurrent(
              ownerId,
              chapterId,
              expectedText,
              nextText,
              executor,
            );
          },
        };
        const confirmEdits = editService(live, confirmChapters);
        const firstEditId = await propose(confirmEdits, first.author);

        const confirmPromise = confirmEdits.confirm(first.author.id, firstEditId);
        await confirmLocked.promise;
        const appendChapters = gatedChapters(live, { onReady: () => appendReady.resolve() });
        const appendPromise = appendChapters.appendToChapter(
          first.author.id,
          first.chapter.id,
          FRAGMENT,
        );
        const [confirmed, appended] = await Promise.all([confirmPromise, appendPromise]);

        expect(confirmed.kind).toBe("applied");
        expect(appended.text).toBe(editedText);
        expect(await storedText(live, first.author, first.chapter)).toBe(editedText);

        // Порядок 2: дописывание прочитало текст и ждёт перед update, правка
        // успевает примениться и закоммититься; CAS не затирает её.
        const second = await seed(live, Date.now() + 1);
        const plainEdits = editService(live);
        const secondEditId = await propose(plainEdits, second.author);
        const secondAppendReady = deferred();
        const releaseAppend = deferred();
        const pausedAppend = gatedChapters(live, {
          onReady: () => secondAppendReady.resolve(),
          beforeUpdate: () => releaseAppend.promise,
        });
        const secondAppendPromise = pausedAppend.appendToChapter(
          second.author.id,
          second.chapter.id,
          FRAGMENT,
        );
        await secondAppendReady.promise;
        const secondConfirmed = await plainEdits.confirm(second.author.id, secondEditId);
        expect(secondConfirmed.kind).toBe("applied");
        releaseAppend.resolve();
        const secondAppended = await secondAppendPromise;

        expect(secondAppended.text).toBe(editedText);
        expect(await storedText(live, second.author, second.chapter)).toBe(editedText);
      } finally {
        await live.close();
      }
    },
    180_000,
  );

  it(
    "диктовка во время отмены и отмена во время диктовки сохраняют восстановленный текст и фрагмент",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const restoredText = `${CHAPTER_TEXT}\n\n${FRAGMENT}`;

        // Порядок 1: отмена держит блокировку главы и восстанавливает текст,
        // дописывание ждёт и затем дописывает фрагмент к восстановленному.
        const first = await seed(live, Date.now() + 2);
        const firstEdits = editService(live);
        const firstEditId = await propose(firstEdits, first.author);
        expect((await firstEdits.confirm(first.author.id, firstEditId)).kind).toBe("applied");
        expect(await storedText(live, first.author, first.chapter)).toBe(AFTER_DELETE);

        const appendReady = deferred();
        const undoLocked = deferred();
        const undoChapters: ChapterService = {
          ...live.services.chapters,
          async replaceTextIfCurrent(ownerId, chapterId, expectedText, nextText, executor) {
            undoLocked.resolve();
            await appendReady.promise;
            return live.services.chapters.replaceTextIfCurrent(
              ownerId,
              chapterId,
              expectedText,
              nextText,
              executor,
            );
          },
        };
        const undoEdits = editService(live, undoChapters);
        const undoPromise = undoEdits.undo(first.author.id);
        await undoLocked.promise;
        const appendChapters = gatedChapters(live, { onReady: () => appendReady.resolve() });
        const appendPromise = appendChapters.appendToChapter(
          first.author.id,
          first.chapter.id,
          FRAGMENT,
        );
        const [undone, appended] = await Promise.all([undoPromise, appendPromise]);

        expect(undone.kind).toBe("undone");
        expect(appended.text).toBe(restoredText);
        expect(await storedText(live, first.author, first.chapter)).toBe(restoredText);

        // Порядок 2: дописывание прочитало текст правки и ждёт перед update,
        // отмена успевает восстановить исходный текст; CAS не затирает его.
        const second = await seed(live, Date.now() + 3);
        const secondEdits = editService(live);
        const secondEditId = await propose(secondEdits, second.author);
        expect((await secondEdits.confirm(second.author.id, secondEditId)).kind).toBe("applied");
        expect(await storedText(live, second.author, second.chapter)).toBe(AFTER_DELETE);

        const secondAppendReady = deferred();
        const releaseAppend = deferred();
        const pausedAppend = gatedChapters(live, {
          onReady: () => secondAppendReady.resolve(),
          beforeUpdate: () => releaseAppend.promise,
        });
        const secondAppendPromise = pausedAppend.appendToChapter(
          second.author.id,
          second.chapter.id,
          FRAGMENT,
        );
        await secondAppendReady.promise;
        const secondUndone = await secondEdits.undo(second.author.id);
        expect(secondUndone.kind).toBe("undone");
        releaseAppend.resolve();
        const secondAppended = await secondAppendPromise;

        expect(secondAppended.text).toBe(restoredText);
        expect(await storedText(live, second.author, second.chapter)).toBe(restoredText);
      } finally {
        await live.close();
      }
    },
    180_000,
  );
});
