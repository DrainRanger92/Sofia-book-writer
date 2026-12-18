/**
 * Рендер экранов правки в тестах (T-015).
 *
 * Экраны получают настоящий `ApiClientProvider` с фейковым `fetchImpl`, а
 * экран правки — ещё и `VoiceRecorder`/`AudioUploader` пропсами, поэтому тест не
 * использует ни микрофон, ни XHR, ни сеть. Маршруты повторяют `routes.tsx`,
 * чтобы `useParams`, `Header.backTo` и переходы между `/chapters/:id/edit`,
 * `/edits/:editId` и `/chapters/:id` работали как в приложении: после
 * «Применить» тест проверяет фактический путь и обновлённый текст главы.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { render } from "@testing-library/react";
import { ApiClient } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import type { AudioUploader } from "../api/upload";
import type { VoiceRecorder } from "../media/recorder";
import { ChapterScreen } from "../screens/ChapterScreen";
import { EditPreviewScreen } from "../screens/EditPreviewScreen";
import { EditScreen } from "../screens/EditScreen";
import type { TelegramContext } from "../telegram/adapter";
import { TelegramProvider } from "../telegram/context";
import { fakeTelegram, TEST_INIT_DATA } from "./fakes";
import type { FakeEditServer } from "./edit-fakes";

export interface RenderEditOptions {
  server: FakeEditServer;
  /** Путь открытия; по умолчанию `/chapters/<глава сервера>/edit`. */
  path?: string;
  recorder?: VoiceRecorder;
  uploader?: AudioUploader;
  telegram?: TelegramContext;
}

export interface RenderedEdit {
  telegram: TelegramContext;
  router: ReturnType<typeof createMemoryRouter>;
}

function renderTree(
  server: FakeEditServer,
  path: string,
  routes: Parameters<typeof createMemoryRouter>[0],
  telegram: TelegramContext,
): RenderedEdit {
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: server.fetch as typeof fetch,
  });
  const router = createMemoryRouter(routes, { initialEntries: [path] });

  render(
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={createAppQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
  return { telegram, router };
}

/** Открывает экран правки с фейковым API, записью и загрузчиком из теста. */
export function renderEdit(options: RenderEditOptions): RenderedEdit {
  const telegram = options.telegram ?? fakeTelegram(TEST_INIT_DATA);
  const chapterPath = `/chapters/${options.server.chapters[0]?.id ?? ""}/edit`;
  return renderTree(
    options.server,
    options.path ?? chapterPath,
    [
      {
        path: "/chapters/:chapterId/edit",
        element: <EditScreen recorder={options.recorder} uploader={options.uploader} />,
      },
      { path: "/chapters", element: <EditScreen recorder={options.recorder} uploader={options.uploader} /> },
      { path: "/edits/:editId", element: <EditPreviewScreen /> },
      { path: "/chapters/:chapterId", element: <p>Экран главы</p> },
      { path: "/books", element: <p>Книги</p> },
      { path: "/toc", element: <p>Оглавление</p> },
    ],
    telegram,
  );
}

/** Открывает предпросмотр правки; `/chapters/:id` — настоящий экран «Глава». */
export function renderPreview(options: RenderEditOptions): RenderedEdit {
  const telegram = options.telegram ?? fakeTelegram(TEST_INIT_DATA);
  return renderTree(
    options.server,
    options.path ?? `/edits/${options.server.editId}`,
    [
      { path: "/edits/:editId", element: <EditPreviewScreen /> },
      { path: "/edits", element: <EditPreviewScreen /> },
      { path: "/chapters/:chapterId", element: <ChapterScreen /> },
      { path: "/chapters/:chapterId/edit", element: <p>Экран правки</p> },
      { path: "/books", element: <p>Книги</p> },
      { path: "/toc", element: <p>Оглавление</p> },
    ],
    telegram,
  );
}
