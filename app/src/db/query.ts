/**
 * Общий контракт SQL-клиента для репозиториев. Ему удовлетворяют и боевой
 * `pg.Pool`, и пул `pg-mem` в тестах, поэтому репозитории не зависят от способа
 * подключения и проверяются без сети и живого Postgres.
 */

export type QueryRow = Record<string, unknown>;

export interface Queryable {
  query<Row extends QueryRow = QueryRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

/** Приводит `timestamptz` из результата к `Date` (в `pg` это уже `Date`). */
export function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value);
  }
  throw new Error("ожидалась дата в строке результата");
}

/**
 * `bigint` в node-postgres приходит строкой, а `pg-mem` может вернуть число.
 * Оба варианта приводим к числу и проверяем, что id Telegram остался точным:
 * в `Number.MAX_SAFE_INTEGER` он помещается с большим запасом.
 */
export function toTelegramId(value: unknown): number {
  const id = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("telegram_id вне безопасного диапазона");
  }
  return id;
}

/** Приводит `int4`/`bigint` из результата к числу. */
export function toInteger(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error("ожидалось целое число в строке результата");
  }
  return parsed;
}
