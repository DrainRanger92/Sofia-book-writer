import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { App } from "../App";
import { bookPath, createBooksApi } from "../api/books";
import { createChaptersApi } from "../api/chapters";
import { ApiClient, IDEMPOTENCY_HEADER, INIT_DATA_HEADER } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { dictationTextsQueryKey } from "../api/dictation-texts";
import { createAppQueryClient, queryKeys } from "../api/query";
import { TelegramProvider } from "../telegram/context";
import { BooksScreen } from "./BooksScreen";
import {
  apiError,
  deferred,
  fakeTelegram,
  jsonResponse,
  TEST_INIT_DATA,
  type Deferred,
} from "../test/fakes";
import { TEST_SESSION_INFO, withTestSession } from "../test/session";

/**
 * Компонентные тесты экрана «Книги» (T-007) на фейковом API.
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl`, который отвечает
 * детерминированно и ведёт себя как сервер книг (список владельца, создание,
 * переключение активной книги). Поэтому проверяется и UI, и реальный путь
 * клиента: заголовок `initData`, `Idempotency-Key`, блокировка кнопки.
 */

const BOOK_A = "11111111-1111-4111-8111-111111111111";
const BOOK_B = "22222222-2222-4222-8222-222222222222";

const idFor = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

interface TestBook {
  id: string;
  title: string;
  isActive: boolean;
  createdAt: string;
}

const book = (id: string, title: string, isActive = false): TestBook => ({
  id,
  title,
  isActive,
  createdAt: "2026-02-14T10:00:00.000Z",
});

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

/** Фейковый сервер книг: та же семантика, что у `/api/books`, без базы и сети. */
class FakeBooksServer {
  books: TestBook[];
  readonly calls: RecordedCall[] = [];
  /** Подмена ответа списка: ошибка сети, 401 или задержка. */
  listOverride: (() => Promise<Response> | Response) | null = null;
  /** Пока не разрешена, `POST /api/books` не отвечает: кнопка должна быть занята. */
  createGate: Deferred<void> | null = null;
  /** Пока не разрешена, `DELETE /api/books/:bookId` не отвечает. */
  deleteGate: Deferred<void> | null = null;
  failCreates = false;
  failActivates = false;
  failDeletes = false;
  deleteOverride: (() => Promise<Response> | Response) | null = null;
  private nextId = 100;

  constructor(books: TestBook[] = []) {
    this.books = books.map((entry) => ({ ...entry }));
  }

  get activeBookId(): string | null {
    return this.books.find((entry) => entry.isActive)?.id ?? null;
  }

  snapshot(): { books: TestBook[]; activeBookId: string | null } {
    return {
      books: this.books.map((entry) => ({ ...entry })),
      activeBookId: this.activeBookId,
    };
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body: unknown =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    this.calls.push({ method, url, headers, body });

    if (method === "GET" && url === "/api/books") {
      if (this.listOverride) {
        return this.listOverride();
      }
      return jsonResponse({
        books: this.books,
        activeBookId: this.activeBookId,
      });
    }

    if (method === "POST" && url === "/api/books") {
      if (this.createGate) {
        await this.createGate.promise;
      }
      if (this.failCreates) {
        return apiError(500, "internal_error", "Не удалось сохранить книгу.");
      }
      this.nextId += 1;
      const created = book(
        idFor(this.nextId),
        (body as { title: string }).title,
        true,
      );
      this.books = this.books.map((entry) => ({ ...entry, isActive: false }));
      this.books.push(created);
      return jsonResponse({ book: created, activeBookId: created.id }, 201);
    }

    const deleteBook = /^\/api\/books\/([^/]+)$/u.exec(url);
    if (method === "DELETE" && deleteBook) {
      if (this.deleteGate) {
        await this.deleteGate.promise;
      }
      if (this.deleteOverride) {
        return this.deleteOverride();
      }
      if (this.failDeletes) {
        return apiError(503, "tma_unavailable", "Сервис временно недоступен.");
      }
      const bookId = decodeURIComponent(deleteBook[1] ?? "");
      const removed = this.books.find((entry) => entry.id === bookId);
      if (!removed) {
        return apiError(404, "not_found", "Не найдено.");
      }
      this.books = this.books
        .filter((entry) => entry.id !== bookId)
        .map((entry) =>
          removed.isActive ? { ...entry, isActive: false } : entry,
        );
      return jsonResponse(null, 204);
    }

    const activate = /^\/api\/books\/([^/]+)\/activate$/u.exec(url);
    if (method === "POST" && activate) {
      if (this.failActivates) {
        return apiError(500, "internal_error", "Не удалось переключить книгу.");
      }
      const target = this.books.find((entry) => entry.id === activate[1]);
      if (!target) {
        return apiError(404, "not_found", "Не найдено.");
      }
      this.books = this.books.map((entry) => ({
        ...entry,
        isActive: entry.id === target.id,
      }));
      return jsonResponse({
        book: { ...target, isActive: true },
        activeBookId: target.id,
      });
    }

    return apiError(404, "not_found", "Не найдено.");
  };
}

