/**
 * Провайдер API-клиента для экранов (specs/003-tma/plan.md §5.2).
 *
 * В приложении клиент один и шлёт `initData` из Telegram-адаптера. Тесты и
 * будущая оболочка подменяют его целиком (`ApiClient` с фейковым `fetchImpl`),
 * поэтому ни один экран не обращается к `globalThis.fetch` напрямую и
 * компонентный тест не выходит в сеть.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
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

/** API книг поверх клиента из контекста; стабилен между рендерами. */
export function useBooksApi(): BooksApi {
  const client = useApiClient();
  return useMemo(() => createBooksApi(client), [client]);
}

/** API глав поверх клиента из контекста; стабилен между рендерами. */
export function useChaptersApi(): ChaptersApi {
  const client = useApiClient();
  return useMemo(() => createChaptersApi(client), [client]);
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

/** API сессии: имя бота для резервного голосового в его чат. */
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
