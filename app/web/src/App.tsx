import { useEffect, useMemo, useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createBrowserRouter } from "react-router-dom";
import { onUnauthorized, type ApiClient } from "./api/client";
import { ApiClientProvider } from "./api/context";
import { createAppQueryClient } from "./api/query";
import { OpenFromBotScreen } from "./screens/OpenFromBotScreen";
import { routes } from "./routes";
import { getTelegramContext, type TelegramContext } from "./telegram/adapter";
import { TelegramProvider } from "./telegram/context";
import { LampProvider } from "./theme/context";

export interface AppProps {
  /** Адаптер для тестов и нативной оболочки; по умолчанию — из окна. */
  telegram?: TelegramContext;
  /** API-клиент для тестов/оболочки; по умолчанию — общий с `initData` адаптера. */
  client?: ApiClient | undefined;
}

/**
 * Корень приложения: Telegram-адаптер, API-клиент, кэш TanStack Query и
 * маршруты (specs/003-tma/plan.md §5.2).
 *
 * Без `initData` (приложение открыто не из Telegram или мост оболочки пуст)
 * показывается «Откройте из бота» и данные не запрашиваются вовсе. Если сервер
 * всё-таки ответил `401`, клиент уведомляет приложение, маршруты снимаются и
 * новые запросы к данным не уходят.
 */
export function App({ telegram, client }: AppProps): ReactNode {
  const adapter = useMemo(() => telegram ?? getTelegramContext(), [telegram]);
  const queryClient = useMemo(() => createAppQueryClient(), []);
  const router = useMemo(() => createBrowserRouter(routes), []);
  const [unauthorized, setUnauthorized] = useState(
    () => adapter.initData.trim() === "",
  );

  useEffect(() => {
    adapter.ready();
    adapter.expand();
  }, [adapter]);

  useEffect(
    () =>
      onUnauthorized(() => {
        setUnauthorized(true);
      }),
    [],
  );

  return (
    <LampProvider>
      <TelegramProvider context={adapter}>
        <ApiClientProvider client={client}>
          <QueryClientProvider client={queryClient}>
            {unauthorized ? <OpenFromBotScreen /> : <RouterProvider router={router} />}
          </QueryClientProvider>
        </ApiClientProvider>
      </TelegramProvider>
    </LampProvider>
  );
}
