/**
 * Рендер экрана «Диктовка» в тестах (T-014).
 *
 * Экран получает `VoiceRecorder` и `AudioUploader` пропсами, а API — фейковый
 * `fetchImpl`: тест не использует ни микрофон, ни XHR, ни сеть. Маршрут
 * повторяет `routes.tsx`, чтобы `useParams` и `Header.backTo` работали как в
 * приложении, а возврат можно было проверить ссылкой.
 */
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { render } from "@testing-library/react";
import { ApiClient } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import type { AudioUploader } from "../api/upload";
import type { VoiceRecorder } from "../media/recorder";
import { DictationScreen } from "../screens/DictationScreen";
import type { TelegramContext } from "../telegram/adapter";
import { TelegramProvider } from "../telegram/context";
import { fakeTelegram, TEST_INIT_DATA } from "./fakes";
import type { FakeDictationServer } from "./dictation-fakes";

export interface RenderDictationOptions {
  server: FakeDictationServer;
  chapterId: string;
  recorder?: VoiceRecorder;
  uploader?: AudioUploader;
  telegram?: TelegramContext;
}

export function renderDictation(options: RenderDictationOptions): TelegramContext {
  const telegram = options.telegram ?? fakeTelegram(TEST_INIT_DATA);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: options.server.fetch as typeof fetch,
  });

  const tree: ReactNode = (
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={createAppQueryClient()}>
          <MemoryRouter initialEntries={[`/chapters/${options.chapterId}/dictate`]}>
            <Routes>
              <Route
                path="/chapters/:chapterId/dictate"
                element={
                  <DictationScreen
                    recorder={options.recorder}
                    uploader={options.uploader}
                  />
                }
              />
              <Route path="/chapters/:chapterId" element={<p>Экран главы</p>} />
              <Route path="/books" element={<p>Книги</p>} />
              <Route path="/toc" element={<p>Оглавление</p>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>
  );

  render(tree);
  return telegram;
}
