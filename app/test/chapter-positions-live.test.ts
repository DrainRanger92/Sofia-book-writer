/**
 * Opt-in проверка на живом Postgres: уникальные позиции глав и атомарные
 * `createBook`/`addChapter` (T-033). Без `TEST_DATABASE_URL` блок пропускается,
 * поэтому `npm test` не требует базы и сети.
 *
 * `pg-mem` выполняет запросы последовательно, его `select ... for update` не
 * блокирует строку, а `rollback` не откатывает изменения (скил
 * `pg-mem-testing`, ADR-011). Поэтому на `pg-mem` доказаны только форма
 * запросов, повтор при занятой позиции и отсутствие дублей
 * (`test/chapter-positions.test.ts`). Здесь проверяется то, чего `pg-mem` не
 * умеет: настоящая блокировка строки книги, параллельные `createBook`/
 * `addChapter`/`moveChapter` и откат первой записи при сбое второй.
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  defaultMigrationsDir,
  MigrationError,
  runMigrations,
} from "../src/db/migrator.js";
import { closePool, createPool } from "../src/db/pool.js";
import { createRepositories, type Repositories } from "../src/db/repositories/index.js";
import { createTransactionRunner } from "../src/db/transaction.js";
import type { BookRepository, ChapterRepository } from "../src/ports/repositories.js";
import type { Author } from "../src/domain/types.js";
import { createAuthorService } from "../src/services/authors.js";
import { createBookService } from "../src/services/books.js";
import { createChapterService } from "../src/services/chapters.js";
import { createAuthor, type TestServices } from "./helpers/services.js";

const LIVE_DATABASE_URL = process.env["TEST_DATABASE_URL"];

/**
 * Причина пропуска видна в выводе Vitest: без переменной тест не молчит.
 */
const SKIP_REASON =
  "пропущено: TEST_DATABASE_URL не задан (нужен живой Postgres для for update и rollback)";

function describeLive(name: string, body: () => void): void {
  if (LIVE_DATABASE_URL === undefined) {
    describe.skip(`${name} — ${SKIP_REASON}`, body);
    return;
  }
  describe(name, body);
}

interface LiveEnvironment {
  pool: Pool;
  repositories: Repositories;
  services: TestServices;
  close(): Promise<void>;
}

let telegramSeq = 0;

/** Уникальный telegram id в пределах базы: live-тесты её не очищают. */
function nextTelegramId(): number {
  telegramSeq += 1;
  return Date.now() * 10 + (telegramSeq % 10) + 7_000_000_000_000;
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
  title = "Роман",
): Promise<{ author: Author; bookId: string }> {
  const author = await createAuthor(live.services, nextTelegramId());
  const book = await live.services.books.createBook(author.id, title);
  return { author, bookId: book.id };
}

async function positionsOf(live: LiveEnvironment, bookId: string): Promise<number[]> {
  const rows = await live.pool.query<{ position: number }>(
    "select position from chapters where book_id = $1 order by position",
    [bookId],
  );
  return rows.rows.map((row) => Number(row.position));
}

async function chapterIdsOf(live: LiveEnvironment, bookId: string): Promise<string[]> {
  const rows = await live.pool.query<{ id: string }>(
    "select id from chapters where book_id = $1 order by position",
    [bookId],
  );
  return rows.rows.map((row) => row.id);
}

function delay(ms: number): Promise<string> {
  return new Promise((resolve) => {
    setTimeout(() => resolve("waiting"), ms);
  });
}

