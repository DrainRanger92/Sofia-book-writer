/**
 * Кэш активной книги (T-014, T-015).
 *
 * `POST /api/books/:bookId/activate` возвращает книгу с `activeBookId`, и
 * экраны диктовки, правки и главы кладут ответ в `["books"]`, чтобы список книг
 * сразу показывал новый выбор без второго `GET`. Хелпер один на все экраны:
 * активную книгу активируют перед главой, иначе сервер искал бы главу в другой
 * книге автора.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { BookResponse, BooksResponse } from "@contracts";
import { queryKeys } from "../api/query";

/** Активная книга автора: список книг в кэше сразу показывает новый выбор. */
export function putActivatedBook(
  queryClient: QueryClient,
  activated: BookResponse,
): void {
  queryClient.setQueryData<BooksResponse>(queryKeys.books, (previous) =>
    previous
      ? {
          books: previous.books.map((book) => ({
            ...book,
            isActive: book.id === activated.activeBookId,
          })),
          activeBookId: activated.activeBookId,
        }
      : previous,
  );
}
