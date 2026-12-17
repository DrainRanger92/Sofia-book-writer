import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { closePool, createPool } from "../src/db/pool.js";
import { runMigrations } from "../src/db/migrator.js";
import { runMigrateCommand } from "./helpers/migrate-command.js";

const LIVE_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const TABLE_NAMES = [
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
];

/**
 * Opt-in проверка на живом Postgres: без `TEST_DATABASE_URL` блок
 * пропускается, поэтому обычный `npm test` не требует базы и сети.
 */
const describeLive = LIVE_DATABASE_URL === undefined ? describe.skip : describe;

describeLive("миграции на живом Postgres (opt-in TEST_DATABASE_URL)", () => {
  it(
    "npm run migrate применяет схему и идемпотентен при повторном запуске",
    async () => {
      const liveUrl = process.env["TEST_DATABASE_URL"];
      if (liveUrl === undefined) {
        throw new Error("TEST_DATABASE_URL отсутствует");
      }
      const ssl = loadConfig({ DATABASE_SSL: process.env["DATABASE_SSL"] }).databaseSsl;

      const first = await runMigrateCommand({ DATABASE_URL: liveUrl, DATABASE_SSL: ssl });
      expect(first.stderr).not.toContain(liveUrl);
      expect(first.code, first.stderr).toBe(0);

      const second = await runMigrateCommand({ DATABASE_URL: liveUrl, DATABASE_SSL: ssl });
      expect(second.code, second.stderr).toBe(0);

      const pool = createPool({ url: liveUrl, ssl });
      try {
        const versions = await pool.query<{ version: string }>(
          "select version from schema_migrations order by version",
        );
        expect(versions.rows.map((row) => row.version)).toContain("001_init");

        const tables = await pool.query<{ table_name: string }>(
          "select table_name from information_schema.tables where table_schema = 'public'",
        );
        const names = tables.rows.map((row) => row.table_name);
        for (const table of TABLE_NAMES) {
          expect(names, `таблица ${table}`).toContain(table);
        }

        const result = await runMigrations(pool);
        expect(result.applied).toEqual([]);
        expect(result.skipped).toContain("001_init");
      } finally {
        await closePool(pool);
      }
    },
    180_000,
  );
});
