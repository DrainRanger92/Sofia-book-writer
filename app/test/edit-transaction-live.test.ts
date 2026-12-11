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
  const services: TestServices = {
    repositories,
    transactions: createTransactionRunner(pool),
    authors: createAuthorService(repositories.authors),
    books: createBookService(repositories.books),
    chapters: createChapterService({
      books: repositories.books,
      chapters: repositories.chapters,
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
});
