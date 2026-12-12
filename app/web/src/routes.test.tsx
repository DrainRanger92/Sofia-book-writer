import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { PATHS, routes } from "./routes";

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const EDIT_ID = "33333333-3333-4333-8333-333333333333";

async function open(path: string): Promise<ReturnType<typeof createMemoryRouter>> {
  // В одном тесте проверяется несколько путей — предыдущий рендер снимаем,
  // чтобы заголовки не дублировались в DOM.
  cleanup();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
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
    expect(screen.getByRole("link", { name: "Назад" })).toHaveAttribute("href", PATHS.books);
  });

  it("открывает экран «Глава»", async () => {
    await open(PATHS.chapter(CHAPTER_ID));
    expect(await screen.findByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
  });

  it("открывает диктовку с возвратом к главе", async () => {
    await open(PATHS.dictate(CHAPTER_ID));
    expect(await screen.findByRole("heading", { level: 1, name: "Диктовка" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад" })).toHaveAttribute(
      "href",
      PATHS.chapter(CHAPTER_ID),
    );
  });

  it("открывает правку главы и предпросмотр правки", async () => {
    await open(PATHS.edit(CHAPTER_ID));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Правка голосом" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад" })).toHaveAttribute(
      "href",
      PATHS.chapter(CHAPTER_ID),
    );
  });

  it("открывает предпросмотр правки по editId", async () => {
    await open(PATHS.editPreview(EDIT_ID));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
  });

  it("открывает экспорт", async () => {
    await open(PATHS.export);
    expect(await screen.findByRole("heading", { level: 1, name: "Экспорт" })).toBeInTheDocument();
  });
});
