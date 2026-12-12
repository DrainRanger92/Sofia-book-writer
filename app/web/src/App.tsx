import { useEffect, useMemo, useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createBrowserRouter } from "react-router-dom";
import { onUnauthorized } from "./api/client";
import { createAppQueryClient } from "./api/query";
import { OpenFromBotScreen } from "./screens/OpenFromBotScreen";
import { routes } from "./routes";
import { getTelegramContext, type TelegramContext } from "./telegram/adapter";
import { TelegramProvider } from "./telegram/context";

export interface AppProps {
  /** Адаптер для тестов и нативной оболочки; по умолчанию — из окна. */
  telegram?: TelegramContext;
}

/**
 * Корень приложения: Telegram-адаптер, кэш TanStack Query и маршруты.
 * На 401 (сервер не принял `initData`) приложение показывает «Откройте из
 * бота» и не продолжает запросы к данным.
 */
export function App({ telegram }: AppProps): ReactNode {
  const adapter = useMemo(() => telegram ?? getTelegramContext(), [telegram]);
  const queryClient = useMemo(() => createAppQueryClient(), []);
  const router = useMemo(() => createBrowserRouter(routes), []);
  const [unauthorized, setUnauthorized] = useState(false);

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
    <TelegramProvider context={adapter}>
      <QueryClientProvider client={queryClient}>
        {unauthorized ? <OpenFromBotScreen /> : <RouterProvider router={router} />}
      </QueryClientProvider>
    </TelegramProvider>
  );
}