describeLive("позиции глав на живом Postgres (opt-in TEST_DATABASE_URL)", () => {
  it(
    "параллельные addChapter дают уникальные и непрерывные позиции, дубль отклоняет схема",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, bookId } = await seed(live, "Параллельные главы");
        const titles = ["Первая", "Вторая", "Третья", "Четвёртая", "Пятая"];

        const results = await Promise.all(
          titles.map((title) => live.services.chapters.addChapter(author.id, { title, bookId })),
        );

        expect(results.map((result) => result.kind)).toEqual(titles.map(() => "created"));
        expect(await positionsOf(live, bookId)).toEqual([0, 1, 2, 3, 4]);

        const duplicated = await live.pool.query<{ n: number }>(
          `select count(*)::int as n from (
             select position from chapters where book_id = $1
             group by position having count(*) > 1
           ) duplicated`,
          [bookId],
        );
        expect(duplicated.rows[0]?.n).toBe(0);

        // Уникальный индекс миграции 004 действует и на живой базе.
        await expect(
          live.pool.query(
            `insert into chapters (id, book_id, title, position)
             values ($1, $2, 'Дубль', 0)`,
            [randomUUID(), bookId],
          ),
        ).rejects.toThrow();
      } finally {
        await live.close();
      }
    },
  );

  it(
    "select ... for update по строке книги действительно ждёт блокировку",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, bookId } = await seed(live, "Блокировка книги");
        const blocker = await live.pool.connect();
        try {
          await blocker.query("begin");
          await blocker.query("select 1 from books where id = $1 for update", [bookId]);

          // Добавление обязано ждать освобождения строки книги, а не вставить
          // главу параллельно с нашей транзакцией.
          const pending = live.services.chapters.addChapter(author.id, {
            title: "Ждёт блокировку",
            bookId,
          });
          await expect(Promise.race([pending.then(() => "done"), delay(500)])).resolves.toBe(
            "waiting",
          );

          await blocker.query("commit");
          const created = await pending;
          expect(created.kind).toBe("created");
          if (created.kind === "created") {
            expect(created.chapter.position).toBe(0);
          }
        } finally {
          blocker.release();
        }
      } finally {
        await live.close();
      }
    },
  );

  it(
    "параллельные createBook создают все книги и одну активную без потери записей",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const author = await createAuthor(live.services, nextTelegramId());
        const titles = ["Книга А", "Книга Б", "Книга В"];

        const created = await Promise.all(
          titles.map((title) => live.services.books.createBook(author.id, title)),
        );

        expect(created.map((book) => book.title).sort()).toEqual([...titles].sort());
        const list = await live.services.books.listBooks(author.id);
        expect(list.books.map((book) => book.id).sort()).toEqual(
          created.map((book) => book.id).sort(),
        );
        // Активная книга ровно одна и это одна из созданных.
        expect(created.map((book) => book.id)).toContain(list.activeBookId);
      } finally {
        await live.close();
      }
    },
  );

  it(
    "параллельные moveChapter сохраняют порядок 0…N-1 без дублей и пропусков",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, bookId } = await seed(live, "Перестановки");
        for (const title of ["Первая", "Вторая", "Третья", "Четвёртая", "Пятая"]) {
          const added = await live.services.chapters.addChapter(author.id, { title, bookId });
          expect(added.kind).toBe("created");
        }
        const chapters = await chapterIdsOf(live, bookId);
        const [first, second, third, fourth, fifth] = chapters;
        if (
          first === undefined ||
          second === undefined ||
          third === undefined ||
          fourth === undefined ||
          fifth === undefined
        ) {
          throw new Error("главы не созданы");
        }

        // Параллельные перестановки разных глав: блокировка книги выстраивает
        // их в очередь, поэтому ни одна не падает на промежуточном шаге.
        await Promise.all([
          live.services.chapters.moveChapter(author.id, fifth, "up"),
          live.services.chapters.moveChapter(author.id, third, "down"),
          live.services.chapters.moveChapter(author.id, first, "up"),
          live.services.chapters.moveChapter(author.id, fourth, "up"),
          live.services.chapters.moveChapter(author.id, second, "down"),
        ]);

        expect(await positionsOf(live, bookId)).toEqual([0, 1, 2, 3, 4]);
        const structure = await live.services.chapters.getStructure(author.id, bookId);
        expect(structure?.chapters.map((item) => item.position)).toEqual([0, 1, 2, 3, 4]);
      } finally {
        await live.close();
      }
    },
  );

  it(
    "сбой записи активной главы откатывает созданную главу",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const { author, bookId } = await seed(live, "Откат главы");
        const failing: ChapterRepository = {
          ...live.repositories.chapters,
          async setActiveChapterId() {
            throw new Error("сбой второй записи");
          },
        };
        const chapters = createChapterService({
          books: live.repositories.books,
          chapters: failing,
          transactions: live.services.transactions,
        });

        await expect(
          chapters.addChapter(author.id, { title: "Не останется", bookId }),
        ).rejects.toThrow("сбой второй записи");

        // Настоящий откат: строки главы после сбоя второй записи нет.
        expect(await positionsOf(live, bookId)).toEqual([]);
        const rows = await live.pool.query<{ n: number }>(
          "select count(*)::int as n from chapters where book_id = $1",
          [bookId],
        );
        expect(rows.rows[0]?.n).toBe(0);
      } finally {
        await live.close();
      }
    },
  );

  it(
    "миграция 004: дубли не дают индекс, после нормализации повторный запуск создаёт ограничение",
    async (ctx) => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const ssl = loadConfig({ DATABASE_SSL: process.env["DATABASE_SSL"] }).databaseSsl;
      // Отдельная база: тест проверяет миграцию с нуля и не зависит от данных и
      // версии схемы основной тестовой базы.
      const admin = createPool({ url, ssl });
      const databaseName = `sofia_t033_${Date.now()}`;
      try {
        await admin.query(`create database "${databaseName}"`);
      } catch {
        // Управляемый Postgres может не давать роли права CREATE DATABASE —
        // тогда сценарий остаётся за оператором, а не падает ложно.
        await closePool(admin);
        ctx.skip();
        return;
      }

      const scratchUrl = new URL(url);
      scratchUrl.pathname = `/${databaseName}`;
      const scratch = createPool({ url: scratchUrl.toString(), ssl });
      try {
        // Схема до T-033: только миграции 001…003.
        const prefixDir = await mkdtemp(join(tmpdir(), "sofia-live-prefix-"));
        try {
          for (const filename of [
            "001_init.sql",
            "002_dictation_download_ms.sql",
            "003_api_requests.sql",
          ]) {
            await copyFile(join(defaultMigrationsDir(), filename), join(prefixDir, filename));
          }
          const prefix = await runMigrations(scratch, { migrationsDir: prefixDir });
          expect(prefix.applied).toEqual([
            "001_init",
            "002_dictation_download_ms",
            "003_api_requests",
          ]);
        } finally {
          await rm(prefixDir, { recursive: true, force: true });
        }

        const ownerId = randomUUID();
        const bookId = randomUUID();
        const firstId = randomUUID();
        const secondId = randomUUID();
        await scratch.query("insert into authors (id, telegram_id) values ($1, $2)", [
          ownerId,
          nextTelegramId(),
        ]);
        await scratch.query("insert into books (id, owner_id, title) values ($1, $2, $3)", [
          bookId,
          ownerId,
          "Книга с дублями",
        ]);
        for (const chapterId of [firstId, secondId]) {
          await scratch.query(
            "insert into chapters (id, book_id, title, position) values ($1, $2, 'Глава', 0)",
            [chapterId, bookId],
          );
        }

        // Дубли позиций: миграция падает целиком, версия не пишется, данные целы.
        await expect(runMigrations(scratch)).rejects.toBeInstanceOf(MigrationError);
        const versions = await scratch.query<{ version: string }>(
          "select version from schema_migrations order by version",
        );
        expect(versions.rows.map((row) => row.version)).not.toContain("004_chapter_positions");
        const duplicated = await scratch.query<{ position: number }>(
          "select position from chapters where book_id = $1 order by position",
          [bookId],
        );
        expect(duplicated.rows.map((row) => Number(row.position))).toEqual([0, 0]);

        // Индекса нет: дубль по-прежнему вставляется (данные не «лечатся» вслепую).
        const extraId = randomUUID();
        await scratch.query(
          "insert into chapters (id, book_id, title, position) values ($1, $2, 'Лишняя', 0)",
          [extraId, bookId],
        );

        // Нормализация по плану из deploy/README.md: лишняя строка удалена,
        // позиции переписаны в 0…N-1.
        await scratch.query("delete from chapters where id = $1", [extraId]);
        await scratch.query("update chapters set position = 1 where id = $1", [secondId]);

        const rerun = await runMigrations(scratch);
        expect(rerun.applied).toEqual(["004_chapter_positions"]);
        await expect(
          scratch.query(
            "insert into chapters (id, book_id, title, position) values ($1, $2, 'Дубль', 0)",
            [randomUUID(), bookId],
          ),
        ).rejects.toThrow();
      } finally {
        await closePool(scratch);
        await admin.query(`drop database if exists "${databaseName}"`).catch(() => undefined);
        await closePool(admin);
      }
    },
  );

  it(
    "сбой записи активной книги откатывает созданную книгу",
    async () => {
      const url = LIVE_DATABASE_URL;
      if (url === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const live = await openLiveEnvironment(url);
      try {
        const author = await createAuthor(live.services, nextTelegramId());
        const failing: BookRepository = {
          ...live.repositories.books,
          async setActiveBookId() {
            throw new Error("сбой второй записи");
          },
        };
        const books = createBookService({
          books: failing,
          transactions: live.services.transactions,
        });

        await expect(books.createBook(author.id, "Не останется")).rejects.toThrow(
          "сбой второй записи",
        );

        expect(await live.repositories.books.list(author.id)).toEqual([]);
        expect(await live.repositories.books.getActiveBookId(author.id)).toBeNull();
      } finally {
        await live.close();
      }
    },
  );
});
