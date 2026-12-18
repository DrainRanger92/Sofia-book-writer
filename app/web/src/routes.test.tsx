import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { ApiClient } from "./api/client";
import { ApiClientProvider } from "./api/context";
import { createAppQueryClient } from "./api/query";
import { PATHS, routes } from "./routes";
import { OpenFromBotScreen } from "./screens/OpenFromBotScreen";
import { TelegramProvider } from "./telegram/context";
import { fakeTelegram } from "./test/fakes";

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const EDIT_ID = "33333333-3333-4333-8333-333333333333";

/**
 * Фейковый API: пустой список книг, пустая структура главам и текст одной главы,
 * сеть не используется. Ответ зависит от пути, поэтому экраны «Главы» и «Глава»
 * получают валидные данные, а не список книг.
 */
const fakeClient = (): ApiClient =>
  new ApiClient({
    getInitData: () => "test-init-data",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      let body: string;
      if (url === "/api/dictation/texts" && method === "GET") {
        body = JSON.stringify({ items: [] });
      } else if (/^\/api\/books\/[^/]+\/chapters$/u.test(url)) {
        body = JSON.stringify({
          book: {
            id: BOOK_ID,
            title: "Тестовая книга",
            isActive: true,
            createdAt: "2026-02-14T10:00:00.000Z",
          },
          activeChapterId: null,
          chapters: [],
          totalWords: 0,
        });
      } else if (/^\/api\/chapters\/[^/]+\/activate$/u.test(url)) {
        body = JSON.stringify({
          structure: {
            book: {
              id: BOOK_ID,
              title: "Тестовая книга",
              isActive: true,
              createdAt: "2026-02-14T10:00:00.000Z",
            },
            activeChapterId: CHAPTER_ID,
            chapters: [
              {
                id: CHAPTER_ID,
                title: "Тестовая глава",
                position: 0,
                wordCount: 2,
              },
            ],
            totalWords: 2,
          },
          activeChapterId: CHAPTER_ID,
        });
      } else if (/^\/api\/edits\/[^/]+$/u.test(url)) {
        body = JSON.stringify({
          editId: EDIT_ID,
          chapterTitle: "Тестовая глава",
          summary: "Сократить первый абзац.",
          fragment: {
            paragraphIndex: 0,
            before: "Текст главы.",
            after: "Текст.",
          },
        });
      } else if (/^\/api\/chapters\/[^/]+$/u.test(url)) {
        body = JSON.stringify({
          book: {
            id: BOOK_ID,
            title: "Тестовая книга",
            isActive: true,
            createdAt: "2026-02-14T10:00:00.000Z",
          },
          chapter: {
            id: CHAPTER_ID,
            title: "Тестовая глава",
            position: 0,
            text: "Текст главы.",
            wordCount: 2,
          },
          activeChapterId: CHAPTER_ID,
        });
      } else {
        body = JSON.stringify({ books: [], activeBookId: null });
      }
      return { ok: true, status: 200, text: async () => body } as Response;
    },
  });

async function open(path: string): Promise<ReturnType<typeof createMemoryRouter>> {
  // В одном тесте проверяется несколько путей — предыдущий рендер снимаем,
  // чтобы заголовки не дублировались в DOM.
  cleanup();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <ApiClientProvider client={fakeClient()}>
      <QueryClientProvider client={createAppQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiClientProvider>,
  );
  return router;
}

const expectRedirect = async (path: string): Promise<void> => {
  const router = await open(path);
  await waitFor(() => expect(router.state.location.pathname).toBe(PATHS.books));
  expect(await screen.findByRole("heading", { level: 1, name: "Книги" })).toBeInTheDocument();
};

