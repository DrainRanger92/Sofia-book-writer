import type { SqlExecutor, TransactionRunner } from "../ports/transaction.js";

/** Соединение транзакции: запросы плюс возврат в пул после `commit`/`rollback`. */
export interface TransactionClient extends SqlExecutor {
  release(): void;
}

/**
 * Минимальный контракт пула для транзакций. Ему удовлетворяют и боевой
 * `pg.Pool`, и пул `pg-mem` в тестах, поэтому проверки идут без сети.
 */
export interface TransactionalDatabase extends SqlExecutor {
  connect(): Promise<TransactionClient>;
}

/**
 * Транзакции по одному соединению на работу:
 *
 * - `begin` до работы, `commit` после успеха;
 * - при ошибке — `rollback`, ошибка работы не подменяется ошибкой отката;
 * - соединение всегда возвращается в пул.
 *
 * Подтверждение и отмена правки дополнительно берут `select ... for update` по
 * главе: в Postgres это сериализует двойное нажатие, а `pg-mem` выполняет
 * запросы последовательно, поэтому базовые сценарии проверяются и без живой
 * базы.
 */
export function createTransactionRunner(database: TransactionalDatabase): TransactionRunner {
  return {
    async transaction(work) {
      const client = await database.connect();
      try {
        await client.query("begin");
        const result = await work(client);
        await client.query("commit");
        return result;
      } catch (error) {
        try {
          await client.query("rollback");
        } catch {
          // Соединение могло сломаться до отката: сохраняем исходную ошибку.
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
