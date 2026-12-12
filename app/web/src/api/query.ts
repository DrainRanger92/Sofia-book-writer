/**
 * Ключи и настройки TanStack Query (specs/003-tma/plan.md §5.2).
 *
 * Серверное состояние живёт в кэше Query; глобального стора нет. Ключи
 * стабильные и строковые, чтобы мутации инвалидировали только затронутые
 * данные: книгу, структуру книги, главу или правку.
 */
import { QueryClient } from "@tanstack/react-query";

export const queryKeys = {
  session: ["session"] as const,
  books: ["books"] as const,
  structure: (bookId: string) => ["structure", bookId] as const,
  chapter: (chapterId: string) => ["chapter", chapterId] as const,
  pending: ["pending"] as const,
  edit: (editId: string) => ["edit", editId] as const,
};

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 30_000,
        gcTime: 300_000,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: 0,
      },
    },
  });
}
