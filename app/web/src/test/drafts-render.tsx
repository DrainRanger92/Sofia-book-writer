/**
 * Рендер экрана «Черновики» на фейковом сервере (009/T-013).
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl` `DraftsFakeServer`.
 * `renderDraftsScreen` монтирует сам экран с маршрутом `/drafts`,
 * `renderDraftsRoutes` — полные боевые маршруты с оболочкой и меню-переплётом
 * (для проверки счётчика черновиков), подставляя общий ответ сессии.
 */
import { render } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { ApiClient } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import { PATHS } from "../paths";
import { routes } from "../routes";
import { DraftsScreen } from "../screens/DraftsScreen";
import { TelegramProvider } from "../telegram/context";
import type { TelegramContext } from "../telegram/adapter";
import { fakeTelegram, TEST_INIT_DATA } from "./fakes";
import { withTestSession } from "./session";
import type { DraftsFakeServer } from "./drafts-fakes";

export interface RenderDraftsScreenOptions {
  server: DraftsFakeServer;
  telegram?: TelegramContext;
  setupQueryClient?: (queryClient: QueryClient) => void;
}

export interface RenderedDrafts {
  telegram: TelegramContext;
  queryClient: QueryClient;
  router: ReturnType<typeof createMemoryRouter>;
}

function createTelegram(options: RenderDraftsScreenOptions): TelegramContext {
  return options.telegram ?? fakeTelegram(TEST_INIT_DATA);
}

export function renderDraftsScreen(
  options: RenderDraftsScreenOptions,
): RenderedDrafts {
  const telegram = createTelegram(options);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: options.server.fetch as typeof fetch,
  });
  const queryClient = createAppQueryClient();
  options.setupQueryClient?.(queryClient);
  const router = createMemoryRouter(
    [
      { path: PATHS.drafts, element: <DraftsScreen /> },
      { path: PATHS.books, element: <p>Экран книг</p> },
    ],
    { initialEntries: [PATHS.drafts] },
  );
  render(
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
  return { telegram, queryClient, router };
}

export interface RenderDraftsRoutesOptions {
  server: DraftsFakeServer;
  telegram?: TelegramContext;
}

/** Полные маршруты приложения с оболочкой и меню (счётчик черновиков). */
export function renderDraftsRoutes(
  options: RenderDraftsRoutesOptions,
): RenderedDrafts {
  const telegram = createTelegram(options);
  const fetchImpl = options.server.fetch as typeof fetch;
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: withTestSession(fetchImpl),
  });
  const queryClient = createAppQueryClient();
  const router = createMemoryRouter(routes, {
    initialEntries: [PATHS.drafts],
  });
  render(
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
  return { telegram, queryClient, router };
}
