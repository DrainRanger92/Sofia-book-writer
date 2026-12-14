import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { EditOperation, EditPlan } from "../src/domain/types.js";
import { loadConfig } from "../src/config.js";
import { closePool, createPool } from "../src/db/pool.js";
import { runMigrations } from "../src/db/migrator.js";
import { createRepositories } from "../src/db/repositories/index.js";
import { createTransactionRunner } from "../src/db/transaction.js";
import type { ChapterService } from "../src/services/chapters.js";
import { createAuthorService } from "../src/services/authors.js";
import { createBookService } from "../src/services/books.js";
import { createChapterService } from "../src/services/chapters.js";
import { createAuthor } from "./helpers/services.js";
import type { TestServices } from "./helpers/services.js";
import { createTestEditService } from "./helpers/edits.js";
import { createFakeLlm } from "./helpers/dictation.js";
import { createFakeMessagingPort, createSilentLogger } from "./helpers/messaging.js";

const LIVE_DATABASE_URL = process.env["TEST_DATABASE_URL"];

/**
 * Opt-in проверка настоящих транзакций и блокировки главы: без
 * `TEST_DATABASE_URL` блок пропускается, поэтому `npm test` не требует базы.
 * Здесь проверяется то, чего `pg-mem` не умеет: откат при ошибке и
 * `select ... for update` под конкурентным нажатием.
 */
const describeLive = LIVE_DATABASE_URL === undefined ? describe.skip : describe;

const CHAPTER_TEXT = ["Первый абзац.", "Второй абзац.", "Третий абзац."].join("\n\n");
const AFTER_DELETE = ["Первый абзац.", "Второй абзац."].join("\n\n");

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
  return { pool, services, close: () => closePool(pool) };
}

