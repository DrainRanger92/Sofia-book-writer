import { Pool, type PoolConfig } from "pg";
import type { DatabaseSsl } from "../config.js";

/** Параметры подключения к Postgres, собранные из конфига приложения. */
export interface DatabaseConnectionOptions {
  url: string;
  ssl: DatabaseSsl;
}

const MAX_POOL_SIZE = 10;
const IDLE_TIMEOUT_MS = 10_000;
const CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Переводит конфиг приложения в параметры пула `pg`.
 *
 * `DATABASE_SSL=require` включает TLS для облачного Postgres. Проверка цепочки
 * сертификатов отключена (`rejectUnauthorized: false`), потому что managed-
 * провайдеры часто используют собственный CA, которого нет в бандле Node;
 * канал при этом остаётся зашифрованным. Локальный режим (`disable`) работает
 * без TLS.
 */
export function toPoolConfig({ url, ssl }: DatabaseConnectionOptions): PoolConfig {
  const config: PoolConfig = {
    connectionString: url,
    application_name: "sofia-book-writer",
    max: MAX_POOL_SIZE,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  };
  if (ssl === "require") {
    config.ssl = { rejectUnauthorized: false };
  }
  return config;
}

/** Создаёт пул подключений. Соединение устанавливается лениво, при запросе. */
export function createPool(options: DatabaseConnectionOptions): Pool {
  return new Pool(toPoolConfig(options));
}

/** Закрывает пул и все его соединения; повторный вызов безопасен. */
export async function closePool(pool: Pool): Promise<void> {
  await pool.end();
}