interface RenderOptions {
  initData?: string;
}

/** Открывает мини-приложение на `/books` с фейковым API и Telegram-контекстом. */
function renderApp(
  server: FakeBooksServer,
  options: RenderOptions = {},
): void {
  const initData = options.initData ?? TEST_INIT_DATA;
  const client = new ApiClient({
    getInitData: () => initData,
    fetchImpl: withTestSession(server.fetch as typeof fetch),
  });
  window.history.pushState({}, "", "/books");
  render(<App telegram={fakeTelegram(initData)} client={client} />);
}

/**
 * Рендер экрана «Книги» с доступом к `QueryClient` теста: так проверяются
 * удаление структуры и инвалидация кэша черновиков, которые экран не читает.
 */
function renderBooksWithCache(
  server: FakeBooksServer,
  queryClient: ReturnType<typeof createAppQueryClient>,
): void {
  const client = new ApiClient({
    getInitData: () => TEST_INIT_DATA,
    fetchImpl: withTestSession(server.fetch as typeof fetch),
  });
  render(
    <TelegramProvider context={fakeTelegram(TEST_INIT_DATA)}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/books"]}>
            <Routes>
              <Route path="/books" element={<BooksScreen />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
}

/** Строка списка по точному названию книги. */
function bookRow(title: string): HTMLElement {
  const row = screen
    .getAllByRole("listitem")
    .find((item) => within(item).queryByText(title) !== null);
  if (!row) {
    throw new Error(`В списке нет книги «${title}».`);
  }
  return row;
}

const createCalls = (server: FakeBooksServer): RecordedCall[] =>
  server.calls.filter(
    (call) => call.method === "POST" && call.url === "/api/books",
  );

const deleteCalls = (server: FakeBooksServer): RecordedCall[] =>
  server.calls.filter((call) => call.method === "DELETE");

describe("экран «Книги»: список и пустое состояние", () => {
  it("загружает GET /api/books, показывает названия и активную книгу", async () => {
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);

    expect(screen.getByRole("status")).toHaveTextContent("Загрузка книг…");
    expect(await screen.findByText("Первая книга")).toBeInTheDocument();
    expect(screen.getByText("Вторая книга")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    const activeRow = bookRow("Первая книга");
    expect(within(activeRow).getByText("Активная")).toBeInTheDocument();
    expect(within(bookRow("Вторая книга")).queryByText("Активная")).toBeNull();

    const listCall = server.calls.find((call) => call.method === "GET");
    expect(listCall?.url).toBe("/api/books");
    expect(listCall?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    // Владелец не передаётся из UI: сервер фильтрует книги по подписи.
    expect(listCall?.url).not.toMatch(/owner|author|user/u);
  });

  it("показывает ровно те книги, которые вернул API владельца", async () => {
    // Сервер отдаёт только книги автора из проверенной подписи; UI не
    // дозапрашивает чужие книги и не фильтрует список сам.
    const server = new FakeBooksServer([book(BOOK_A, "Моя книга", true)]);

    renderApp(server);

    expect(await screen.findByText("Моя книга")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText("Чужая книга")).toBeNull();
  });

  it("пустой список показывает «У вас пока нет книг» и фокусирует форму", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer();

    renderApp(server);

    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Создать книгу" }));
    expect(screen.getByLabelText("Название книги")).toHaveFocus();
  });

  it("длинный список прокручивается без жёсткого лимита", async () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      book(idFor(index + 1), `Книга ${index + 1}`, index === 0),
    );
    const server = new FakeBooksServer(many);

    renderApp(server);

    expect(await screen.findByText("Книга 60")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(60);
    expect(screen.getByText("Книга 1")).toBeInTheDocument();
  });
});

describe("экран «Книги»: создание", () => {
  it("создаёт книгу под Idempotency-Key и делает её активной", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Старая книга", true)]);

    renderApp(server);
    await screen.findByText("Старая книга");

    await user.type(screen.getByLabelText("Название книги"), "Новая книга");
    await user.click(screen.getByRole("button", { name: "Создать" }));

    await waitFor(() => {
      expect(bookRow("Новая книга")).toBeInTheDocument();
    });

    const row = bookRow("Новая книга");
    expect(within(row).getByText("Активная")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByLabelText("Название книги")).toHaveValue("");
    expect(server.books).toHaveLength(2);

    const [call] = createCalls(server);
    expect(call?.body).toEqual({ title: "Новая книга" });
    expect(call?.headers.get(IDEMPOTENCY_HEADER)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    const created = server.books.find((entry) => entry.title === "Новая книга");
    expect(server.snapshot().activeBookId).toBe(created?.id);
    expect(created?.isActive).toBe(true);
  });

  it("валидирует пустое название и сохраняет введённое значение", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer();

    renderApp(server);
    await screen.findByText("У вас пока нет книг");

    await user.click(screen.getByRole("button", { name: "Создать" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Введите название книги.");
    expect(createCalls(server)).toHaveLength(0);

    // Ошибка не стирает ввод: значение остаётся в поле.
    fireEvent.change(screen.getByLabelText("Название книги"), {
      target: { value: "   " },
    });
    await user.click(screen.getByRole("button", { name: "Создать" }));
    expect(screen.getByLabelText("Название книги")).toHaveValue("   ");
    expect(screen.getByRole("alert")).toHaveTextContent("Введите название книги.");
  });

  it("отклоняет название длиннее 200 символов без потери значения", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer();
    const longTitle = "а".repeat(201);

    renderApp(server);
    await screen.findByText("У вас пока нет книг");

    fireEvent.change(screen.getByLabelText("Название книги"), {
      target: { value: longTitle },
    });
    await user.click(screen.getByRole("button", { name: "Создать" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Название книги длиннее 200 символов.",
    );
    expect(screen.getByLabelText("Название книги")).toHaveValue(longTitle);
    expect(createCalls(server)).toHaveLength(0);
  });

  it("блокирует кнопку на время запроса, а двойное нажатие создаёт одну книгу", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Старая книга", true)]);
    server.createGate = deferred<void>();

    renderApp(server);
    await screen.findByText("Старая книга");

    fireEvent.change(screen.getByLabelText("Название книги"), {
      target: { value: "Новая книга" },
    });
    const form = screen
      .getByRole("button", { name: "Создать" })
      .closest("form");
    if (!form) {
      throw new Error("Форма создания не найдена.");
    }

    // Два submit до перерисовки: guard не должен отправить второй запрос.
    fireEvent.submit(form);
    fireEvent.submit(form);

    const pendingButton = screen.getByRole("button", { name: "Создать" });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText("Название книги")).toBeDisabled();
    expect(screen.getByLabelText("Название книги")).toHaveValue("Новая книга");

    server.createGate.resolve();
    await waitFor(() => {
      expect(bookRow("Новая книга")).toBeInTheDocument();
    });

    expect(createCalls(server)).toHaveLength(1);
    expect(server.books).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Создать" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Создать" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Введите название книги.");
  });

  it("ошибка создания показывает русский текст, сохраняет значение и повторяет с тем же ключом", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer();
    server.failCreates = true;

    renderApp(server);
    await screen.findByText("У вас пока нет книг");

    await user.type(screen.getByLabelText("Название книги"), "Новая книга");
    await user.click(screen.getByRole("button", { name: "Создать" }));

    expect(await screen.findByText("Не удалось сохранить книгу.")).toBeInTheDocument();
    expect(screen.getByLabelText("Название книги")).toHaveValue("Новая книга");
    expect(screen.getByRole("button", { name: "Создать" })).toBeEnabled();
    const [firstCall] = createCalls(server);

    server.failCreates = false;
    await user.click(screen.getByRole("button", { name: "Создать" }));

    await waitFor(() => {
      expect(bookRow("Новая книга")).toBeInTheDocument();
    });
    const [, secondCall] = createCalls(server);
    expect(secondCall?.headers.get(IDEMPOTENCY_HEADER)).toBe(
      firstCall?.headers.get(IDEMPOTENCY_HEADER),
    );
  });
});

describe("экран «Книги»: переключение и переход в главы", () => {
  it("переключает активную книгу и сохраняет выбор после повторного открытия", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);
    await screen.findByText("Первая книга");

    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    );

    await waitFor(() => {
      expect(within(bookRow("Вторая книга")).getByText("Активная")).toBeInTheDocument();
    });
    expect(within(bookRow("Первая книга")).queryByText("Активная")).toBeNull();
    expect(
      within(bookRow("Первая книга")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    ).toBeInTheDocument();
    expect(server.snapshot().activeBookId).toBe(BOOK_B);
    expect(
      server.calls.some(
        (call) => call.method === "POST" && call.url === `/api/books/${BOOK_B}/activate`,
      ),
    ).toBe(true);

    // Повторное открытие TMA: новый App/QueryClient, тот же серверный выбор.
    cleanup();
    renderApp(server);
    await screen.findByText("Вторая книга");
    expect(within(bookRow("Вторая книга")).getByText("Активная")).toBeInTheDocument();
    expect(within(bookRow("Первая книга")).queryByText("Активная")).toBeNull();
  });

  it("ошибка переключения показывает сообщение, список не меняется", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);
    server.failActivates = true;

    renderApp(server);
    await screen.findByText("Первая книга");

    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    );

    expect(await screen.findByText("Не удалось переключить книгу.")).toBeInTheDocument();
    expect(within(bookRow("Первая книга")).getByText("Активная")).toBeInTheDocument();
    expect(within(bookRow("Вторая книга")).queryByText("Активная")).toBeNull();
    expect(server.snapshot().activeBookId).toBe(BOOK_A);
  });

  it("переход «Главы» открывает выбранную книгу", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);
    await screen.findByText("Вторая книга");

    const link = within(bookRow("Вторая книга")).getByRole("link", {
      name: /Главы/u,
    });
    expect(link).toHaveAttribute("href", `/books/${BOOK_B}/chapters`);

    await user.click(link);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Главы" }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe(`/books/${BOOK_B}/chapters`);
  });
});