describeLive("транзакции правок на живом Postgres (opt-in TEST_DATABASE_URL)", () => {
  async function seed(services: TestServices, telegramId: number) {
    const author = await createAuthor(services, telegramId);
    await services.books.createBook(author.id, "Роман");
    const added = await services.chapters.addChapter(author.id, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    await services.repositories.chapters.appendText(author.id, added.chapter.id, CHAPTER_TEXT);
    const chapter = await services.chapters.getActiveChapter(author.id);
    if (chapter === null) {
      throw new Error("активная глава не найдена");
    }
    return { author, chapter };
  }

  it(
    "конкурентное подтверждение применяет правку один раз, откат возвращает статус",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, chapter } = await seed(live.services, Date.now());
        const edits = createTestEditService({
          app: live.services,
          messaging: createFakeMessagingPort(),
          logger: createSilentLogger(),
          llm: plannerFor([{ type: "delete_last" }]),
        }).service;

        const proposed = await edits.handleTextInstruction(author, "удали последнее");
        if (proposed.kind !== "proposed") {
          throw new Error(`план не построен: ${proposed.kind}`);
        }

        // Два нажатия «Подтвердить» одновременно: транзакция с блокировкой
        // главы пропускает только одно, второе видит статус applied.
        const results = await Promise.all([
          edits.confirm(author.id, proposed.editId),
          edits.confirm(author.id, proposed.editId),
        ]);
        expect(results.filter((result) => result.kind === "applied")).toHaveLength(1);
        expect(results.filter((result) => result.kind === "already-decided")).toHaveLength(1);

        const text = await live.services.repositories.chapters.findById(author.id, chapter.id);
        expect(text?.text).toBe(AFTER_DELETE);

        // Ошибка внутри транзакции: статус правки откатывается, текст прежний.
        const broken: ChapterService = {
          ...live.services.chapters,
          async replaceTextIfCurrent() {
            throw new Error("db-error");
          },
        };
        const second = createTestEditService({
          app: live.services,
          messaging: createFakeMessagingPort(),
          logger: createSilentLogger(),
          chapters: broken,
          llm: plannerFor([{ type: "delete_last" }]),
        }).service;
        const rejectedProposal = await second.handleTextInstruction(author, "удали ещё");
        if (rejectedProposal.kind !== "proposed") {
          throw new Error("второй план не построен");
        }
        await expect(second.confirm(author.id, rejectedProposal.editId)).rejects.toThrow(
          "db-error",
        );

        const status = await live.pool.query<{ status: string }>(
          "select status from edits where id = $1",
          [rejectedProposal.editId],
        );
        expect(status.rows[0]?.status).toBe("proposed");
        const unchanged = await live.services.repositories.chapters.findById(
          author.id,
          chapter.id,
        );
        expect(unchanged?.text).toBe(AFTER_DELETE);
      } finally {
        await live.close();
      }
    },
    180_000,
  );

  it(
    "применение, отказ и отмена на живом Postgres: статусы, CAS и откат",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, chapter } = await seed(live.services, Date.now() + 1);
        const edits = createTestEditService({
          app: live.services,
          messaging: createFakeMessagingPort(),
          logger: createSilentLogger(),
          llm: plannerFor([{ type: "delete_last" }]),
        }).service;

        async function propose(instruction: string) {
          const proposed = await edits.handleTextInstruction(author, instruction);
          if (proposed.kind !== "proposed") {
            throw new Error(`план не построен: ${proposed.kind}`);
          }
          return proposed.editId;
        }

        async function chapterText(): Promise<string> {
          const row = await live.services.repositories.chapters.findById(
            author.id,
            chapter.id,
          );
          return row?.text ?? "";
        }

        // Применение: текст меняется одной транзакцией, ответ несёт главу.
        const firstId = await propose("удали последнее");
        const applied = await edits.confirm(author.id, firstId);
        expect(applied.kind).toBe("applied");
        if (applied.kind !== "applied") {
          throw new Error("правка не применена");
        }
        expect(applied.chapter.id).toBe(chapter.id);
        expect(applied.chapter.text).toBe(AFTER_DELETE);
        expect(await chapterText()).toBe(AFTER_DELETE);

        // Отказ: текст не меняется, повтор не перезаписывает решение.
        const secondId = await propose("удали последнее ещё раз");
        expect(await edits.reject(author.id, secondId)).toEqual({ kind: "rejected" });
        expect(await chapterText()).toBe(AFTER_DELETE);
        expect(await edits.reject(author.id, secondId)).toEqual({
          kind: "already-decided",
          status: "rejected",
        });

        // Отмена: before_text восстанавливается, повтор говорит «нечего».
        const undone = await edits.undo(author.id);
        expect(undone.kind).toBe("undone");
        if (undone.kind !== "undone") {
          throw new Error("правка не отменена");
        }
        expect(undone.chapter.text).toBe(CHAPTER_TEXT);
        expect(await chapterText()).toBe(CHAPTER_TEXT);
        expect(await edits.undo(author.id)).toEqual({ kind: "nothing-to-undo" });

        // Изменённая после правки глава: CAS не даёт потерять новый текст.
        const thirdId = await propose("удали последнее");
        expect((await edits.confirm(author.id, thirdId)).kind).toBe("applied");
        await live.services.chapters.appendToChapter(author.id, chapter.id, "Диктовка.");
        const changed = `${AFTER_DELETE}\n\nДиктовка.`;
        expect(await edits.undo(author.id)).toEqual({ kind: "chapter-changed" });
        expect(await chapterText()).toBe(changed);

        // Ошибка БД внутри отмены: транзакция откатывается, правка остаётся
        // применённой, новый текст не теряется.
        const fourthId = await propose("удали последнее");
        expect((await edits.confirm(author.id, fourthId)).kind).toBe("applied");
        expect(await chapterText()).toBe(AFTER_DELETE);
        const broken: ChapterService = {
          ...live.services.chapters,
          async replaceTextIfCurrent() {
            throw new Error("db-error");
          },
        };
        const brokenEdits = createTestEditService({
          app: live.services,
          messaging: createFakeMessagingPort(),
          logger: createSilentLogger(),
          chapters: broken,
          llm: plannerFor([{ type: "delete_last" }]),
        }).service;
        await expect(brokenEdits.undo(author.id)).rejects.toThrow("db-error");
        const status = await live.pool.query<{ status: string }>(
          "select status from edits where id = $1",
          [fourthId],
        );
        expect(status.rows[0]?.status).toBe("applied");
        expect(await chapterText()).toBe(AFTER_DELETE);

        // Две отмены одновременно: блокировка главы пропускает одну.
        const undoResults = await Promise.all([
          edits.undo(author.id),
          edits.undo(author.id),
        ]);
        expect(undoResults.filter((result) => result.kind === "undone")).toHaveLength(1);
        expect(
          undoResults.filter((result) => result.kind === "nothing-to-undo"),
        ).toHaveLength(1);
      } finally {
        await live.close();
      }
    },
    180_000,
  );
});
