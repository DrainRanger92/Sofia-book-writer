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
import { App } from "../App";
import { ApiClient, IDEMPOTENCY_HEADER, INIT_DATA_HEADER } from "../api/client";
import {
  apiError,
  deferred,
  fakeTelegram,
  jsonResponse,
  TEST_INIT_DATA,
  type Deferred,
} from "../test/fakes";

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
  failCreates = false;
  failActivates = false;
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
    fetchImpl: server.fetch as typeof fetch,
  });
  window.history.pushState({}, "", "/books");
  render(<App telegram={fakeTelegram(initData)} client={client} />);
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
