/**
 * Ключи и настройки TanStack Query (specs/003-tma/plan.md §5.2).
 *
 * Серверное состояние живёт в кэше Query; глобального стора нет. Ключи
 * стабильные и строковые, чтобы мутации инвалидировали только затронутые
 * данные: книгу, структуру книги, главу или правку.
 */
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./client";

export const queryKeys = {
  session: ["session"] as const,
  books: ["books"] as const,
  structure: (bookId: string) => ["structure", bookId] as const,
  chapter: (chapterId: string) => ["chapter", chapterId] as const,
  pending: ["pending"] as const,
  edit: (editId: string) => ["edit", editId] as const,
};

/**
 * Автоматический повтор не дублирует запросы с побочным эффектом и не крутит
 * `401`: клиент уже превратил любой сбой в `ApiError`, поэтому повтор — явная
 * кнопка «Повторить» на экране. Так ошибка видна сразу, а не после паузы
 * второго запроса, и приложение не устраивает шторм запросов при 401.
 */
function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError) {
    return false;
  }
  return failureCount < 1;
}

/**
 * Клиенты, созданные приложением и тестовыми рендерами. Экранные тесты
 * поднимают `QueryClientProvider` напрямую, поэтому без реестра после теста
 * остаются таймеры `gcTime`/`staleTime`. `resetAppQueryClients` вызывается из
 * `web/src/test/setup.ts` после каждого теста (T-018).
 */
const appQueryClients = new Set<QueryClient>();

export function createAppQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        staleTime: 30_000,
        gcTime: 300_000,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: 0,
      },
    },
  });
  appQueryClients.add(client);
  return client;
}

/** Очищает кэш и снимает таймеры всех созданных клиентов; для teardown тестов. */
export function resetAppQueryClients(): void {
  for (const client of appQueryClients) {
    client.clear();
  }
  appQueryClients.clear();
}
