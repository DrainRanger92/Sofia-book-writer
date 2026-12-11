import { NotFoundError } from "../domain/errors.js";
import { normalizeTitle } from "../domain/title.js";
import type { Book, BookList } from "../domain/types.js";
import type { BookRepository } from "../ports/repositories.js";

export interface BookService {
  /** Создаёт книгу владельца и делает её активной. */
  createBook(ownerId: string, title: string): Promise<Book>;
  /** Книги автора; пустой список и `activeBookId: null` — валидный результат. */
  listBooks(ownerId: string): Promise<BookList>;
  /** Активная книга; `null` — книг ещё нет или выбор сброшен. */
  getActiveBook(ownerId: string): Promise<Book | null>;
  /** Переключает активную книгу; чужая/неизвестная даёт `NotFoundError`. */
  switchActiveBook(ownerId: string, bookId: string): Promise<Book>;
  /** Удаляет книгу автора; активная книга/глава сбрасываются каскадом схемы. */
  deleteBook(ownerId: string, bookId: string): Promise<void>;
}

/**
 * Сценарии книг. Активная книга — единственная на автора и хранится в
 * `author_settings`, поэтому выбор переживает перезапуск процесса: сервис не
 * держит состояния в памяти. Все операции ограничены `ownerId`.
 */
export function createBookService(repository: BookRepository): BookService {
  async function getActiveBook(ownerId: string): Promise<Book | null> {
    const bookId = await repository.getActiveBookId(ownerId);
    if (bookId === null) {
      return null;
    }
    // Активная книга могла исчезнуть (удалена в другой сессии): это пустое
    // состояние для UI, а не исключение.
    return repository.findById(ownerId, bookId);
  }

  return {
    async createBook(ownerId, title) {
      const book = await repository.create(ownerId, {
        title: normalizeTitle(title, "book"),
      });
      const activated = await repository.setActiveBookId(ownerId, book.id);
      if (!activated) {
        throw new Error("не удалось сохранить активную книгу");
      }
      return book;
    },

    async listBooks(ownerId) {
      const [books, activeBook] = await Promise.all([
        repository.list(ownerId),
        getActiveBook(ownerId),
      ]);
      return { books, activeBookId: activeBook?.id ?? null };
    },

    getActiveBook,

    async switchActiveBook(ownerId, bookId) {
      const book = await repository.findById(ownerId, bookId);
      if (book === null) {
        throw new NotFoundError("book", bookId);
      }
      const activated = await repository.setActiveBookId(ownerId, book.id);
      if (!activated) {
        throw new NotFoundError("book", bookId);
      }
      return book;
    },

    async deleteBook(ownerId, bookId) {
      const deleted = await repository.delete(ownerId, bookId);
      if (!deleted) {
        throw new NotFoundError("book", bookId);
      }
    },
  };
}
