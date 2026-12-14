import type { Pool } from "pg";
import type { Author } from "../../src/domain/types.js";
import { runMigrations } from "../../src/db/migrator.js";
import { createRepositories, type Repositories } from "../../src/db/repositories/index.js";
import { createTransactionRunner } from "../../src/db/transaction.js";
import type { TransactionRunner } from "../../src/ports/transaction.js";
import { createAuthorService, type AuthorService } from "../../src/services/authors.js";
import { createBookService, type BookService } from "../../src/services/books.js";
import { createChapterService, type ChapterService } from "../../src/services/chapters.js";
import { createTestDatabase, type TestDatabase } from "./pg-mem.js";

/** Доменные сервисы поверх базы: ровно те зависимости, что и в приложении. */
export interface TestServices {
  repositories: Repositories;
  transactions: TransactionRunner;
  authors: AuthorService;
  books: BookService;
  chapters: ChapterService;
}

export function createServices(pool: Pool): TestServices {
  const repositories = createRepositories(pool);
  const transactions = createTransactionRunner(pool);
  return {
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
}

export interface TestConnection extends TestServices {
  /** Закрывает только своё соединение; база и данные остаются. */
  close(): Promise<void>;
}

export interface TestApp extends TestServices {
  database: TestDatabase;
  /**
   * Свежие сервисы поверх той же базы. Имитирует перезапуск процесса: если
   * выбор книги/главы хранится только в памяти, такой тест это поймает.
   */
  restart(): TestServices;
  /**
   * Новое соединение к той же базе (как новый пул после перезапуска
   * приложения): проверяет, что активная книга читается из Postgres.
   */
  reconnect(): Promise<TestConnection>;
  close(): Promise<void>;
}

export interface CreateTestAppOptions {
  /**
   * Каталог SQL-миграций. Нужен вне Node-окружения Vitest: в `jsdom`/Vite у
   * `import.meta.url` нет схемы `file:`, поэтому путь рядом с модулем не
   * вычисляется, и тест передаёт `src/db/migrations` явно.
   */
  migrationsDir?: string;
}

/** Поднимает pg-mem, применяет миграции и собирает сервисы. Сети нет. */
export async function createTestApp(
  options: CreateTestAppOptions = {},
): Promise<TestApp> {
  const database = createTestDatabase();
  await runMigrations(
    database.pool,
    options.migrationsDir === undefined
      ? {}
      : { migrationsDir: options.migrationsDir },
  );
  const services = createServices(database.pool);
  return {
    ...services,
    database,
    restart: () => createServices(database.pool),
    reconnect: async () => {
      const adapter = database.db.adapters.createPg();
      const pool = new adapter.Pool() as Pool;
      return {
        ...createServices(pool),
        close: async () => {
          await pool.end();
        },
      };
    },
    close: () => database.close(),
  };
}

/** Автор для тестов: telegram id уникален в пределах теста. */
export function createAuthor(
  services: TestServices,
  telegramId: number,
  username = "author",
): Promise<Author> {
  return services.authors.ensureAuthor({ telegramId, username, firstName: "Имя" });
}
