/**
 * Провайдер API-клиента для экранов (specs/003-tma/plan.md §5.2).
 *
 * В приложении клиент один и шлёт `initData` из Telegram-адаптера. Тесты и
 * будущая оболочка подменяют его целиком (`ApiClient` с фейковым `fetchImpl`),
 * поэтому ни один экран не обращается к `globalThis.fetch` напрямую и
 * компонентный тест не выходит в сеть.
 *
 * Мутации книг и глав дополнительно инвалидируют `queryKeys.session`:
 * активная книга/глава в шапке и меню должны обновиться после создания,
 * переименования, удаления и выбора активной (T-009). Сами экраны по-прежнему
 * обновляют `books`, `structure` и `chapter`.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createBooksApi, type BooksApi } from "./books";
import { createChaptersApi, type ChaptersApi } from "./chapters";
import { api, type ApiClient } from "./client";
import { createDictationApi, type DictationApi } from "./dictation";
import {
  createDictationTextsApi,
  type DictationTextsApi,
} from "./dictation-texts";
import { createEditsApi, type EditsApi } from "./edits";
import { createExportApi, type ExportApi } from "./export";
import { queryKeys } from "./query";
import { createSessionApi, type SessionApi } from "./session";

const ApiClientContext = createContext<ApiClient | null>(null);

export interface ApiClientProviderProps {
  /** Клиент для тестов/нативной оболочки; по умолчанию — общий `api`. */
  client?: ApiClient | undefined;
  children: ReactNode;
}

export function ApiClientProvider({
  client,
  children,
}: ApiClientProviderProps): ReactNode {
  const value = useMemo(() => client ?? api, [client]);
  return <ApiClientContext.Provider value={value}>{children}</ApiClientContext.Provider>;
}

/** Клиент приложения: общий, если провайдера нет (например, в компонентном тесте). */
export function useApiClient(): ApiClient {
  return useContext(ApiClientContext) ?? api;
}

/**
 * Оборачивает мутирующий вызов: после успешного ответа помечает кэш сессии
 * устаревшим, чтобы шапка/меню перечитали активную книгу и главу. Ошибка
 * пробрасывается как есть, инвалидации при неуспехе нет.
 */
function invalidateSessionAfter<TArgs extends unknown[], TResult>(
  queryClient: QueryClient,
  call: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  return async (...args) => {
    const result = await call(...args);
    void queryClient.invalidateQueries({ queryKey: queryKeys.session });
    return result;
  };
}

/** API книг поверх клиента из контекста; стабилен между рендерами. */
export function useBooksApi(): BooksApi {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const apiForClient = createBooksApi(client);
    return {
      ...apiForClient,
      create: (title, idempotencyKey, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.create(title, idempotencyKey, options),
        )(),
      activate: (bookId, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.activate(bookId, options),
        )(),
      remove: (bookId, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.remove(bookId, options),
        )(),
    };
  }, [client, queryClient]);
}

/** API глав поверх клиента из контекста; стабилен между рендерами. */
export function useChaptersApi(): ChaptersApi {
  const client = useApiClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const apiForClient = createChaptersApi(client);
    return {
      ...apiForClient,
      create: (bookId, title, idempotencyKey, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.create(bookId, title, idempotencyKey, options),
        )(),
      rename: (chapterId, title, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.rename(chapterId, title, options),
        )(),
      move: (chapterId, direction, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.move(chapterId, direction, options),
        )(),
      activate: (chapterId, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.activate(chapterId, options),
        )(),
      remove: (chapterId, options) =>
        invalidateSessionAfter(queryClient, () =>
          apiForClient.remove(chapterId, options),
        )(),
    };
  }, [client, queryClient]);
}

/** API диктовки (текст и отложенный текст) поверх клиента из контекста. */
export function useDictationApi(): DictationApi {
  const client = useApiClient();
  return useMemo(() => createDictationApi(client), [client]);
}

/** API не подтверждённых текстов и черновиков поверх клиента из контекста. */
export function useDictationTextsApi(): DictationTextsApi {
  const client = useApiClient();
  return useMemo(() => createDictationTextsApi(client), [client]);
}

/** API сессии: данные активной книги/главы и имя бота. */
export function useSessionApi(): SessionApi {
  const client = useApiClient();
  return useMemo(() => createSessionApi(client), [client]);
}

/** API правок (предпросмотр, решение и отмена) поверх клиента из контекста. */
export function useEditsApi(): EditsApi {
  const client = useApiClient();
  return useMemo(() => createEditsApi(client), [client]);
}

/** API экспорта (файл книги или главы в чат бота) поверх клиента из контекста. */
export function useExportApi(): ExportApi {
  const client = useApiClient();
  return useMemo(() => createExportApi(client), [client]);
}