describe("экран «Книги»: удаление с инлайн-подтверждением", () => {
  it("показывает «Удалить?» в карточке, закрывает по «Отмене» и держит одно подтверждение", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);
    await screen.findByText("Первая книга");

    const deleteFirst = within(bookRow("Первая книга")).getByRole("button", {
      name: "Удалить книгу «Первая книга»",
    });
    expect(deleteFirst).toHaveClass("button--danger");

    await user.click(deleteFirst);
    const firstRow = bookRow("Первая книга");
    expect(within(firstRow).getByText("Удалить?")).toBeInTheDocument();
    expect(within(firstRow).getByRole("button", { name: "Да" })).toBeInTheDocument();
    expect(
      within(firstRow).getByRole("button", { name: "Отмена" }),
    ).toBeInTheDocument();
    // Никаких модальных окон и поля ввода названия для подтверждения нет.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(firstRow).queryByRole("textbox")).toBeNull();

    // Второе подтверждение заменяет первое: открыто ровно одно.
    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", {
        name: "Удалить книгу «Вторая книга»",
      }),
    );
    expect(screen.getAllByText("Удалить?")).toHaveLength(1);
    expect(within(bookRow("Первая книга")).queryByText("Удалить?")).toBeNull();
    expect(within(bookRow("Вторая книга")).getByText("Удалить?")).toBeInTheDocument();

    await user.click(
      within(bookRow("Вторая книга")).getByRole("button", { name: "Отмена" }),
    );
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(deleteCalls(server)).toHaveLength(0);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("удаляет книгу по «Да», обновляет список с сервера, чистит структуру и инвалидирует черновики", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(queryKeys.structure(BOOK_A), {
      book: book(BOOK_A, "Первая книга", true),
      activeChapterId: null,
      chapters: [],
      totalWords: 0,
    });
    queryClient.setQueryData(dictationTextsQueryKey, { texts: [] });
    queryClient.setQueryData(queryKeys.session, TEST_SESSION_INFO);

    renderBooksWithCache(server, queryClient);
    await screen.findByText("Первая книга");
    const initialListCalls = server.calls.filter(
      (call) => call.method === "GET" && call.url === "/api/books",
    ).length;

    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Первая книга")).toBeNull();
    });
    // Активная книга удалена: сервер вернул список без активной, карточка
    // оставшейся книги предлагает выбрать её активной.
    const remaining = bookRow("Вторая книга");
    expect(within(remaining).queryByText("Активная")).toBeNull();
    expect(
      within(remaining).getByRole("button", { name: /Сделать активной/u }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Удалить?")).toBeNull();

    const [call] = deleteCalls(server);
    expect(call?.url).toBe(`/api/books/${BOOK_A}`);
    expect(call?.body).toBeUndefined();
    // DELETE не требует Idempotency-Key, но несёт подпись initData.
    expect(call?.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(call?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    const listCalls = server.calls.filter(
      (item) => item.method === "GET" && item.url === "/api/books",
    ).length;
    expect(listCalls).toBeGreaterThan(initialListCalls);

    expect(queryClient.getQueryData(queryKeys.structure(BOOK_A))).toBeUndefined();
    expect(queryClient.getQueryState(dictationTextsQueryKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(queryKeys.session)?.isInvalidated).toBe(true);
  });

  it("удаление последней активной книги показывает пустое состояние", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Единственная книга", true)]);

    renderApp(server);
    await screen.findByText("Единственная книга");

    await user.click(
      within(bookRow("Единственная книга")).getByRole("button", {
        name: "Удалить книгу «Единственная книга»",
      }),
    );
    await user.click(
      within(bookRow("Единственная книга")).getByRole("button", { name: "Да" }),
    );

    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(screen.queryByText("Единственная книга")).toBeNull();
    expect(screen.queryByText("Удалить?")).toBeNull();
  });

  it("блокирует кнопки на время запроса и не отправляет повторное удаление", async () => {
    const server = new FakeBooksServer([book(BOOK_A, "Первая книга", true)]);
    server.deleteGate = deferred<void>();

    renderApp(server);
    await screen.findByText("Первая книга");
    const row = bookRow("Первая книга");
    fireEvent.click(
      within(row).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    const yes = within(row).getByRole("button", { name: "Да" });

    // Два нажатия до перерисовки: синхронный guard не отправит второй DELETE.
    fireEvent.click(yes);
    fireEvent.click(yes);

    await waitFor(() => {
      expect(within(row).getByRole("button", { name: "Да" })).toBeDisabled();
    });
    expect(within(row).getByRole("button", { name: "Да" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(
      within(row).getByRole("button", { name: "Отмена" }),
    ).toBeDisabled();
    expect(
      within(row).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    ).toBeDisabled();
    expect(deleteCalls(server)).toHaveLength(1);

    server.deleteGate.resolve();
    await waitFor(() => {
      expect(screen.queryByText("Первая книга")).toBeNull();
    });
    expect(deleteCalls(server)).toHaveLength(1);
  });

  it("404 показывает «Не найдено.», обновляет список и не предлагает повтор", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([
      book(BOOK_A, "Первая книга", true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);
    await screen.findByText("Первая книга");

    // Книгу уже удалили в другой сессии: сервер ответит 404, а список — без неё.
    server.books = server.books.filter((entry) => entry.id !== BOOK_A);
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Первая книга")).toBeNull();
    });
    expect(screen.getByText("Вторая книга")).toBeInTheDocument();
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(deleteCalls(server)).toHaveLength(1);
    expect(
      server.calls.filter(
        (call) => call.method === "GET" && call.url === "/api/books",
      ).length,
    ).toBeGreaterThan(1);
  });

  it("503 оставляет книгу на месте и позволяет повторить удаление", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Первая книга", true)]);
    server.failDeletes = true;

    renderApp(server);
    await screen.findByText("Первая книга");
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );

    expect(await screen.findByText("Сервис временно недоступен.")).toBeInTheDocument();
    expect(screen.getByText("Первая книга")).toBeInTheDocument();
    expect(screen.getByText("Удалить?")).toBeInTheDocument();
    expect(deleteCalls(server)).toHaveLength(1);

    server.failDeletes = false;
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(deleteCalls(server)).toHaveLength(2);
  });

  it("сетевая ошибка оставляет книгу на месте и позволяет повторить удаление", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Первая книга", true)]);
    server.deleteOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderApp(server);
    await screen.findByText("Первая книга");
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", {
        name: "Удалить книгу «Первая книга»",
      }),
    );
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByText("Первая книга")).toBeInTheDocument();
    expect(screen.getByText("Удалить?")).toBeInTheDocument();

    server.deleteOverride = null;
    await user.click(
      within(bookRow("Первая книга")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(deleteCalls(server)).toHaveLength(2);
  });
});

