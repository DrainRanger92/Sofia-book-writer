import { NotFoundError } from "../domain/errors.js";
import { normalizeTitle } from "../domain/title.js";
import type { Book, BookList } from "../domain/types.js";
import type { BookRepository } from "../ports/repositories.js";
import type { TransactionRunner } from "../ports/transaction.js";

export interface BookServiceDeps {
  books: BookRepository;
  /**
   * Транзакция «книга + активная книга»: `createBook` пишет обе строки одним
   * соединением, поэтому сбой второй записи не оставляет книгу без активной.
   */
  transactions: TransactionRunner;
}

export interface BookService {
  /** Создаёт книгу владельца и делает её активной. */
  createBook(ownerId: string, title: string): Promise<Book>;
  /** Книги автора; пустой список и `activeBookId: null` — валидный результат. */
  listBooks(ownerId: string): Promise<BookList>;
  /** Активная книга; `null` — книг ещё нет или выбор сброшен. */
  getActiveBook(ownerId: string): Promise<Book | null>;
  /** Переключает активную книгу; чужая/неизвестная даёт `NotFoundError`. */
  switchActiveBook(ownerId: string, bookId: string): Promise<Book>;
  /**
   * Переименовывает книгу владельца: название нормализуется `normalizeTitle`
   * (1…200 символов), чужая/неизвестная книга даёт `NotFoundError`.
   */
  renameBook(ownerId: string, bookId: string, title: string): Promise<Book>;
  /** Удаляет книгу автора; активная книга/глава сбрасываются каскадом схемы. */
  deleteBook(ownerId: string, bookId: string): Promise<void>;
}

/**
 * Сценарии книг. Активная книга — единственная на автора и хранится в
 * `author_settings`, поэтому выбор переживает перезапуск процесса: сервис не
 * держит состояния в памяти. Все операции ограничены `ownerId`.
 *
 * `createBook` выполняется одной транзакцией: книга и `author_settings` пишутся
 * через один `SqlExecutor`. Ошибка второй записи откатывает первую, поэтому
 * книга без активной не появляется (`pg-mem` откат не выполняет — это
 * проверяется opt-in live-тестом).
 */
export function createBookService({ books, transactions }: BookServiceDeps): BookService {
  async function getActiveBook(ownerId: string): Promise<Book | null> {
    const bookId = await books.getActiveBookId(ownerId);
    if (bookId === null) {
      return null;
    }
    // Активная книга могла исчезнуть (удалена в другой сессии): это пустое
    // состояние для UI, а не исключение.
    return books.findById(ownerId, bookId);
  }

  return {
    async createBook(ownerId, title) {
      // Название проверяется до транзакции: пустое не открывает соединение.
      const normalized = normalizeTitle(title, "book");
      return transactions.transaction(async (executor) => {
        const book = await books.create(ownerId, { title: normalized }, executor);
        const activated = await books.setActiveBookId(ownerId, book.id, executor);
        if (!activated) {
          throw new Error("не удалось сохранить активную книгу");
        }
        return book;
      });
    },

    async listBooks(ownerId) {
      const [items, activeBook] = await Promise.all([
        books.list(ownerId),
        getActiveBook(ownerId),
      ]);
      return { books: items, activeBookId: activeBook?.id ?? null };
    },

    getActiveBook,

    async switchActiveBook(ownerId, bookId) {
      const book = await books.findById(ownerId, bookId);
      if (book === null) {
        throw new NotFoundError("book", bookId);
      }
      const activated = await books.setActiveBookId(ownerId, book.id);
      if (!activated) {
        throw new NotFoundError("book", bookId);
      }
      return book;
    },

    async renameBook(ownerId, bookId, title) {
      // Название проверяется до запроса в базу: пустое/длинное не трогает строку.
      const normalized = normalizeTitle(title, "book");
      const renamed = await books.updateTitle(ownerId, bookId, normalized);
      if (renamed === null) {
        throw new NotFoundError("book", bookId);
      }
      return renamed;
    },

    async deleteBook(ownerId, bookId) {
      const deleted = await books.delete(ownerId, bookId);
      if (!deleted) {
        throw new NotFoundError("book", bookId);
      }
    },
  };
}
