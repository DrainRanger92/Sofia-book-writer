import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../logging.js";

/** Имя файла миграции: `001_init.sql`, версия — имя без расширения. */
export const MIGRATION_FILE_PATTERN = /^\d{3,}_[a-z0-9_]+\.sql$/;

/**
 * Таблицу версий создаёт и раннер: она нужна уже для чтения списка
 * применённых миграций и должна существовать до первого файла.
 */
export const SCHEMA_MIGRATIONS_DDL = `create table if not exists schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
)`;

/** Минимальный контракт клиента SQL, общий для `pg` и `pg-mem`. */
export interface MigrationQueryResult {
  rows: Array<Record<string, unknown>>;
}

export interface MigrationClient {
  query(text: string, values?: unknown[]): Promise<MigrationQueryResult>;
  /** `destroy=true` — вернуть в пул соединение, которое нельзя переиспользовать. */
  release(destroy?: boolean): void;
}

export interface MigrationPool {
  connect(): Promise<MigrationClient>;
}

export interface Migration {
  /** Версия из имени файла, например `001_init`. */
  version: string;
  filename: string;
  sql: string;
}

export interface RunMigrationsOptions {
  /** Каталог с SQL-файлами; по умолчанию — `src/db/migrations`. */
  migrationsDir?: string;
  logger?: Pick<Logger, "info" | "debug">;
}

export interface RunMigrationsResult {
  /** Версии, применённые в этом запуске, по порядку. */
  applied: string[];
  /** Версии, которые уже были применены раньше. */
  skipped: string[];
}

/** Ошибка применения конкретной миграции; хранит версию и исходную причину. */
export class MigrationError extends Error {
  override readonly name = "MigrationError";

  constructor(
    readonly version: string,
    cause: unknown,
  ) {
    super(
      `миграция ${version} не применена: ${cause instanceof Error ? cause.message : "неизвестная ошибка"}`,
      { cause },
    );
  }
}

/**
 * Каталог миграций рядом с модулем (работает и из `src/` через tsx, и из
 * `dist/` после сборки). Запасной путь — `src/db/migrations` от текущего
 * каталога, на случай запуска собранного кода без копии SQL.
 */
export function defaultMigrationsDir(): string {
  const moduleRelative = fileURLToPath(new URL("./migrations/", import.meta.url));
  if (existsSync(moduleRelative)) {
    return moduleRelative;
  }
  return join(process.cwd(), "src", "db", "migrations");
}

/**
 * Читает SQL-файлы миграций и сортирует их по версии. В каталоге не должно
 * быть файлов, не подходящих под `NNN_name.sql`: так порядок остаётся
 * предсказуемым, а случайный файл не применяется молча.
 */
export async function loadMigrations(dir: string = defaultMigrationsDir()): Promise<Migration[]> {
  if (!existsSync(dir)) {
    throw new Error(`каталог миграций не найден: ${dir}`);
  }
  const entries = await readdir(dir);
  const filenames = entries.filter((entry) => MIGRATION_FILE_PATTERN.test(entry)).sort();
  if (filenames.length === 0) {
    throw new Error(`в каталоге миграций нет SQL-файлов: ${dir}`);
  }

  const migrations: Migration[] = [];
  for (const filename of filenames) {
    const sql = await readFile(join(dir, filename), "utf8");
    if (sql.trim() === "") {
      throw new Error(`файл миграции пуст: ${filename}`);
    }
    migrations.push({ version: filename.replace(/\.sql$/, ""), filename, sql });
  }
  return migrations;
}

/**
 * Идемпотентно применяет миграции: каждая идёт отдельной транзакцией, версия
 * пишется в `schema_migrations`, уже применённые файлы пропускаются. Повторный
 * запуск ничего не меняет и завершается успешно.
 */
export async function runMigrations(
  pool: MigrationPool,
  options: RunMigrationsOptions = {},
): Promise<RunMigrationsResult> {
  const migrations = await loadMigrations(options.migrationsDir);
  const client = await pool.connect();
  let failed = false;

  try {
    await client.query(SCHEMA_MIGRATIONS_DDL);
    const existing = await client.query("select version from schema_migrations");
    const alreadyApplied = new Set(existing.rows.map((row) => String(row["version"])));

    const skipped = migrations
      .filter((migration) => alreadyApplied.has(migration.version))
      .map((migration) => migration.version);
    const pending = migrations.filter((migration) => !alreadyApplied.has(migration.version));
    const applied: string[] = [];

    for (const migration of pending) {
      await client.query("begin");
      try {
        await client.query(migration.sql);
        await client.query("insert into schema_migrations (version) values ($1)", [migration.version]);
        await client.query("commit");
      } catch (error) {
        // Транзакция могла уже прерваться; ошибка отката не должна скрывать причину.
        failed = true;
        await client.query("rollback").catch(() => undefined);
        throw new MigrationError(migration.version, error);
      }
      applied.push(migration.version);
      options.logger?.debug("миграция применена", { version: migration.version });
    }

    return { applied, skipped };
  } finally {
    // После ошибки соединение могло остаться в прерванной транзакции:
    // уничтожаем его, а не возвращаем в пул.
    client.release(failed);
  }
}
