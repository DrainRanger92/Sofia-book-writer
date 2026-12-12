/**
 * Схема БД как часть аудита изоляции по владельцу (T-015, specs/002-mvp/plan.md §4).
 *
 * Тест применяет настоящую миграцию `001_init.sql` на `pg-mem` (живой Postgres и
 * сеть не нужны) и проверяет то, на чём держится изоляция данных:
 * - `books.owner_id` объявлен `NOT NULL` — книга без владельца невозможна;
 * - владельческие колонки обязательны, а необязательные (активные настройки,
 *   `audio_file_id`) допускают `NULL` — как в плане;
 * - внешние ключи реально проверяются: строка с несуществующим владельцем,
 *   книгой, главой или автором не вставляется;
 * - каскады соответствуют плану: удаление автора уносит его данные, удаление
 *   книги — главы, удаление главы — фрагменты и правки, а активные настройки
 *   сбрасываются в `NULL`, а не оставляют висячую ссылку;
 * - каскад одного автора не переносит и не удаляет данные второго.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrator.js";
import { createTestDatabase, type TestDatabase } from "./helpers/pg-mem.js";

interface Graph {
  authorId: string;
  bookId: string;
  chapterId: string;
  audioFileId: string;
  fragmentId: string;
  editId: string;
  pendingId: string;
  runId: string;
}

interface ColumnInfo {
  table_name: string;
  column_name: string;
  is_nullable: string;
}

describe("схема БД: владелец, внешние ключи и каскады (T-015)", () => {
  let database: TestDatabase;

  beforeEach(async () => {
    database = createTestDatabase();
    await runMigrations(database.pool);
  });

  afterEach(async () => {
    await database.close();
  });

  async function exec(sql: string, params: unknown[] = []): Promise<void> {
    await database.pool.query(sql, params);
  }

  async function count(where: string, params: unknown[], table: string): Promise<number> {
    const result = await database.pool.query<{ n: number | string }>(
      `select count(*)::int as n from ${table} where ${where}`,
      params,
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /** Полный граф данных автора: книга, глава, аудио, фрагмент, правка, pending. */
  async function seedGraph(telegramId: number): Promise<Graph> {
    const graph: Graph = {
      authorId: randomUUID(),
      bookId: randomUUID(),
      chapterId: randomUUID(),
      audioFileId: randomUUID(),
      fragmentId: randomUUID(),
      editId: randomUUID(),
      pendingId: randomUUID(),
      runId: randomUUID(),
    };
    await exec("insert into authors (id, telegram_id) values ($1, $2)", [
      graph.authorId,
      telegramId,
    ]);
    await exec("insert into books (id, owner_id, title) values ($1, $2, $3)", [
      graph.bookId,
      graph.authorId,
      "Книга автора",
    ]);
    await exec(
      "insert into chapters (id, book_id, title, position, text) values ($1, $2, $3, 0, $4)",
      [graph.chapterId, graph.bookId, "Глава", "Текст главы."],
    );
    await exec("insert into author_settings (author_id, active_book_id) values ($1, $2)", [
      graph.authorId,
      graph.bookId,
    ]);
    await exec("insert into book_settings (book_id, active_chapter_id) values ($1, $2)", [
      graph.bookId,
      graph.chapterId,
    ]);
    await exec(
      `insert into audio_files (id, author_id, path, duration_sec, expires_at)
       values ($1, $2, $3, 20, now())`,
      [graph.audioFileId, graph.authorId, "/memory/audio/test.ogg"],
    );
    await exec(
      `insert into fragments (id, chapter_id, source, text, audio_file_id)
       values ($1, $2, 'voice', $3, $4)`,
      [graph.fragmentId, graph.chapterId, "Фрагмент.", graph.audioFileId],
    );
    await exec(
      `insert into edits
         (id, chapter_id, author_id, instruction, plan, status, before_text, base_hash)
       values ($1, $2, $3, $4, $5::jsonb, 'applied', $6, $7)`,
      [
        graph.editId,
        graph.chapterId,
        graph.authorId,
        "Сократи абзац",
        "{}",
        "Текст главы.",
        "0".repeat(64),
      ],
    );
    await exec(
      `insert into pending_dictations (id, author_id, text, expires_at)
       values ($1, $2, $3, now())`,
      [graph.pendingId, graph.authorId, "Отложенный текст."],
    );
    await exec(
      `insert into dictation_runs (id, author_id, audio_file_id, total_ms, status)
       values ($1, $2, $3, 30, 'ok')`,
      [graph.runId, graph.authorId, graph.audioFileId],
    );
    return graph;
  }

  it("books.owner_id объявлен NOT NULL, остальные владельческие колонки обязательны", async () => {
    const result = await database.pool.query<ColumnInfo>(
      `select table_name, column_name, is_nullable
       from information_schema.columns
       where table_schema = 'public'`,
    );
    const nullability = new Map(
      result.rows.map((column) => [
        `${column.table_name}.${column.column_name}`,
        column.is_nullable,
      ]),
    );

    // Владелец книги — единственный источник владельца ветки данных.
    expect(nullability.get("books.owner_id")).toBe("NO");
    for (const column of [
      "chapters.book_id",
      "author_settings.author_id",
      "book_settings.book_id",
      "fragments.chapter_id",
      "audio_files.author_id",
      "edits.chapter_id",
      "edits.author_id",
      "pending_dictations.author_id",
      "dictation_runs.author_id",
      "api_requests.author_id",
    ]) {
      expect(nullability.get(column), column).toBe("NO");
    }
  });

  it("необязательные по плану ссылки допускают NULL", async () => {
    // `information_schema` в pg-mem ненадёжен для NULL-able колонок с внешним
    // ключом, поэтому необязательность проверяется вставкой без значения.
    const graph = await seedGraph(1_500_401);
    await exec("delete from author_settings where author_id = $1", [graph.authorId]);
    await exec("delete from book_settings where book_id = $1", [graph.bookId]);

    await exec("insert into author_settings (author_id, active_book_id) values ($1, null)", [
      graph.authorId,
    ]);
    await exec("insert into book_settings (book_id, active_chapter_id) values ($1, null)", [
      graph.bookId,
    ]);
    await exec(
      `insert into fragments (id, chapter_id, source, text, audio_file_id)
       values ($1, $2, 'text', 'Без аудио.', null)`,
      [randomUUID(), graph.chapterId],
    );
    await exec(
      `insert into dictation_runs (id, author_id, audio_file_id, total_ms, status)
       values ($1, $2, null, 5, 'ok')`,
      [randomUUID(), graph.authorId],
    );

    expect(
      await count(
        "author_id = $1 and active_book_id is null",
        [graph.authorId],
        "author_settings",
      ),
    ).toBe(1);
    expect(
      await count(
        "book_id = $1 and active_chapter_id is null",
        [graph.bookId],
        "book_settings",
      ),
    ).toBe(1);
    expect(
      await count("chapter_id = $1 and audio_file_id is null", [graph.chapterId], "fragments"),
    ).toBe(1);
    expect(
      await count(
        "author_id = $1 and audio_file_id is null",
        [graph.authorId],
        "dictation_runs",
      ),
    ).toBe(1);
  });

  it("книга без владельца и с несуществующим владельцем не создаётся", async () => {
    await expect(
      exec("insert into books (id, owner_id, title) values ($1, null, 'Без владельца')", [
        randomUUID(),
      ]),
    ).rejects.toThrow();

    await expect(
      exec("insert into books (id, owner_id, title) values ($1, $2, 'Чужой владелец')", [
        randomUUID(),
        randomUUID(),
      ]),
    ).rejects.toThrow();
  });

  it("внешние ключи проверяются для всех владельческих связей", async () => {
    const violations: { name: string; sql: string; params: unknown[] }[] = [
      {
        name: "chapters.book_id → books",
        sql: "insert into chapters (id, book_id, title, position) values ($1, $2, 'x', 0)",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "author_settings.author_id → authors",
        sql: "insert into author_settings (author_id, active_book_id) values ($1, $2)",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "author_settings.active_book_id → books",
        sql: "insert into author_settings (author_id, active_book_id) values ($1, $2)",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "book_settings.book_id → books",
        sql: "insert into book_settings (book_id, active_chapter_id) values ($1, $2)",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "book_settings.active_chapter_id → chapters",
        sql: "insert into book_settings (book_id, active_chapter_id) values ($1, $2)",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "fragments.chapter_id → chapters",
        sql: "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'text', 't')",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "audio_files.author_id → authors",
        sql: `insert into audio_files (id, author_id, path, duration_sec, expires_at)
              values ($1, $2, '/p', 20, now())`,
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "edits.chapter_id → chapters",
        sql: `insert into edits
                (id, chapter_id, author_id, instruction, plan, status, before_text, base_hash)
              values ($1, $2, $3, 'i', '{}'::jsonb, 'proposed', 't', 'h')`,
        params: [randomUUID(), randomUUID(), randomUUID()],
      },
      {
        name: "pending_dictations.author_id → authors",
        sql: "insert into pending_dictations (id, author_id, text, expires_at) values ($1, $2, 't', now())",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "dictation_runs.author_id → authors",
        sql: "insert into dictation_runs (id, author_id, total_ms, status) values ($1, $2, 1, 'ok')",
        params: [randomUUID(), randomUUID()],
      },
      {
        name: "api_requests.author_id → authors",
        sql: `insert into api_requests (author_id, request_id, route, expires_at)
              values ($1, $2, '/api/books', now())`,
        params: [randomUUID(), randomUUID()],
      },
    ];

    for (const violation of violations) {
      await expect(exec(violation.sql, violation.params), violation.name).rejects.toThrow();
    }
  });

  it("удаление автора каскадно уносит его данные и не трогает второго автора", async () => {
    const first = await seedGraph(1_500_101);
    const second = await seedGraph(1_500_102);

    await exec("delete from authors where id = $1", [first.authorId]);

    // Ветка удалённого автора пуста на всех уровнях каскада.
    expect(await count("owner_id = $1", [first.authorId], "books")).toBe(0);
    expect(await count("book_id = $1", [first.bookId], "chapters")).toBe(0);
    expect(await count("chapter_id = $1", [first.chapterId], "fragments")).toBe(0);
    expect(await count("chapter_id = $1", [first.chapterId], "edits")).toBe(0);
    expect(await count("author_id = $1", [first.authorId], "audio_files")).toBe(0);
    expect(await count("author_id = $1", [first.authorId], "pending_dictations")).toBe(0);
    expect(await count("author_id = $1", [first.authorId], "dictation_runs")).toBe(0);
    expect(await count("author_id = $1", [first.authorId], "author_settings")).toBe(0);
    expect(await count("book_id = $1", [first.bookId], "book_settings")).toBe(0);

    // Данные второго автора каскад не задел.
    expect(await count("owner_id = $1", [second.authorId], "books")).toBe(1);
    expect(await count("book_id = $1", [second.bookId], "chapters")).toBe(1);
    expect(await count("chapter_id = $1", [second.chapterId], "fragments")).toBe(1);
    expect(await count("chapter_id = $1", [second.chapterId], "edits")).toBe(1);
    expect(await count("author_id = $1", [second.authorId], "audio_files")).toBe(1);
    expect(await count("author_id = $1", [second.authorId], "pending_dictations")).toBe(1);
    expect(await count("author_id = $1", [second.authorId], "dictation_runs")).toBe(1);
  });

  it("удаление книги уносит главы и настройки и сбрасывает активную книгу автора", async () => {
    const graph = await seedGraph(1_500_201);

    await exec("delete from books where id = $1", [graph.bookId]);

    expect(await count("book_id = $1", [graph.bookId], "chapters")).toBe(0);
    expect(await count("book_id = $1", [graph.bookId], "book_settings")).toBe(0);
    expect(
      await count("author_id = $1 and active_book_id is null", [graph.authorId], "author_settings"),
    ).toBe(1);
    // Аудио, pending и метрики принадлежат автору и остаются до своего TTL.
    expect(await count("author_id = $1", [graph.authorId], "audio_files")).toBe(1);
    expect(await count("author_id = $1", [graph.authorId], "pending_dictations")).toBe(1);
    expect(await count("author_id = $1", [graph.authorId], "dictation_runs")).toBe(1);
  });

  it("удаление главы уносит фрагменты и правки и сбрасывает активную главу", async () => {
    const graph = await seedGraph(1_500_301);

    await exec("delete from chapters where id = $1", [graph.chapterId]);

    expect(await count("chapter_id = $1", [graph.chapterId], "fragments")).toBe(0);
    expect(await count("chapter_id = $1", [graph.chapterId], "edits")).toBe(0);
    expect(
      await count(
        "book_id = $1 and active_chapter_id is null",
        [graph.bookId],
        "book_settings",
      ),
    ).toBe(1);
  });
});
