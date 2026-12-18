import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultMigrationsDir,
  loadMigrations,
  MigrationError,
  runMigrations,
} from "../src/db/migrator.js";
import { createTestDatabase, type TestDatabase } from "./helpers/pg-mem.js";

const TABLES = [
  "api_requests",
  "audio_files",
  "author_settings",
  "authors",
  "book_settings",
  "books",
  "chapters",
  "dictation_runs",
  "dictation_texts",
  "edits",
  "fragments",
  "pending_dictations",
  "schema_migrations",
] as const;

/** Ожидаемый порядок версий: каталог миграций применяется по возрастанию. */
const MIGRATION_VERSIONS = [
  "001_init",
  "002_dictation_download_ms",
  "003_api_requests",
  "004_chapter_positions",
  "005_dictation_texts",
  "006_dictation_texts_title",
];

/** Миграции, предшествующие отчёту по дублям позиций глав (T-033). */
const PRE_POSITIONS_UNIQUE_VERSIONS = [
  "001_init",
  "002_dictation_download_ms",
  "003_api_requests",
];

/** Уникальный индекс позиции главы в книге из `004_chapter_positions.sql`. */
const CHAPTER_POSITION_INDEX = "chapters_book_position_uidx";

const COLUMNS: Record<(typeof TABLES)[number], string[]> = {
  api_requests: [
    "author_id",
    "request_id",
    "route",
    "status",
    "response",
    "created_at",
    "expires_at",
  ],
  authors: ["id", "telegram_id", "username", "first_name", "created_at", "updated_at"],
  books: ["id", "owner_id", "title", "created_at", "updated_at"],
  chapters: ["id", "book_id", "title", "position", "text", "created_at", "updated_at"],
  author_settings: ["author_id", "active_book_id"],
  book_settings: ["book_id", "active_chapter_id"],
  fragments: [
    "id",
    "chapter_id",
    "source",
    "text",
    "asr_model",
    "audio_file_id",
    "created_at",
  ],
  audio_files: [
    "id",
    "author_id",
    "telegram_file_id",
    "path",
    "mime_type",
    "duration_sec",
    "size_bytes",
    "created_at",
    "expires_at",
    "deleted_at",
  ],
  edits: [
    "id",
    "chapter_id",
    "author_id",
    "instruction",
    "plan",
    "status",
    "before_text",
    "after_text",
    "base_hash",
    "created_at",
    "applied_at",
    "undone_at",
  ],
  pending_dictations: [
    "id",
    "author_id",
    "text",
    "created_at",
    "expires_at",
    "consumed_at",
  ],
  dictation_runs: [
    "id",
    "author_id",
    "audio_file_id",
    "download_ms",
    "asr_ms",
    "llm_ms",
    "total_ms",
    "status",
    "created_at",
  ],
  dictation_texts: [
    "id",
    "owner_id",
    "target_book_id",
    "target_chapter_id",
    "title",
    "raw_text",
    "formatted_text",
    "state",
    "format_status",
    "format_attempts",
    "format_requested_at",
    "format_started_at",
    "format_finished_at",
    "created_at",
    "updated_at",
    "confirmed_at",
    "confirmed_chapter_id",
    "confirmed_variant",
    "confirmed_added_words",
    "deleted_at",
  ],
  schema_migrations: ["version", "applied_at"],
};

async function insertAuthor(
  pool: TestDatabase["pool"],
  telegramId: number,
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "insert into authors (id, telegram_id, username) values ($1, $2, $3)",
    [id, telegramId, "sofia_author"],
  );
  return id;
}

async function insertBook(
  pool: TestDatabase["pool"],
  ownerId: string,
  title = "Книга",
): Promise<string> {
  const id = randomUUID();
  await pool.query("insert into books (id, owner_id, title) values ($1, $2, $3)", [
    id,
    ownerId,
    title,
  ]);
  return id;
}

