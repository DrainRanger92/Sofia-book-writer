/**
 * e2e TMA (009/T-017): единое «Оглавление» на настоящем HTTP API.
 *
 * Проверяются создание и переименование книги (`PATCH /api/books/:id`),
 * пустые состояния книг и глав, добавление/переименование/перемещение/выбор
 * и удаление глав и книг с инлайн-подтверждением, а также обновление
 * активной книги. Внешние порты, сеть и токены не используются.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  BooksResponse,
  ChapterStructure,
} from "@contracts";
import { PATHS } from "../paths";
import {
  createBookViaApi,
  createChapterViaApi,
  createObservedClient,
  expectCleanLogs,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  openTma,
  useTmaFixture,
} from "./e2e-harness";

const fixture = useTmaFixture();

function bookRow(title: string): HTMLElement {
  const rows = screen
    .getAllByText(title)
    .map((node) => node.closest("li"))
    .filter((row): row is HTMLLIElement => row !== null);
  if (rows.length === 0) {
    throw new Error(`e2e: не найдена карточка книги «${title}»`);
  }
  return rows[0]!;
}

function chapterRow(title: string): HTMLElement {
  const rows = screen
    .getAllByText(title)
    .map((node) => node.closest("li"))
    .filter((row): row is HTMLLIElement => row !== null);
  if (rows.length === 0) {
    throw new Error(`e2e: не найдена строка главы «${title}»`);
  }
  return rows[0]!;
}

function chapterTitlesInOrder(): string[] {
  return Array.from(document.querySelectorAll(".chapter__title")).map(
    (node) => node.textContent ?? "",
  );
}

describe("e2e TMA: «Оглавление»", () => {
  it("создаёт книгу, переименовывает её через PATCH, добавляет и переименовывает главы, перемещает и выбирает активную", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { client, requests } = createObservedClient(
      f.server,
      f.aliceInitData,
    );
    openTma({ fixture: f, client, initialEntries: [PATHS.toc] });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();

    // Пустое состояние книги: создание через форму «Новая книга».
    await user.click(screen.getByRole("button", { name: "Новая книга" }));
    const newBookDialog = await screen.findByRole("dialog", {
      name: "Новая книга",
    });
    await user.type(
      within(newBookDialog).getByLabelText("Название книги"),
      "Роман",
    );
    await user.click(
      within(newBookDialog).getByRole("button", { name: "Создать" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(bookRow("Роман")).toBeInTheDocument();
    });
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(
      within(bookRow("Роман")).getByText("Глав: 0 · Всего: 0 слов"),
    ).toBeInTheDocument();

    // Переименование книги: PATCH /api/books/:id без Idempotency-Key.
    await user.click(
      within(bookRow("Роман")).getByRole("button", {
        name: "Переименовать книгу «Роман»",
      }),
    );
    const renameBookDialog = await screen.findByRole("dialog", {
      name: "Переименовать книгу",
    });
    const bookTitleInput = within(renameBookDialog).getByLabelText(
      "Новое название книги",
    );
    expect(bookTitleInput).toHaveValue("Роман");
    await user.clear(bookTitleInput);
    await user.type(bookTitleInput, "Роман новый");
    await user.click(
      within(renameBookDialog).getByRole("button", { name: "Сохранить" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(bookRow("Роман новый")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByText("Роман")).toBeNull();
    });

    const booksAfterRename = await f.aliceClient.get<BooksResponse>(
      "/api/books",
    );
    const book = booksAfterRename.books[0];
    expect(book?.title).toBe("Роман новый");
    expect(book?.isActive).toBe(true);
    const patchBook = requests.find(
      (entry) =>
        entry.method === "PATCH" &&
        entry.path === `/api/books/${book?.id ?? ""}`,
    );
    expect(patchBook?.status).toBe(200);

    // Три главы через форму добавления; новая глава сразу становится активной.
    for (const title of ["Начало", "Середина", "Финал"]) {
      const row = bookRow("Роман новый");
      const addButton =
        title === "Начало"
          ? within(row).getByRole("button", {
              name: "Добавить первую главу",
            })
          : within(row).getByRole("button", {
              name: /^Добавить главу/u,
            });
      await user.click(addButton);
      const chapterDialog = await screen.findByRole("dialog", {
        name: "Добавить главу",
      });
      await user.type(
        within(chapterDialog).getByLabelText("Название главы"),
        title,
      );
      await user.click(
        within(chapterDialog).getByRole("button", { name: "Добавить главу" }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      expect(await screen.findByText(title)).toBeInTheDocument();
    }
    expect(chapterTitlesInOrder()).toEqual(["Начало", "Середина", "Финал"]);
    expect(
      within(chapterRow("Финал")).getByText("Активная"),
    ).toBeInTheDocument();
    expect(
      within(bookRow("Роман новый")).getByText("Глав: 3 · Всего: 0 слов"),
    ).toBeInTheDocument();

    // Переименование главы.
    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Переименовать главу «Начало»",
      }),
    );
    const renameChapterDialog = await screen.findByRole("dialog", {
      name: "Переименовать главу",
    });
    const chapterTitleInput = within(renameChapterDialog).getByLabelText(
      "Новое название главы",
    );
    expect(chapterTitleInput).toHaveValue("Начало");
    await user.clear(chapterTitleInput);
    await user.type(chapterTitleInput, "Пролог");
    await user.click(
      within(renameChapterDialog).getByRole("button", { name: "Сохранить" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(await screen.findByText("Пролог")).toBeInTheDocument();
    expect(chapterTitlesInOrder()).toEqual(["Пролог", "Середина", "Финал"]);
    expect(
      requests.some(
        (entry) =>
          entry.method === "PATCH" &&
          entry.path.startsWith("/api/chapters/") &&
          entry.status === 200,
      ),
    ).toBe(true);

    // Перемещение «выше»/«ниже»: позиции 0…N-1 и границы списка.
    const bookId = book?.id ?? "";
    expect(
      within(chapterRow("Пролог")).getByRole("button", { name: /^Выше/u }),
    ).toBeDisabled();
    expect(
      within(chapterRow("Финал")).getByRole("button", { name: /^Ниже/u }),
    ).toBeDisabled();
    await user.click(
      within(chapterRow("Пролог")).getByRole("button", { name: /^Ниже/u }),
    );
    await waitFor(() => {
      expect(chapterTitlesInOrder()).toEqual(["Середина", "Пролог", "Финал"]);
    });
    let structure = await f.aliceClient.get<ChapterStructure>(
      `/api/books/${bookId}/chapters`,
    );
    expect(structure.chapters.map((entry) => entry.position)).toEqual([0, 1, 2]);
    expect(
      within(chapterRow("Пролог")).getByRole("button", { name: /^Выше/u }),
    ).toBeEnabled();

    await user.click(
      within(chapterRow("Пролог")).getByRole("button", { name: /^Выше/u }),
    );
    await waitFor(() => {
      expect(chapterTitlesInOrder()).toEqual(["Пролог", "Середина", "Финал"]);
    });
    structure = await f.aliceClient.get<ChapterStructure>(
      `/api/books/${bookId}/chapters`,
    );
    expect(structure.chapters.map((entry) => entry.position)).toEqual([0, 1, 2]);

    // Выбор активной главы: активной становится «Середина» вместо «Финал».
    await user.click(
      within(chapterRow("Середина")).getByRole("button", {
        name: /^Сделать активной/u,
      }),
    );
    await waitFor(() => {
      expect(
        within(chapterRow("Середина")).getByText("Активная"),
      ).toBeInTheDocument();
    });
    expect(
      within(chapterRow("Финал")).queryByText("Активная"),
    ).toBeNull();
    structure = await f.aliceClient.get<ChapterStructure>(
      `/api/books/${bookId}/chapters`,
    );
    expect(
      structure.chapters.find((entry) => entry.title === "Середина")?.id,
    ).toBe(structure.activeChapterId);

    // Открытие главы активирует её и ведёт на основной экран «Глава».
    await user.click(
      within(chapterRow("Пролог")).getByRole("button", { name: /^Открыть/u }),
    );
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Пролог" }),
    ).toBeInTheDocument();

    expectCleanLogs(
      f,
      [
        "Роман",
        "Роман новый",
        "Начало",
        "Пролог",
        "Середина",
        "Финал",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("выбирает активную книгу, удаляет главу и книги с подтверждением и показывает пустое состояние", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const first = await createBookViaApi(f.aliceClient, "Первая книга");
    await createChapterViaApi(f.aliceClient, first.id, "Глава один");
    await createBookViaApi(f.aliceClient, "Вторая книга");
    await createChapterViaApi(f.aliceClient, first.id, "Ещё глава");

    openTma({ fixture: f, initialEntries: [PATHS.toc] });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(bookRow("Первая книга")).toBeInTheDocument();
      expect(bookRow("Вторая книга")).toBeInTheDocument();
    });
    // Активной стала последняя созданная книга (создание главы у первой её не меняло).
    await waitFor(() => {
      expect(
        bookRow("Вторая книга").querySelector(".book__badge"),
      ).toHaveTextContent("Активная");
    });

    // Выбор активной книги обновляет сервер и шапку.
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: /^Выбрать книгу/u,
      }),
    );
    await waitFor(() => {
      expect(
        bookRow("Первая книга").querySelector(".book__badge"),
      ).toHaveTextContent("Активная");
    });
    expect(bookRow("Вторая книга").querySelector(".book__badge")).toBeNull();
    const booksAfterSelect = await f.aliceClient.get<BooksResponse>(
      "/api/books",
    );
    expect(
      booksAfterSelect.books.find((book) => book.id === first.id)?.isActive,
    ).toBe(true);
    await waitFor(() => {
      expect(document.querySelector(".tma-header__book")?.textContent).toBe(
        "Первая книга",
      );
    });

    // Удаление главы: инлайн-подтверждение «Да» и опустевшая книга.
    await user.click(
      within(chapterRow("Глава один")).getByRole("button", {
        name: "Удалить главу «Глава один»",
      }),
    );
    const chapterDeleteRow = chapterRow("Глава один");
    expect(within(chapterDeleteRow).getByText("Удалить?")).toBeInTheDocument();
    await user.click(
      within(chapterDeleteRow).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Глава один")).toBeNull();
    });
    expect(await screen.findByText("Ещё глава")).toBeInTheDocument();

    await user.click(
      within(chapterRow("Ещё глава")).getByRole("button", {
        name: "Удалить главу «Ещё глава»",
      }),
    );
    const lastChapterRow = chapterRow("Ещё глава");
    await user.click(
      within(lastChapterRow).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Ещё глава")).toBeNull();
    });
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();

    // Удаление книг: вторая книга, затем последняя даёт пустое состояние.
    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", {
        name: "Удалить книгу «Вторая книга»",
      }),
    );
    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Вторая книга")).toBeNull();
    });

    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(
      (await f.aliceClient.get<BooksResponse>("/api/books")).books,
    ).toEqual([]);

    expectCleanLogs(
      f,
      [
        "Первая книга",
        "Вторая книга",
        "Глава один",
        "Ещё глава",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