describe("экран «Книги»: вёрстка карточек и группы действий", () => {
  it("выделяет активную книгу, переносит действия и сохраняет подписи удаления", async () => {
    const user = userEvent.setup();
    const longTitle =
      "Очень длинное название книги, которое должно переноситься на узком экране";
    const server = new FakeBooksServer([
      book(BOOK_A, longTitle, true),
      book(BOOK_B, "Вторая книга"),
    ]);

    renderApp(server);
    expect(await screen.findByText(longTitle)).toBeInTheDocument();

    const activeRow = bookRow(longTitle);
    expect(activeRow).toHaveClass("book", "book--active");
    expect(activeRow).toHaveAttribute("aria-current", "true");
    expect(within(activeRow).getByText("Активная")).toHaveClass("book__badge");
    expect(within(activeRow).getByText(longTitle)).toHaveClass("book__title");
    expect(activeRow.querySelector(".book__head")).not.toBeNull();

    const actions = activeRow.querySelector(".book__actions");
    expect(actions).not.toBeNull();
    expect(
      within(activeRow).getByRole("link", { name: /Главы/u }),
    ).toHaveClass("button", "button--secondary");
    const deleteButton = within(activeRow).getByRole("button", {
      name: `Удалить книгу «${longTitle}»`,
    });
    expect(deleteButton).toHaveClass("button", "button--danger", "book__delete");

    await user.click(deleteButton);
    const confirm = within(activeRow).getByRole("group", {
      name: `Удаление книги «${longTitle}»`,
    });
    expect(confirm).toHaveClass("book__confirm");
    expect(within(confirm).getByText("Удалить?")).toHaveClass(
      "book__confirm-text",
    );
    expect(
      within(confirm).getByRole("button", { name: "Да" }),
    ).toHaveClass("button", "button--danger");
    expect(
      within(confirm).getByRole("button", { name: "Отмена" }),
    ).toHaveClass("button", "button--secondary");
  });
});

