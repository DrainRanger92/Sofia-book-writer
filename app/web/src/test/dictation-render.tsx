/**
 * Рендер экрана «Диктовка» в тестах (T-014, 009/T-014).
 *
 * Экран получает `VoiceRecorder` и `AudioUploader` пропсами, а API — фейковый
 * `fetchImpl`: тест не использует ни микрофон, ни XHR, ни сеть. Маршрут
 * повторяет `routes.tsx` (`/dictation` + заглушки `/drafts` и главы), чтобы
 * `useNavigate`, ссылки и возврат работали как в приложении, а переход на
 * `/drafts` можно было проверить по `router.state.location.pathname`.
 */
import type { ReactNode } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryRouter,
  type Router,
} from "react-router-dom";
import { render } from "@testing-library/react";
import { ApiClient } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import type { AudioUploader } from "../api/upload";
import type { VoiceRecorder } from "../media/recorder";
import { PATHS } from "../paths";
import { DictationScreen } from "../screens/DictationScreen";
import type { TelegramContext } from "../telegram/adapter";
import { TelegramProvider } from "../telegram/context";
import { fakeTelegram, TEST_INIT_DATA } from "./fakes";
import type { FakeDictationServer } from "./dictation-fakes";

export interface RenderDictationOptions {
  server: FakeDictationServer;
  recorder?: VoiceRecorder;
  uploader?: AudioUploader;
  telegram?: TelegramContext;
  /** Начальный путь; по умолчанию `/dictation`. */
  initialPath?: string;
}

export interface RenderDictationResult {
  telegram: TelegramContext;
  queryClient: QueryClient;
  router: ReturnType<typeof createMemoryRouter>;
}

export function renderDictation(
  options: RenderDictationOptions,
): RenderDictationResult {
  const telegram = options.telegram ?? fakeTelegram(TEST_INIT_DATA);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: options.server.fetch as typeof fetch,
  });
  const queryClient = createAppQueryClient();
  const router = createMemoryRouter(
    [
      {
        path: PATHS.dictation,
        element: (
          <DictationScreen
            recorder={options.recorder}
            uploader={options.uploader}
          />
        ),
      },
      {
        path: PATHS.drafts,
        element: <h1>Черновики</h1>,
      },
      {
        path: "/",
        element: <h1>Глава</h1>,
      },
      {
        path: "/chapters/:chapterId",
        element: <h1>Глава по id</h1>,
      },
    ],
    { initialEntries: [options.initialPath ?? PATHS.dictation] },
  );

  const tree: ReactNode = (
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>
  );

  render(tree);
  return { telegram, queryClient, router };
}

export type { Router };
