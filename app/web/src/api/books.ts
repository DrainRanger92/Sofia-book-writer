/**
 * API книг мини-приложения (specs/003-tma/plan.md §4.2, §5.2).
 *
 * Тонкая обёртка над `ApiClient`: пути и обязательный `Idempotency-Key` живут
 * здесь, а экраны не собирают URL и заголовки вручную. Типы запросов и
 * ответов берутся из общих контрактов (`import type`, без серверного кода).
 */
import type {
  BookResponse,
  BooksResponse,
  RenameBookResponse,
} from "@contracts";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";

export const BOOKS_PATH = "/api/books";

/** `GET|DELETE /api/books/:bookId`; id кодируется, а не склеивается как есть. */
export function bookPath(bookId: string): string {
  return `${BOOKS_PATH}/${encodeURIComponent(bookId)}`;
}

/** `POST /api/books/:bookId/activate`; id кодируется, а не склеивается как есть. */
export function bookActivatePath(bookId: string): string {
  return `${bookPath(bookId)}/activate`;
}

export interface BooksApi {
  /** `GET /api/books`: книги владельца и id активной книги. */
  list(options?: RequestOptions): Promise<BooksResponse>;
  /** `POST /api/books`: создаёт книгу и делает её активной; ключ обязателен. */
  create(
    title: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<BookResponse>;
  /** `POST /api/books/:bookId/activate`: выбирает книгу владельца. */
  activate(bookId: string, options?: RequestOptions): Promise<BookResponse>;
  /**
   * `PATCH /api/books/:bookId`: переименование книги владельца; `Idempotency-Key`
   * не нужен, повтор с тем же названием идемпотентен.
   */
  rename(
    bookId: string,
    title: string,
    options?: RequestOptions,
  ): Promise<RenameBookResponse>;
  /**
   * `DELETE /api/books/:bookId`: удаляет книгу владельца (`204` без тела).
   * `Idempotency-Key` не нужен: повтор и чужой id дают одинаковый `404`.
   */
  remove(bookId: string, options?: RequestOptions): Promise<void>;
}

export function createBooksApi(client: ApiClient): BooksApi {
  return {
    list: (options = {}) => client.get<BooksResponse>(BOOKS_PATH, options),
    create: (title, idempotencyKey, options = {}) =>
      client.post<BookResponse>(
        BOOKS_PATH,
        { title },
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    activate: (bookId, options = {}) =>
      client.post<BookResponse>(bookActivatePath(bookId), undefined, options),
    rename: (bookId, title, options = {}) =>
      client.patch<RenameBookResponse>(bookPath(bookId), { title }, options),
    remove: (bookId, options = {}) =>
      client.delete<void>(bookPath(bookId), options),
  };
}
