import { DataType, newDb, type IMemoryDb } from "pg-mem";
import type { Pool } from "pg";

export interface TestDatabase {
  /** Прямой доступ к pg-mem для проверок каталога, если нужен. */
  db: IMemoryDb;
  /** Пул с интерфейсом node-postgres, как у боевого `pg.Pool`. */
  pool: Pool;
  close(): Promise<void>;
}

/**
 * In-memory Postgres для тестов SQL: сеть, токены и живая база не нужны.
 *
 * pg-mem реализует лишь малую часть встроенных функций, поэтому `char_length`
 * и `btrim`, используемые в CHECK-ограничениях `001_init.sql`, регистрируются
 * здесь. Это единственное отличие тестовой среды от настоящего Postgres;
 * сам SQL-файл миграции читается без изменений.
 */
export function createTestDatabase(): TestDatabase {
  // `noAstCoverageCheck` снимает ложное срабатывание pg-mem на повторном
  // `create table if not exists` (таблица уже создана раннером): SQL при этом
  // исполняется, как в Postgres.
  const db = newDb({ noAstCoverageCheck: true });
  db.public.registerFunction({
    name: "char_length",
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => [...value].length,
  });
  db.public.registerFunction({
    name: "btrim",
    args: [DataType.text],
    returns: DataType.text,
    implementation: (value: string) => value.trim(),
  });

  const adapter = db.adapters.createPg();
  const pool = new adapter.Pool() as Pool;

  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    },
  };
}