async function insertChapter(
  pool: TestDatabase["pool"],
  bookId: string,
  position = 0,
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "insert into chapters (id, book_id, title, position) values ($1, $2, $3, $4)",
    [id, bookId, "Глава", position],
  );
  return id;
}

describe("миграции", () => {
  let database: TestDatabase | undefined;
  const tempDirs: string[] = [];

  beforeEach(() => {
    database = createTestDatabase();
  });

  afterEach(async () => {
    // Пул каждого теста закрывается: гейт не оставляет открытых соединений.
    await database?.close();
    database = undefined;
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("миграции применяются и записывают версии", async () => {
    const pool = database!.pool;

    const result = await runMigrations(pool);

    expect(result.applied).toEqual(MIGRATION_VERSIONS);
    expect(result.skipped).toEqual([]);
    const versions = await pool.query<{ version: string }>(
      "select version from schema_migrations order by version",
    );
    expect(versions.rows.map((row) => row.version)).toEqual(MIGRATION_VERSIONS);
  });

  it("повторный запуск идемпотентен и не дублирует версию", async () => {
    const pool = database!.pool;
    await runMigrations(pool);

    const second = await runMigrations(pool);

    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(MIGRATION_VERSIONS);
    const count = await pool.query<{ n: number }>(
      "select count(*)::int as n from schema_migrations",
    );
    expect(count.rows[0]?.n).toBe(MIGRATION_VERSIONS.length);
  });

  it("создаёт все обязательные таблицы", async () => {
    const pool = database!.pool;
    await runMigrations(pool);

    const result = await pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'",
    );
    const names = result.rows.map((row) => row.table_name).sort();

    expect(names).toEqual([...TABLES].sort());
  });

  it("в каждой таблице есть поля из plan.md", async () => {
    const pool = database!.pool;
    await runMigrations(pool);

    for (const table of TABLES) {
      const result = await pool.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name = $1",
        [table],
      );
      const names = result.rows.map((row) => row.column_name).sort();
      expect(names, `поля таблицы ${table}`).toEqual([...COLUMNS[table]].sort());
    }
  });

  it("authors.telegram_id уникален", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    await insertAuthor(pool, 100_000_001);

    await expect(insertAuthor(pool, 100_000_001)).rejects.toThrow();
    await expect(insertAuthor(pool, 100_000_002)).resolves.toEqual(expect.any(String));
  });

  it("books.owner_id обязателен и ссылается на authors", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 200_000_001);

    await expect(
      pool.query("insert into books (id, title) values ($1, $2)", [randomUUID(), "Без автора"]),
    ).rejects.toThrow();
    await expect(
      pool.query("insert into books (id, owner_id, title) values ($1, $2, $3)", [
        randomUUID(),
        randomUUID(),
        "Чужой автор",
      ]),
    ).rejects.toThrow();

    await expect(insertBook(pool, ownerId)).resolves.toEqual(expect.any(String));
  });

  it("главы, фрагменты и правки связаны с владельцем через книгу и главу", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 300_000_001);
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);

    const fragmentId = randomUUID();
    await pool.query(
      "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'voice', $3)",
      [fragmentId, chapterId, "текст"],
    );
    const editId = randomUUID();
    await pool.query(
      `insert into edits (id, chapter_id, author_id, instruction, plan, status, before_text, base_hash)
       values ($1, $2, $3, 'сократи', '{}', 'proposed', 'до', 'hash')`,
      [editId, chapterId, ownerId],
    );

    await pool.query("delete from authors where id = $1", [ownerId]);

    for (const table of ["books", "chapters", "fragments", "edits"] as const) {
      const count = await pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      expect(count.rows[0]?.n, `каскад автора для ${table}`).toBe(0);
    }
  });

  it("аудио и метрики диктовок привязаны к author_id и удаляются с автором", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 400_000_001);
    const audioId = randomUUID();
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);

    await pool.query(
      `insert into audio_files (id, author_id, path, duration_sec, expires_at)
       values ($1, $2, $3, 30, now() + interval '24 hours')`,
      [audioId, ownerId, "data/audio/test.ogg"],
    );
    await pool.query(
      `insert into dictation_runs (id, author_id, audio_file_id, asr_ms, llm_ms, total_ms, status)
       values ($1, $2, $3, 100, 50, 150, 'ok')`,
      [randomUUID(), ownerId, audioId],
    );
    await pool.query(
      `insert into pending_dictations (id, author_id, text, expires_at)
       values ($1, $2, $3, now() + interval '1 hour')`,
      [randomUUID(), ownerId, "расшифровка"],
    );

    await pool.query("delete from authors where id = $1", [ownerId]);

    for (const table of ["audio_files", "dictation_runs", "pending_dictations"] as const) {
      const count = await pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      expect(count.rows[0]?.n, `каскад автора для ${table}`).toBe(0);
    }
  });

  it("api_requests: первичный ключ по автору и ключу, каскад от автора", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 450_000_001);
    const otherId = await insertAuthor(pool, 450_000_002);
    const requestId = randomUUID();

    await pool.query(
      `insert into api_requests (author_id, request_id, route, expires_at)
       values ($1, $2, '/api/books', now() + interval '24 hours')`,
      [ownerId, requestId],
    );
    // Тот же ключ у того же автора — конфликт первичного ключа.
    await expect(
      pool.query(
        `insert into api_requests (author_id, request_id, route, expires_at)
         values ($1, $2, '/api/books', now() + interval '24 hours')`,
        [ownerId, requestId],
      ),
    ).rejects.toThrow();
    // Тот же ключ у другого автора — независимая запись.
    await pool.query(
      `insert into api_requests (author_id, request_id, route, expires_at)
       values ($1, $2, '/api/books', now() + interval '24 hours')`,
      [otherId, requestId],
    );

    await pool.query("delete from authors where id = $1", [ownerId]);

    const ownerRows = await pool.query<{ n: number }>(
      "select count(*)::int as n from api_requests where author_id = $1",
      [ownerId],
    );
    expect(ownerRows.rows[0]?.n).toBe(0);
    const otherRows = await pool.query<{ n: number }>(
      "select count(*)::int as n from api_requests where author_id = $1",
      [otherId],
    );
    expect(otherRows.rows[0]?.n).toBe(1);
  });

  it("удаление книги сбрасывает активную книгу, не удаляя автора", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 500_000_001);
    const bookId = await insertBook(pool, ownerId);
    await pool.query("insert into author_settings (author_id, active_book_id) values ($1, $2)", [
      ownerId,
      bookId,
    ]);

    await pool.query("delete from books where id = $1", [bookId]);

    const settings = await pool.query<{ active_book_id: string | null }>(
      "select active_book_id from author_settings where author_id = $1",
      [ownerId],
    );
    expect(settings.rows[0]?.active_book_id).toBeNull();
  });

  it("удаление главы сбрасывает активную главу книги", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 500_000_002);
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);
    await pool.query(
      "insert into book_settings (book_id, active_chapter_id) values ($1, $2)",
      [bookId, chapterId],
    );

    await pool.query("delete from chapters where id = $1", [chapterId]);

    const settings = await pool.query<{ active_chapter_id: string | null }>(
      "select active_chapter_id from book_settings where book_id = $1",
      [bookId],
    );
    expect(settings.rows[0]?.active_chapter_id).toBeNull();
  });

  it("внешние ключи не дают сослаться на несуществующую запись", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 600_000_001);

    await expect(
      pool.query(
        "insert into chapters (id, book_id, title, position) values ($1, $2, $3, 0)",
        [randomUUID(), randomUUID(), "Глава"],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'voice', $3)",
        [randomUUID(), randomUUID(), "текст"],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `insert into audio_files (id, author_id, path, duration_sec, expires_at)
         values ($1, $2, $3, 10, now())`,
        [randomUUID(), randomUUID(), "data/audio/x.ogg"],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `insert into dictation_runs (id, author_id, status) values ($1, $2, 'ok')`,
        [randomUUID(), randomUUID()],
      ),
    ).rejects.toThrow();
    expect(ownerId).toEqual(expect.any(String));
  });

  it("CHECK-ограничения отклоняют недопустимые значения", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 700_000_001);
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);

    await expect(
      pool.query("insert into books (id, owner_id, title) values ($1, $2, $3)", [
        randomUUID(),
        ownerId,
        "",
      ]),
    ).rejects.toThrow();
    await expect(
      pool.query("insert into books (id, owner_id, title) values ($1, $2, $3)", [
        randomUUID(),
        ownerId,
        "x".repeat(201),
      ]),
    ).rejects.toThrow();
    await expect(
      pool.query(
        "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'video', $3)",
        [randomUUID(), chapterId, "текст"],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `insert into audio_files (id, author_id, path, duration_sec, expires_at)
         values ($1, $2, $3, 601, now())`,
        [randomUUID(), ownerId, "data/audio/long.ogg"],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `insert into edits (id, chapter_id, author_id, instruction, plan, status, before_text, base_hash)
         values ($1, $2, $3, 'i', '{}', 'unknown', 'b', 'h')`,
        [randomUUID(), chapterId, ownerId],
      ),
    ).rejects.toThrow();
  });

  it("уникальный индекс не даёт двум главам одной книги занять одну позицию", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 800_000_001);
    const bookId = await insertBook(pool, ownerId);
    await insertChapter(pool, bookId, 0);

    await expect(insertChapter(pool, bookId, 0)).rejects.toThrow();

    // Другая книга с той же позицией уникальности не нарушает.
    const otherBookId = await insertBook(pool, ownerId, "Другая книга");
    await expect(insertChapter(pool, otherBookId, 0)).resolves.toEqual(expect.any(String));
  });

  /**
   * Схема до T-033: миграции 001…003 в отдельном каталоге, без уникального
   * индекса позиции. Нужна, чтобы воспроизвести базу с историей дублей.
   */
  async function migrateBeforePositionsUnique(
    pool: TestDatabase["pool"],
  ): Promise<string[]> {
    const dir = await mkdtemp(join(tmpdir(), "sofia-pre-positions-"));
    tempDirs.push(dir);
    for (const filename of [
      "001_init.sql",
      "002_dictation_download_ms.sql",
      "003_api_requests.sql",
    ]) {
      await copyFile(join(defaultMigrationsDir(), filename), join(dir, filename));
    }
    const result = await runMigrations(pool, { migrationsDir: dir });
    expect(result.applied).toEqual(PRE_POSITIONS_UNIQUE_VERSIONS);
    return result.applied;
  }

  it("миграция 004 при дублях позиций не создаёт индекс и не переписывает данные", async () => {
    const pool = database!.pool;
    await migrateBeforePositionsUnique(pool);

    const ownerId = await insertAuthor(pool, 800_000_002);
    const bookId = await insertBook(pool, ownerId);
    await insertChapter(pool, bookId, 0);
    await insertChapter(pool, bookId, 0);

    // Дубли позиций: миграция падает, версия не пишется, данные не переписаны.
    await expect(runMigrations(pool)).rejects.toBeInstanceOf(MigrationError);

    const versions = await pool.query<{ version: string }>(
      "select version from schema_migrations order by version",
    );
    expect(versions.rows.map((row) => row.version)).toEqual(PRE_POSITIONS_UNIQUE_VERSIONS);
    const duplicated = await pool.query<{ position: number }>(
      "select position from chapters where book_id = $1 order by position, id",
      [bookId],
    );
    expect(duplicated.rows.map((row) => row.position)).toEqual([0, 0]);

    // Индекс не создан: такой же дубль по-прежнему вставляется, а не «лечится».
    await expect(insertChapter(pool, bookId, 0)).resolves.toEqual(expect.any(String));
  });

  it("миграция 004 применяется после нормализации дублей и включает ограничение", async () => {
    // Состояние базы после ручной чистки из deploy/README.md: позиции 0…N-1 без
    // дублей. Повторный `create index` на той же базе pg-mem не проверяет: после
    // неудачного `create unique index` он оставляет имя индекса в каталоге и
    // больше этот индекс не создаёт (фантом), поэтому ретрай после сбоя
    // доказывается на Postgres, а не здесь.
    const pool = database!.pool;
    await migrateBeforePositionsUnique(pool);
    const ownerId = await insertAuthor(pool, 800_000_003);
    const bookId = await insertBook(pool, ownerId);
    const first = await insertChapter(pool, bookId, 0);
    const second = await insertChapter(pool, bookId, 1);

    const applied = await runMigrations(pool);
    expect(applied.applied).toEqual([
      "004_chapter_positions",
      "005_dictation_texts",
      "006_dictation_texts_title",
    ]);

    const kept = await pool.query<{ id: string; position: number }>(
      "select id, position from chapters where book_id = $1 order by position",
      [bookId],
    );
    expect(kept.rows.map((row) => [row.id, row.position])).toEqual([
      [first, 0],
      [second, 1],
    ]);
    await expect(insertChapter(pool, bookId, 0)).rejects.toThrow();
    await expect(insertChapter(pool, bookId, 2)).resolves.toEqual(expect.any(String));
  });

  async function migrateBeforeDictationTexts(
    pool: TestDatabase["pool"],
  ): Promise<string[]> {
    const dir = await mkdtemp(join(tmpdir(), "sofia-pre-dictation-texts-"));
    tempDirs.push(dir);
    for (const filename of [
      "001_init.sql",
      "002_dictation_download_ms.sql",
      "003_api_requests.sql",
      "004_chapter_positions.sql",
    ]) {
      await copyFile(join(defaultMigrationsDir(), filename), join(dir, filename));
    }
    const result = await runMigrations(pool, { migrationsDir: dir });
    expect(result.applied).toEqual([
      "001_init",
      "002_dictation_download_ms",
      "003_api_requests",
      "004_chapter_positions",
    ]);
    return result.applied;
  }

  it("dictation_texts: поля, значения по умолчанию, CHECK и индексы без партиальности", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 810_000_001);

    const columns = await pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = $1",
      ["dictation_texts"],
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).not.toContain("expires_at");
    expect(names.sort()).toEqual([...COLUMNS.dictation_texts].sort());

    const inserted = await pool.query<{
      state: string;
      format_status: string;
      format_attempts: number;
    }>(
      `insert into dictation_texts (id, owner_id, raw_text)
       values ($1, $2, $3)
       returning state, format_status, format_attempts`,
      [randomUUID(), ownerId, "сырой текст"],
    );
    expect(inserted.rows[0]).toEqual({
      state: "unconfirmed",
      format_status: "idle",
      format_attempts: 0,
    });

    for (const sql of [
      `insert into dictation_texts (id, owner_id, raw_text, state)
       values ($1, $2, 'т', 'confirmed')`,
      `insert into dictation_texts (id, owner_id, raw_text, format_status)
       values ($1, $2, 'т', 'done')`,
      `insert into dictation_texts (id, owner_id, raw_text, confirmed_variant)
       values ($1, $2, 'т', 'other')`,
    ]) {
      await expect(pool.query(sql, [randomUUID(), ownerId])).rejects.toThrow();
    }
    for (const [variant, state, status] of [
      ["raw", "draft", "queued"],
      ["formatted", "unconfirmed", "ready"],
    ] as const) {
      await expect(
        pool.query(
          `insert into dictation_texts
             (id, owner_id, raw_text, confirmed_variant, state, format_status)
           values ($1, $2, 'т', $3, $4, $5)`,
          [randomUUID(), ownerId, variant, state, status],
        ),
      ).resolves.toBeDefined();
    }

    const indices = database!.db.public.getTable("dictation_texts").listIndices();
    expect(indices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "dictation_texts_owner_created_idx",
          expressions: ["owner_id", "created_at"],
          unique: false,
        }),
        expect.objectContaining({
          name: "dictation_texts_format_status_idx",
          expressions: ["format_status", "format_requested_at"],
          unique: false,
        }),
      ]),
    );

    const migration = (await loadMigrations(defaultMigrationsDir())).find(
      (entry) => entry.version === "005_dictation_texts",
    );
    expect(migration).toBeDefined();
    const indexStatements = migration!.sql.match(/create index[\s\S]*?;/gi) ?? [];
    expect(indexStatements).toHaveLength(2);
    for (const statement of indexStatements) {
      // Партиальные индексы (`where ...`) не поддерживаются одинаково в pg-mem.
      expect(statement).not.toMatch(/\bwhere\b/i);
    }
    expect(migration!.sql).toMatch(
      /create index if not exists dictation_texts_owner_created_idx\s+on dictation_texts \(owner_id, created_at desc\)/,
    );
    expect(migration!.sql).toMatch(
      /create index if not exists dictation_texts_format_status_idx\s+on dictation_texts \(format_status, format_requested_at\)/,
    );
  });

  it("dictation_texts: owner каскадно удаляется, цель книги/главы сбрасывается в null", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 810_000_002);
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);
    const textId = randomUUID();

    await pool.query(
      `insert into dictation_texts
         (id, owner_id, target_book_id, target_chapter_id, raw_text)
       values ($1, $2, $3, $4, $5)`,
      [textId, ownerId, bookId, chapterId, "текст"],
    );

    await pool.query("delete from chapters where id = $1", [chapterId]);
    let row = await pool.query<{
      target_book_id: string | null;
      target_chapter_id: string | null;
      deleted_at: Date | string | null;
    }>(
      "select target_book_id, target_chapter_id, deleted_at from dictation_texts where id = $1",
      [textId],
    );
    expect(row.rows[0]?.target_book_id).toBe(bookId);
    expect(row.rows[0]?.target_chapter_id).toBeNull();
    expect(row.rows[0]?.deleted_at).toBeNull();

    await pool.query("delete from books where id = $1", [bookId]);
    row = await pool.query(
      "select target_book_id, target_chapter_id, deleted_at from dictation_texts where id = $1",
      [textId],
    );
    expect(row.rows[0]?.target_book_id).toBeNull();
    expect(row.rows[0]?.target_chapter_id).toBeNull();

    await pool.query("delete from authors where id = $1", [ownerId]);
    const remaining = await pool.query<{ n: number }>(
      "select count(*)::int as n from dictation_texts where id = $1",
      [textId],
    );
    expect(remaining.rows[0]?.n).toBe(0);

    await expect(
      pool.query(
        "insert into dictation_texts (id, owner_id, raw_text) values ($1, $2, 'т')",
        [randomUUID(), randomUUID()],
      ),
    ).rejects.toThrow();
  });

  it("миграция 005 идемпотентна при повторном применении и не теряет данные", async () => {
    const pool = database!.pool;
    await runMigrations(pool);
    const ownerId = await insertAuthor(pool, 810_000_003);
    const textId = randomUUID();
    await pool.query(
      "insert into dictation_texts (id, owner_id, raw_text) values ($1, $2, $3)",
      [textId, ownerId, "сохранённый текст"],
    );

    const migration = (await loadMigrations(defaultMigrationsDir())).find(
      (entry) => entry.version === "005_dictation_texts",
    );
    expect(migration).toBeDefined();
    await expect(pool.query(migration!.sql)).resolves.toBeDefined();

    const rows = await pool.query<{ raw_text: string }>(
      "select raw_text from dictation_texts where id = $1",
      [textId],
    );
    expect(rows.rows.map((row) => row.raw_text)).toEqual(["сохранённый текст"]);
    const indices = database!.db.public.getTable("dictation_texts").listIndices();
    expect(indices.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        "dictation_texts_owner_created_idx",
        "dictation_texts_format_status_idx",
      ]),
    );
  });

  it("миграция 005 аддитивна и не меняет старые таблицы и их данные", async () => {
    const pool = database!.pool;
    const preVersions = await migrateBeforeDictationTexts(pool);
    const ownerId = await insertAuthor(pool, 810_000_004);
    const bookId = await insertBook(pool, ownerId);
    const chapterId = await insertChapter(pool, bookId);
    await pool.query(
      `insert into audio_files (id, author_id, path, duration_sec, expires_at)
       values ($1, $2, 'data/audio/old.ogg', 30, now() + interval '24 hours')`,
      [randomUUID(), ownerId],
    );
    await pool.query(
      "insert into fragments (id, chapter_id, source, text) values ($1, $2, 'voice', $3)",
      [randomUUID(), chapterId, "старый фрагмент"],
    );
    await pool.query(
      `insert into pending_dictations (id, author_id, text, expires_at)
       values ($1, $2, $3, now() + interval '1 hour')`,
      [randomUUID(), ownerId, "старый pending"],
    );
    await pool.query(
      `insert into dictation_runs (id, author_id, total_ms, status)
       values ($1, $2, 10, 'ok')`,
      [randomUUID(), ownerId],
    );

    const oldTables = TABLES.filter((table) => table !== "dictation_texts");
    const dataTables = oldTables.filter((table) => table !== "schema_migrations");
    const columnsBefore = new Map<string, string[]>();
    for (const table of oldTables) {
      const result = await pool.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name = $1",
        [table],
      );
      columnsBefore.set(
        table,
        result.rows.map((row) => row.column_name).sort(),
      );
    }
    const countsBefore = new Map<string, number>();
    for (const table of dataTables) {
      const result = await pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      countsBefore.set(table, result.rows[0]?.n ?? 0);
    }

    const applied = await runMigrations(pool);
    expect(applied.applied).toEqual([
      "005_dictation_texts",
      "006_dictation_texts_title",
    ]);
    expect(applied.skipped).toEqual(preVersions);

    for (const table of oldTables) {
      const columns = await pool.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name = $1",
        [table],
      );
      expect(
        columns.rows.map((row) => row.column_name).sort(),
        `колонки ${table} не изменились`,
      ).toEqual(columnsBefore.get(table));
    }
    for (const table of dataTables) {
      const count = await pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      expect(count.rows[0]?.n, `данные ${table} не изменились`).toBe(
        countsBefore.get(table),
      );
    }
    const fragment = await pool.query<{ text: string }>(
      "select text from fragments where chapter_id = $1",
      [chapterId],
    );
    expect(fragment.rows[0]?.text).toBe("старый фрагмент");
  });

  async function migrateBeforeTitle(pool: TestDatabase["pool"]): Promise<string[]> {
    const dir = await mkdtemp(join(tmpdir(), "sofia-pre-title-"));
    tempDirs.push(dir);
    for (const filename of [
      "001_init.sql",
      "002_dictation_download_ms.sql",
      "003_api_requests.sql",
      "004_chapter_positions.sql",
      "005_dictation_texts.sql",
    ]) {
      await copyFile(join(defaultMigrationsDir(), filename), join(dir, filename));
    }
    const result = await runMigrations(pool, { migrationsDir: dir });
    expect(result.applied).toEqual([
      "001_init",
      "002_dictation_download_ms",
      "003_api_requests",
      "004_chapter_positions",
      "005_dictation_texts",
    ]);
    return result.applied;
  }

  it("миграция 006 добавляет nullable title, сохраняет данные и индексы и идемпотентна", async () => {
    const pool = database!.pool;
    const preVersions = await migrateBeforeTitle(pool);
    const ownerId = await insertAuthor(pool, 820_000_001);
    const textId = randomUUID();
    await pool.query(
      `insert into dictation_texts
         (id, owner_id, raw_text, formatted_text, state, format_status)
       values ($1, $2, $3, $4, 'draft', 'ready')`,
      [textId, ownerId, "старый сырой текст", "старый готовый текст"],
    );
    const columnsBefore = await pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = $1",
      ["dictation_texts"],
    );
    expect(columnsBefore.rows.map((row) => row.column_name)).not.toContain("title");
    const indicesBefore = database!.db
      .public.getTable("dictation_texts")
      .listIndices()
      .map((index) => index.name)
      .sort();

    const applied = await runMigrations(pool);
    expect(applied.applied).toEqual(["006_dictation_texts_title"]);
    expect(applied.skipped).toEqual(preVersions);

    const columns = await pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = $1",
      ["dictation_texts"],
    );
    expect(columns.rows.map((row) => row.column_name)).toContain("title");
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual(
      [...COLUMNS.dictation_texts].sort(),
    );

    const rows = await pool.query<{
      title: string | null;
      raw_text: string;
      formatted_text: string | null;
      state: string;
      format_status: string;
    }>(
      `select title, raw_text, formatted_text, state, format_status
       from dictation_texts where id = $1`,
      [textId],
    );
    expect(rows.rows).toEqual([
      {
        title: null,
        raw_text: "старый сырой текст",
        formatted_text: "старый готовый текст",
        state: "draft",
        format_status: "ready",
      },
    ]);
    expect(
      database!.db
        .public.getTable("dictation_texts")
        .listIndices()
        .map((index) => index.name)
        .sort(),
    ).toEqual(indicesBefore);

    const migration = (await loadMigrations(defaultMigrationsDir())).find(
      (entry) => entry.version === "006_dictation_texts_title",
    );
    expect(migration).toBeDefined();
    expect(migration!.sql).toMatch(
      /alter table dictation_texts add column if not exists title text/,
    );
    // Повторное применение SQL не меняет строки и не падает.
    await expect(pool.query(migration!.sql)).resolves.toBeDefined();
    const repeated = await pool.query<{ title: string | null; raw_text: string }>(
      "select title, raw_text from dictation_texts where id = $1",
      [textId],
    );
    expect(repeated.rows).toEqual([
      { title: null, raw_text: "старый сырой текст" },
    ]);

    // Новая строка без title тоже получает null.
    const freshId = randomUUID();
    await pool.query(
      "insert into dictation_texts (id, owner_id, raw_text) values ($1, $2, $3)",
      [freshId, ownerId, "новый текст"],
    );
    const fresh = await pool.query<{ title: string | null }>(
      "select title from dictation_texts where id = $1",
      [freshId],
    );
    expect(fresh.rows).toEqual([{ title: null }]);

    const third = await runMigrations(pool);
    expect(third.applied).toEqual([]);
    expect(third.skipped).toEqual(MIGRATION_VERSIONS);
  });

  it("падающая миграция не записывает версию", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sofia-migrations-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "001_broken.sql"), "create table broken (id int);\nselect * from missing_table;\n");

    await expect(runMigrations(database!.pool, { migrationsDir: dir })).rejects.toBeInstanceOf(
      MigrationError,
    );

    const versions = await database!.pool.query<{ version: string }>(
      "select version from schema_migrations",
    );
    expect(versions.rows).toEqual([]);
  });

  it("каталог миграций содержит только безопасные SQL-файлы", async () => {
    const migrations = await loadMigrations(defaultMigrationsDir());

    expect(migrations.map((migration) => migration.version)).toEqual(MIGRATION_VERSIONS);
    const sql = migrations.map((migration) => migration.sql).join("\n");
    for (const table of TABLES) {
      expect(sql).toContain(`create table if not exists ${table}`);
    }
    expect(sql).toMatch(/owner_id uuid not null references authors \(id\) on delete cascade/);
    expect(sql).toMatch(
      /create index if not exists api_requests_expires_at_idx on api_requests \(expires_at\)/,
    );
    expect(sql).toMatch(
      /create unique index if not exists chapters_book_position_uidx\s+on chapters \(book_id, position\)/,
    );
    expect(sql).not.toMatch(/postgres(?:ql)?:\/\//);
    expect(sql).not.toMatch(/password|secret|token/i);
  });
});
