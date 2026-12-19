import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { TEST_SESSION_RESPONSE } from "./test/session";

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const EDIT_ID = "33333333-3333-4333-8333-333333333333";

/**
 * Фейковый API: пустой список книг, пустая структура главам и текст одной главы,
 * сеть не используется. Ответ зависит от пути, поэтому «Оглавление» и
 * «Глава» получают валидные данные, а не пустоту.
 */
const fakeClient = (textItems: unknown[] = []): ApiClient =>
  new ApiClient({
    getInitData: () => "test-init-data",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      let body: string;
      if (url === "/api/session" && method === "GET") {
        body = JSON.stringify(TEST_SESSION_RESPONSE);
      } else if (url === "/api/dictation/texts" && method === "GET") {
        body = JSON.stringify({ items: textItems });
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

async function open(
  path: string,
  client: ApiClient = fakeClient(),
): Promise<ReturnType<typeof createMemoryRouter>> {
  // В одном тесте проверяется несколько путей — предыдущий рендер снимаем,
  // чтобы заголовки не дублировались в DOM.
  cleanup();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <ApiClientProvider client={client}>
      <QueryClientProvider client={createAppQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiClientProvider>,
  );
  return router;
}

const expectRedirect = async (path: string): Promise<void> => {
  const router = await open(path);
  await waitFor(() => expect(router.state.location.pathname).toBe(PATHS.toc));
  expect(
    await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
  ).toBeInTheDocument();
};

describe("маршруты мини-приложения", () => {
  it("объявляет все обязательные маршруты", () => {
    const declared = routes.flatMap(function paths(route): Array<string | undefined> {
      return [route.path, ...(route.children ?? []).flatMap(paths)];
    });
    for (const path of [
      "/",
      "/toc",
      "/books",
      "/books/:bookId",
      "/books/:bookId/chapters",
      "/chapters/:chapterId",
      "/dictation",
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

  it("неизвестный маршрут ведёт в «Оглавление»", async () => {
    await expectRedirect("/unknown/screen");
  });

  it("корень открывает основной экран «Глава» для активной главы из сессии", async () => {
    await open(PATHS.home);

    expect(await screen.findByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Тестовая глава" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Позиция 1 · 2 слова")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Все главы →" })).toHaveAttribute(
      "href",
      PATHS.toc,
    );
    // Корневой экран — основной: кнопки возврата у него нет.
    expect(screen.queryByRole("link", { name: /Назад/u })).toBeNull();
  });

  it("неполные пути ведут в «Оглавление»", async () => {
    await expectRedirect("/chapters");
    await expectRedirect("/edits");
  });

  it("невалидный или отсутствующий id ведёт на родительский экран", async () => {
    await expectRedirect("/books/not-a-uuid/chapters");

    // Невалидный id главы или правки ведёт на основной экран «Глава» (`/`).
    for (const path of [
      "/chapters/not-a-uuid",
      "/chapters/not-a-uuid/edit",
      "/edits/not-a-uuid",
    ]) {
      const router = await open(path);
      await waitFor(() => expect(router.state.location.pathname).toBe(PATHS.home));
      await waitFor(() => {
        expect(
          screen.getByRole("heading", { level: 1, name: "Глава" }),
          path,
        ).toBeInTheDocument();
      });
      cleanup();
    }
  });

  it("старые /books и /books/:bookId/chapters редиректят на /toc", async () => {
    for (const path of [
      "/books",
      `/books/${BOOK_ID}`,
      `/books/${BOOK_ID}/chapters`,
      "/books/not-a-uuid/chapters",
    ]) {
      const router = await open(path);
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(PATHS.toc);
      });
      expect(
        await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
      ).toBeInTheDocument();
      cleanup();
    }
  });

  it("открывает экран «Глава» с возвратом к главам книги", async () => {
    await open(PATHS.chapter(CHAPTER_ID));

    expect(await screen.findByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    // Название главы и книги приходят из GET /api/chapters/:chapterId.
    expect(await screen.findByText("Тестовая глава")).toBeInTheDocument();
    expect(screen.getByText("Тестовая книга")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к главам книги" })).toHaveAttribute(
      "href",
      PATHS.toc,
    );
  });

  it("открывает диктовку с возвратом к главе и редиректит старый путь", async () => {
    for (const path of [PATHS.dictation, PATHS.dictate(CHAPTER_ID), "/chapters/not-a-uuid/dictate"]) {
      const router = await open(path);
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(PATHS.dictation);
      });
      expect(
        await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Назад к главе" })).toHaveAttribute(
        "href",
        PATHS.home,
      );
      cleanup();
    }
  });

  it("открывает шторку правки главы поверх главы", async () => {
    await open(PATHS.edit(CHAPTER_ID));
    const dialog = await screen.findByRole("dialog", { name: "Правка главы" });
    expect(
      await within(dialog).findByRole("heading", { level: 2, name: "Правка главы" }),
    ).toBeInTheDocument();
    // Шторка открыта поверх экрана «Глава».
    expect(screen.getByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    // Глава из URL активируется: инструкция относится именно к ней.
    const textTab = await within(dialog).findByRole("tab", { name: "Текстом" });
    const voiceTab = within(dialog).getByRole("tab", { name: "Голосом" });
    expect(textTab.closest(".tabs--segmented")).not.toBeNull();
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
    expect(textTab).toHaveAttribute("aria-selected", "false");
    const textPanelId = textTab.getAttribute("aria-controls") ?? "";
    const voicePanelId = voiceTab.getAttribute("aria-controls") ?? "";
    expect(document.getElementById(voicePanelId)).toHaveClass(
      "tabs__panel",
      "edit__panel",
    );
    expect(document.getElementById(textPanelId)).toHaveAttribute("hidden");
    expect(within(dialog).getByRole("button", { name: "Закрыть" })).toBeInTheDocument();
  });

  it("открывает шторку предпросмотра правки по editId", async () => {
    await open(PATHS.editPreview(EDIT_ID));
    const dialog = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    expect(
      await within(dialog).findByRole("heading", {
        level: 2,
        name: "Предпросмотр правки",
      }),
    ).toBeInTheDocument();
    const summary = await within(dialog).findByText("Сократить первый абзац.");
    expect(summary).toHaveClass("edit-preview__summary");
    expect(dialog.querySelector(".edit-preview")).not.toBeNull();
    expect(
      dialog.querySelectorAll(".edit-preview__fragment-part--before"),
    ).toHaveLength(1);
    expect(
      dialog.querySelectorAll(".edit-preview__fragment-part--after"),
    ).toHaveLength(1);
    expect(dialog.querySelectorAll(".edit-preview__fragment-text")).toHaveLength(2);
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

  it("показывает ссылку «Черновики» на «Книгах» и «Диктовке», а на «Главе» — «Правка главы»", async () => {
    for (const path of [PATHS.books, PATHS.dictation]) {
      await open(path);
      const link = await screen.findByRole("link", { name: "Черновики" });
      expect(link).toHaveAttribute("href", PATHS.drafts);
      cleanup();
    }
    await open(PATHS.chapter(CHAPTER_ID));
    const editLink = await screen.findByRole("link", { name: "Правка главы" });
    expect(editLink).toHaveAttribute("href", PATHS.edit(CHAPTER_ID));
  });

  it("оборачивает экраны оболочкой TMA и открывает меню-переплёт со счётчиком черновиков", async () => {
    const user = userEvent.setup();
    const router = await open(PATHS.toc, fakeClient([{ id: "1" }, { id: "2" }, { id: "3" }]));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Тихая книга")).toHaveClass(
      "tma-header__book",
    );
    const menu = screen.getByRole("button", { name: "Открыть меню блокнота" });
    expect(menu).toHaveAttribute("aria-expanded", "false");

    await user.click(menu);
    const dialog = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(menu).toHaveAttribute("aria-expanded", "true");
    const chapterLink = within(dialog).getByRole("link", { name: "Глава" });
    expect(chapterLink).toHaveAttribute("href", `/chapters/${CHAPTER_ID}`);
    const draftsLink = within(dialog).getByRole("link", { name: "Черновики" });
    expect(draftsLink).toHaveAttribute("href", PATHS.drafts);
    await waitFor(() => {
      expect(within(draftsLink).getByText("3")).toHaveClass(
        "binding-drawer__count",
      );
    });
    expect(within(dialog).getByRole("link", { name: "Оглавление" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(dialog).getByRole("link", { name: "Оглавление" })).toHaveAttribute(
      "href",
      PATHS.toc,
    );
    expect(within(dialog).getByRole("link", { name: "Экспорт" })).toHaveAttribute(
      "href",
      PATHS.export,
    );

    await user.click(within(dialog).getByRole("link", { name: "Оглавление" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(router.state.location.pathname).toBe(PATHS.toc);
  });

  it("не выводит initData в DOM на старых маршрутах", async () => {
    for (const path of [
      PATHS.home,
      PATHS.toc,
      "/books",
      `/books/${BOOK_ID}/chapters`,
      PATHS.chapter(CHAPTER_ID),
      PATHS.dictation,
      PATHS.dictate(CHAPTER_ID),
      PATHS.edit(CHAPTER_ID),
      PATHS.editPreview(EDIT_ID),
      PATHS.export,
      PATHS.drafts,
    ]) {
      await open(path);
      expect(await screen.findByRole("heading", { level: 1 })).toBeInTheDocument();
      expect(document.documentElement.outerHTML).not.toContain("test-init-data");
      cleanup();
    }
  });
});