describe("маршруты мини-приложения", () => {
  it("объявляет все обязательные маршруты", () => {
    const declared = routes.map((route) => route.path);
    for (const path of [
      "/books",
      "/books/:bookId/chapters",
      "/chapters/:chapterId",
      "/chapters/:chapterId/dictate",
      "/chapters/:chapterId/edit",
      "/edits/:editId",
      "/export",
      "/drafts",
      "*",
    ]) {
      expect(declared).toContain(path);
    }
  });

  it("неизвестный маршрут ведёт на /books", async () => {
    await expectRedirect("/unknown/screen");
  });

  it("корень и неполные пути ведут на /books", async () => {
    await expectRedirect("/");
    await expectRedirect("/chapters");
    await expectRedirect("/edits");
  });

  it("невалидный или отсутствующий id ведёт на родительский экран", async () => {
    await expectRedirect("/books/not-a-uuid/chapters");
    await expectRedirect("/chapters/not-a-uuid");
    await expectRedirect("/chapters/not-a-uuid/dictate");
    await expectRedirect("/chapters/not-a-uuid/edit");
    await expectRedirect("/edits/not-a-uuid");
  });

  it("открывает экран «Главы» с возвратом к книгам", async () => {
    await open(PATHS.chapters(BOOK_ID));
    expect(await screen.findByRole("heading", { level: 1, name: "Главы" })).toBeInTheDocument();
    expect(await screen.findByText("Тестовая книга")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
  });

  it("открывает экран «Глава» с возвратом к главам книги", async () => {
    await open(PATHS.chapter(CHAPTER_ID));

    expect(await screen.findByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    // Название главы и книги приходят из GET /api/chapters/:chapterId.
    expect(await screen.findByText("Тестовая глава")).toBeInTheDocument();
    expect(screen.getByText("Тестовая книга")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к главам книги" })).toHaveAttribute(
      "href",
      PATHS.chapters(BOOK_ID),
    );
  });

  it("открывает диктовку с возвратом к главе", async () => {
    await open(PATHS.dictate(CHAPTER_ID));
    expect(await screen.findByRole("heading", { level: 1, name: "Диктовка" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к главе" })).toHaveAttribute(
      "href",
      PATHS.chapter(CHAPTER_ID),
    );
  });

  it("открывает правку главы и предпросмотр правки", async () => {
    await open(PATHS.edit(CHAPTER_ID));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Правка главы" }),
    ).toBeInTheDocument();
    // Глава из URL активируется: инструкция относится именно к ней.
    const textTab = await screen.findByRole("tab", { name: "Текстом" });
    const voiceTab = screen.getByRole("tab", { name: "Голосом" });
    expect(textTab.closest(".edit__tabs")).not.toBeNull();
    expect(voiceTab).toHaveClass("edit__tab", "edit__tab--active");
    expect(textTab).toHaveClass("edit__tab");
    expect(document.getElementById("edit-voice-panel")).toHaveClass("edit__panel");
    expect(document.getElementById("edit-text-panel")).toHaveAttribute("hidden");
    expect(screen.getByRole("link", { name: "Назад к главе" })).toHaveAttribute(
      "href",
      PATHS.chapter(CHAPTER_ID),
    );
  });

  it("открывает предпросмотр правки по editId", async () => {
    await open(PATHS.editPreview(EDIT_ID));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    const summary = await screen.findByText("Сократить первый абзац.");
    expect(summary).toHaveClass("edit-preview__summary");
    expect(document.querySelector(".edit-preview")).not.toBeNull();
    expect(
      document.querySelectorAll(".edit-preview__fragment-part--before"),
    ).toHaveLength(1);
    expect(
      document.querySelectorAll(".edit-preview__fragment-part--after"),
    ).toHaveLength(1);
    expect(document.querySelectorAll(".edit-preview__fragment-text")).toHaveLength(2);
  });

  it("открывает экспорт", async () => {
    await open(PATHS.export);
    expect(await screen.findByRole("heading", { level: 1, name: "Экспорт" })).toBeInTheDocument();
    expect(await screen.findByText("Нет книг для экспорта")).toBeInTheDocument();
    expect(document.querySelector("form.export")).not.toBeNull();
    expect(document.querySelector(".state--empty")).not.toBeNull();
  });

  it("открывает экран «Черновики» с возвратом к книгам", async () => {
    await open(PATHS.drafts);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const emptyTitle = await screen.findByText("Черновиков пока нет");
    expect(emptyTitle.closest(".state")).toHaveClass("state", "state--empty");
    expect(screen.getByRole("link", { name: "К книгам" })).toHaveClass(
      "button",
      "button--secondary",
    );
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
  });

  it("показывает стартовый экран «Откройте из бота» в стиле карточек", () => {
    cleanup();
    render(
      <TelegramProvider context={fakeTelegram("")}>
        <OpenFromBotScreen />
      </TelegramProvider>,
    );
    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Откройте из бота",
    });
    expect(heading).toHaveAttribute("id", "open-from-bot-title");
    expect(screen.getByRole("main")).toHaveAttribute(
      "aria-labelledby",
      "open-from-bot-title",
    );
    const start = screen.getByRole("region", { name: "Откройте из бота" });
    expect(start).toHaveClass("open-from-bot");
    expect(start).toHaveAttribute("aria-describedby", "open-from-bot-text");
    expect(screen.getByText(/Приложение работает внутри Telegram/u)).toHaveClass(
      "open-from-bot__text",
    );
  });

  it("показывает ссылку «Черновики» на экранах «Книги», «Глава» и «Диктовка»", async () => {
    for (const path of [
      PATHS.books,
      PATHS.chapter(CHAPTER_ID),
      PATHS.dictate(CHAPTER_ID),
    ]) {
      await open(path);
      const link = await screen.findByRole("link", { name: "Черновики" });
      expect(link).toHaveAttribute("href", PATHS.drafts);
    }
  });
});