describe("API удаления книг и глав", () => {
  it("кодирует id и вызывает DELETE без Idempotency-Key", async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: unknown;
    }> = [];
    const fetchImpl = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      return jsonResponse(null, 204);
    };
    const client = new ApiClient({
      getInitData: () => TEST_INIT_DATA,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(bookPath("book/with space")).toBe("/api/books/book%2Fwith%20space");
    await createBooksApi(client).remove("book/with space");
    await createChaptersApi(client).remove("chapter/with space");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("/api/books/book%2Fwith%20space");
    expect(calls[0]?.method).toBe("DELETE");
    expect(calls[0]?.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[1]?.url).toBe("/api/chapters/chapter%2Fwith%20space");
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(calls[1]?.body).toBeUndefined();
  });
});

describe("экран «Книги»: загрузка, ошибки и 401", () => {
  it("ошибка сети показывает повтор, который загружает список", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Первая книга", true)]);
    server.listOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderApp(server);

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    server.listOverride = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByText("Первая книга")).toBeInTheDocument();
    expect(server.calls.filter((call) => call.method === "GET").length).toBeGreaterThan(1);
  });

  it("ошибка API показывает повтор, который загружает список", async () => {
    const user = userEvent.setup();
    const server = new FakeBooksServer([book(BOOK_A, "Первая книга", true)]);
    server.listOverride = () =>
      apiError(500, "internal_error", "Сервер временно недоступен.");

    renderApp(server);

    expect(await screen.findByText("Сервер временно недоступен.")).toBeInTheDocument();
    server.listOverride = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByText("Первая книга")).toBeInTheDocument();
  });

  it("401 показывает «Откройте из бота» и больше не запрашивает данные", async () => {
    const server = new FakeBooksServer();
    server.listOverride = () =>
      apiError(401, "unauthorized", "Откройте мини-приложение из бота.");

    renderApp(server);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Откройте мини-приложение из бота/u),
    ).toBeInTheDocument();
    expect(server.calls).toHaveLength(1);

    // Повтора и фоновых запросов после 401 нет.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.calls).toHaveLength(1);
    expect(screen.queryByText("Повторить")).toBeNull();
  });

  it("без initData данные не запрашиваются вовсе", async () => {
    const server = new FakeBooksServer();

    renderApp(server, { initData: "" });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(server.calls).toHaveLength(0);
  });
});
