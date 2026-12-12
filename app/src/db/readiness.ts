/**
 * Готовность сервиса: `/ready` отвечает 200, только когда пул подключений
 * работает и миграции применены (specs/003-tma/plan.md §4.5).
 *
 * Проверка читает `schema_migrations`: успешный запрос доказывает и пул, и
 * применённую схему. `/health`, в отличие от `/ready`, всегда 200 и в БД не
 * ходит.
 */
import type { Queryable } from "./query.js";

export type ReadinessDatabase = "ok" | "unavailable" | "unknown";
export type ReadinessMigrations = "ok" | "pending" | "unknown";

export interface ReadinessState {
  ready: boolean;
  db: ReadinessDatabase;
  migrations: ReadinessMigrations;
}

export interface ReadinessProbe {
  check(): Promise<ReadinessState>;
}

/** Готовность без базы: приложение в health-only-режиме не готово к API. */
export function createUnavailableReadiness(): ReadinessProbe {
  return {
    async check() {
      return { ready: false, db: "unknown", migrations: "unknown" };
    },
  };
}

/**
 * Готовность по пулу: запрос к `schema_migrations` проверяет соединение и
 * наличие применённой схемы. Таблица есть, но пуста — миграции не применены,
 * значит сервис не готов.
 */
export function createDatabaseReadiness(db: Queryable): ReadinessProbe {
  return {
    async check() {
      try {
        const result = await db.query<{ version: string }>(
          "select version from schema_migrations limit 1",
        );
        if (result.rows.length === 0) {
          return { ready: false, db: "ok", migrations: "pending" };
        }
        return { ready: true, db: "ok", migrations: "ok" };
      } catch {
        // Причина (хост, строка подключения) не выводится наружу и не логируется.
        return { ready: false, db: "unavailable", migrations: "unknown" };
      }
    },
  };
}
