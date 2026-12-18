import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { App } from "../App";
import { ApiClient, IDEMPOTENCY_HEADER, INIT_DATA_HEADER } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { dictationTextsQueryKey } from "../api/dictation-texts";
import { createAppQueryClient, queryKeys } from "../api/query";
import { ChaptersScreen } from "./ChaptersScreen";
import {
  apiError,
  deferred,
  fakeTelegram,
  jsonResponse,
  TEST_INIT_DATA,
  type Deferred,
} from "../test/fakes";
import { TEST_SESSION_INFO, withTestSession } from "../test/session";
import { TelegramProvider } from "../telegram/context";

/**
 * Компонентные тесты экрана «Главы» (T-008) на фейковом API.
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl`, который ведёт себя
 * как сервер глав (структура владельца, создание, переименование, «выше»/«ниже»
 * и активная глава) — с непрерывными позициями `0…N-1`, как `ChapterService`.
 * Поэтому проверяется и UI, и настоящий путь клиента: заголовок `initData`,
 * `Idempotency-Key`, блокировка кнопок и обновление без полной перезагрузки.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_BOOK_ID = "22222222-2222-4222-8222-222222222222";

const idFor = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

interface TestBook {
  id: string;
  title: string;
  isActive: boolean;
  createdAt: string;
}

interface TestChapter {
  id: string;
  title: string;
  position: number;
  wordCount: number;
}

const testBook = (id: string, title: string, isActive = false): TestBook => ({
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

interface ServerOptions {
  /** `null` — книги нет у автора: любой запрос получает одинаковый `404`. */
  book?: TestBook | null;
  chapters?: ReadonlyArray<{ title: string; wordCount?: number }>;
  /** Индекс активной главы; `null` — главу ещё не выбирали. */
  activeIndex?: number | null;
}

/**
 * Фейковый сервер глав: та же семантика, что у `/api/books/:bookId/chapters` и
 * `/api/chapters/:chapterId`, без базы и сети. Позиции нормализуются в `0…N-1`,
 * созданная глава становится активной — как в `ChapterService`.
 */
class FakeChaptersServer {
  book: TestBook | null;
  chapters: TestChapter[];
  activeChapterId: string | null;
  readonly calls: RecordedCall[] = [];
  /** Подмена ответа структуры: ошибка сети, 401 или задержка. */
  structureOverride: (() => Promise<Response> | Response) | null = null;
  /** Пока не разрешена, `POST .../chapters` не отвечает: кнопка должна быть занята. */
  createGate: Deferred<void> | null = null;
  /** Пока не разрешена, `DELETE /api/chapters/:chapterId` не отвечает. */
  deleteGate: Deferred<void> | null = null;
  failCreates = false;
  failRenames = false;
  failMoves = false;
  failActivates = false;
  failDeletes = false;
  deleteOverride: (() => Promise<Response> | Response) | null = null;
  private nextId: number;

  constructor(options: ServerOptions = {}) {
    this.book = options.book ?? null;
    this.chapters = (options.chapters ?? []).map((seed, index) => ({
      id: idFor(index + 1),
      title: seed.title,
      position: index,
      wordCount: seed.wordCount ?? 0,
    }));
    this.activeChapterId =
      options.activeIndex == null
        ? null
        : (this.chapters[options.activeIndex]?.id ?? null);
    this.nextId = this.chapters.length;
  }

  snapshot(): {
    chapters: TestChapter[];
    activeChapterId: string | null;
  } {
    return {
      chapters: this.chapters.map((entry) => ({ ...entry })),
      activeChapterId: this.activeChapterId,
    };
  }

  structure(): {
    book: TestBook;
    activeChapterId: string | null;
    chapters: TestChapter[];
    totalWords: number;
  } {
    if (!this.book) {
      throw new Error("Структура запрошена у сервера без книги.");
    }
    return {
      book: { ...this.book },
      activeChapterId: this.activeChapterId,
      chapters: this.chapters.map((entry) => ({ ...entry })),
      totalWords: this.chapters.reduce((sum, entry) => sum + entry.wordCount, 0),
    };
  }

  private ownedBook(bookId: string | undefined): boolean {
    return this.book !== null && this.book.id === bookId;
  }

  /** Перестановка соседних глав с нормализацией позиций `0…N-1`. */
  private move(chapter: TestChapter, direction: "up" | "down"): void {
    const index = this.chapters.indexOf(chapter);
    const target = direction === "up" ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= this.chapters.length) {
      return;
    }
    const [moved] = this.chapters.splice(index, 1);
    if (moved) {
      this.chapters.splice(target, 0, moved);
    }
    this.chapters.forEach((entry, position) => {
      entry.position = position;
    });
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

    const bookChapters = /^\/api\/books\/([^/]+)\/chapters$/u.exec(url);
    if (bookChapters) {
      if (method === "GET") {
        if (this.structureOverride) {
          return this.structureOverride();
        }
        if (!this.ownedBook(bookChapters[1])) {
          return apiError(404, "not_found", "Не найдено.");
        }
        return jsonResponse(this.structure());
      }
      if (method === "POST") {
        if (this.createGate) {
          await this.createGate.promise;
        }
        if (this.failCreates) {
          return apiError(500, "internal_error", "Не удалось добавить главу.");
        }
        if (!this.ownedBook(bookChapters[1])) {
          return apiError(404, "not_found", "Не найдено.");
        }
        this.nextId += 1;
        const created: TestChapter = {
          id: idFor(this.nextId),
          title: (body as { title: string }).title,
          position: this.chapters.length,
          wordCount: 0,
        };
        this.chapters.push(created);
        // Сервер делает новую главу активной (T-004).
        this.activeChapterId = created.id;
        return jsonResponse(
          { structure: this.structure(), chapter: { ...created } },
          201,
        );
      }
    }

    const chapterPath = /^\/api\/chapters\/([^/]+)(?:\/(move|activate))?$/u.exec(url);
    if (chapterPath) {
      const chapter = this.chapters.find((entry) => entry.id === chapterPath[1]);
      if (!this.book || !chapter) {
        return apiError(404, "not_found", "Не найдено.");
      }
      if (method === "GET" && chapterPath[2] === undefined) {
        // Экран «Глава» (T-009) читает текст одной главы этим же маршрутом.
        return jsonResponse({
          book: { ...this.book },
          chapter: {
            id: chapter.id,
            title: chapter.title,
            position: chapter.position,
            text: `Текст главы «${chapter.title}».`,
            wordCount: chapter.wordCount,
          },
          activeChapterId: this.activeChapterId,
        });
      }
      if (method === "PATCH" && chapterPath[2] === undefined) {
        if (this.failRenames) {
          return apiError(500, "internal_error", "Не удалось переименовать главу.");
        }
        chapter.title = (body as { title: string }).title;
        return jsonResponse({ structure: this.structure() });
      }
      if (method === "POST" && chapterPath[2] === "move") {
        if (this.failMoves) {
          return apiError(500, "internal_error", "Не удалось переставить главу.");
        }
        this.move(chapter, (body as { direction: "up" | "down" }).direction);
        return jsonResponse({ structure: this.structure() });
      }
      if (method === "POST" && chapterPath[2] === "activate") {
        if (this.failActivates) {
          return apiError(500, "internal_error", "Не удалось выбрать главу.");
        }
        this.activeChapterId = chapter.id;
        return jsonResponse({
          structure: this.structure(),
          activeChapterId: chapter.id,
        });
      }
      if (method === "DELETE" && chapterPath[2] === undefined) {
        if (this.deleteGate) {
          await this.deleteGate.promise;
        }
        if (this.deleteOverride) {
          return this.deleteOverride();
        }
        if (this.failDeletes) {
          return apiError(503, "tma_unavailable", "Сервис временно недоступен.");
        }
        const index = this.chapters.indexOf(chapter);
        if (index >= 0) {
          this.chapters.splice(index, 1);
          if (this.activeChapterId === chapter.id) {
            this.activeChapterId = null;
          }
          this.chapters.forEach((entry, position) => {
            entry.position = position;
          });
        }
        return jsonResponse(null, 204);
      }
    }

    return apiError(404, "not_found", "Не найдено.");
  };
}

interface RenderOptions {
  initData?: string;
}

/** Открывает мини-приложение на экране глав с фейковым API и Telegram. */
function renderApp(
  server: FakeChaptersServer,
  path: string = `/books/${BOOK_ID}/chapters`,
  options: RenderOptions = {},
): void {
  const initData = options.initData ?? TEST_INIT_DATA;
  const client = new ApiClient({
    getInitData: () => initData,
    fetchImpl: withTestSession(server.fetch as typeof fetch),
  });
  window.history.pushState({}, "", path);
  render(<App telegram={fakeTelegram(initData)} client={client} />);
}

/**
 * Рендер экрана вне маршрута с `:bookId` — сценарий «книга не выбрана»:
 * `routes.tsx` такого маршрута не объявляет, но экран обязан объяснить, что
 * делать без книги, а не показать пустой список.
 */
function renderWithoutBook(server: FakeChaptersServer): void {
  const client = new ApiClient({
    getInitData: () => TEST_INIT_DATA,
    fetchImpl: withTestSession(server.fetch as typeof fetch),
  });
  render(
    <TelegramProvider context={fakeTelegram(TEST_INIT_DATA)}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={createAppQueryClient()}>
          <MemoryRouter initialEntries={["/chapters"]}>
            <Routes>
              <Route path="/chapters" element={<ChaptersScreen />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
}

/**
 * Рендер экрана «Главы» с доступом к `QueryClient` теста: проверяются
 * удаление кэша главы и инвалидация списка книг и черновиков.
 */
function renderChaptersWithCache(
  server: FakeChaptersServer,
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
          <MemoryRouter initialEntries={[`/books/${BOOK_ID}/chapters`]}>
            <Routes>
              <Route path="/books/:bookId/chapters" element={<ChaptersScreen />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
}

/** Строка главы по точному названию. */
function chapterRow(title: string): HTMLElement {
  const row = screen
    .getAllByRole("listitem")
    .find((item) => within(item).queryByText(title) !== null);
  if (!row) {
    throw new Error(`В структуре нет главы «${title}».`);
  }
  return row;
}

/** Подписи строк в порядке отображения: позиция и название каждой главы. */
function rowLabels(): string[] {
  return screen
    .getAllByRole("listitem")
    .map((row) => row.getAttribute("aria-label") ?? "");
}

const callsOf = (
  server: FakeChaptersServer,
  method: string,
  pattern: RegExp,
): RecordedCall[] =>
  server.calls.filter((call) => call.method === method && pattern.test(call.url));

describe("экран «Главы»: структура книги", () => {
  it("показывает название книги, главы по порядку с объёмом, итог и активную главу", async () => {
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 120 },
        { title: "Поединок", wordCount: 30 },
      ],
      activeIndex: 1,
    });

    renderApp(server);

    expect(screen.getByRole("status")).toHaveTextContent("Загрузка глав…");
    expect(await screen.findByText("Повесть")).toBeInTheDocument();
    expect(screen.getByText("Глав: 2 · Всего: 150 слов")).toBeInTheDocument();

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getByText("Начало")).toBeInTheDocument();
    expect(
      within(rows[0] as HTMLElement).getByText("Позиция 1 · 120 слов"),
    ).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).queryByText("Активная")).toBeNull();
    expect(
      within(rows[1] as HTMLElement).getByText("Поединок"),
    ).toBeInTheDocument();
    expect(
      within(rows[1] as HTMLElement).getByText("Позиция 2 · 30 слов"),
    ).toBeInTheDocument();
    expect(
      within(rows[1] as HTMLElement).getByText("Активная"),
    ).toBeInTheDocument();

    // Владелец не передаётся из UI: сервер фильтрует структуру по подписи.
    const [listCall] = callsOf(server, "GET", /\/chapters$/u);
    expect(listCall?.url).toBe(`/api/books/${BOOK_ID}/chapters`);
    expect(listCall?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(listCall?.url).not.toMatch(/owner|author|user/u);

    // Возврат ведёт на книги.
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      "/books",
    );
  });

  it("пустая книга показывает «Добавьте первую главу» и фокусирует форму", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Пустая повесть"),
      chapters: [],
    });

    renderApp(server);

    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Добавить первую главу" }));
    expect(screen.getByLabelText("Название главы")).toHaveFocus();
  });

  it("без выбранной книги предлагает выбрать или создать книгу и не запрашивает данные", () => {
    const server = new FakeChaptersServer();

    renderWithoutBook(server);

    expect(screen.getByText("Книга не выбрана")).toBeInTheDocument();
    expect(
      screen.getByText(/Выберите книгу из списка или создайте новую/u),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Выбрать или создать книгу" }),
    ).toHaveAttribute("href", "/books");
    expect(server.calls).toHaveLength(0);
  });
});

describe("экран «Главы»: добавление", () => {
  it("валидирует название, блокирует кнопку и показывает новую главу активной", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });
    const longTitle = "а".repeat(201);

    renderApp(server);
    await screen.findByText("Начало");
    const structureCalls = callsOf(server, "GET", /\/chapters$/u).length;

    // Пустое название: запроса нет, ввод не стирается.
    await user.click(screen.getByRole("button", { name: "Добавить главу" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Введите название главы.");
    expect(callsOf(server, "POST", /\/chapters$/u)).toHaveLength(0);

    // Длиннее 200 символов: тоже без запроса и с сохранением значения.
    fireEvent.change(screen.getByLabelText("Название главы"), {
      target: { value: longTitle },
    });
    await user.click(screen.getByRole("button", { name: "Добавить главу" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Название главы длиннее 200 символов.",
    );
    expect(screen.getByLabelText("Название главы")).toHaveValue(longTitle);
    expect(callsOf(server, "POST", /\/chapters$/u)).toHaveLength(0);

    server.createGate = deferred<void>();
    fireEvent.change(screen.getByLabelText("Название главы"), {
      target: { value: "Развязка" },
    });
    const form = screen
      .getByRole("button", { name: "Добавить главу" })
      .closest("form");
    if (!form) {
      throw new Error("Форма добавления главы не найдена.");
    }

    // Два submit до перерисовки: guard не должен отправить второй запрос.
    fireEvent.submit(form);
    fireEvent.submit(form);

    const pendingButton = screen.getByRole("button", { name: "Добавить главу" });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText("Название главы")).toBeDisabled();
    expect(screen.getByLabelText("Название главы")).toHaveValue("Развязка");

    server.createGate.resolve();
    await waitFor(() => {
      expect(chapterRow("Развязка")).toBeInTheDocument();
    });

    const createdRow = chapterRow("Развязка");
    expect(within(createdRow).getByText("Активная")).toBeInTheDocument();
    expect(within(createdRow).getByText("Позиция 2 · 0 слов")).toBeInTheDocument();
    expect(screen.getByText("Глав: 2 · Всего: 10 слов")).toBeInTheDocument();
    expect(chapterRow("Начало")).toBeInTheDocument();
    expect(screen.getByLabelText("Название главы")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Добавить главу" })).toBeEnabled();

    // Один POST под Idempotency-Key и обновление из ответа без нового GET.
    const createCalls = callsOf(server, "POST", /\/chapters$/u);
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.body).toEqual({ title: "Развязка" });
    expect(createCalls[0]?.headers.get(IDEMPOTENCY_HEADER)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    const created = server.chapters.find((entry) => entry.title === "Развязка");
    expect(server.snapshot().activeChapterId).toBe(created?.id);
    expect(
      callsOf(server, "GET", /\/chapters$/u).length,
    ).toBe(structureCalls);
  });

  it("ошибка добавления показывает русский текст и не меняет список", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });
    server.failCreates = true;

    renderApp(server);
    await screen.findByText("Начало");

    await user.type(screen.getByLabelText("Название главы"), "Развязка");
    await user.click(screen.getByRole("button", { name: "Добавить главу" }));

    expect(await screen.findByText("Не удалось добавить главу.")).toBeInTheDocument();
    // Ввод не потерян, список и активная глава те же.
    expect(screen.getByLabelText("Название главы")).toHaveValue("Развязка");
    expect(rowLabels()).toEqual(["Глава 1: Начало"]);
    expect(within(chapterRow("Начало")).getByText("Активная")).toBeInTheDocument();
    expect(server.snapshot().chapters).toHaveLength(1);
  });
});

describe("экран «Главы»: переименование, порядок и выбор", () => {
  it("переименовывает главу, сохраняя порядок и активную главу", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 120 },
        { title: "Финал", wordCount: 30 },
      ],
      activeIndex: 1,
    });

    renderApp(server);
    await screen.findByText("Начало");

    // Строка та же после перерисовки: React сохраняет элемент по key главы,
    // поэтому форма переименования ищется внутри заранее взятой строки.
    const row = chapterRow("Начало");
    await user.click(
      within(row).getByRole("button", { name: /Переименовать/u }),
    );
    const input = within(row).getByLabelText("Новое название главы");
    expect(input).toHaveValue("Начало");

    // Пустое название не уходит на сервер и не теряет ввод.
    fireEvent.change(input, { target: { value: "  " } });
    await user.click(within(row).getByRole("button", { name: "Сохранить" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Введите название главы.");
    expect(callsOf(server, "PATCH", /\/api\/chapters\//u)).toHaveLength(0);

    fireEvent.change(input, { target: { value: "Глава первая" } });
    await user.click(within(row).getByRole("button", { name: "Сохранить" }));

    await waitFor(() => {
      expect(chapterRow("Глава первая")).toBeInTheDocument();
    });
    expect(screen.queryByText("Начало")).toBeNull();
    expect(rowLabels()).toEqual(["Глава 1: Глава первая", "Глава 2: Финал"]);
    expect(
      within(chapterRow("Глава первая")).getByText("Позиция 1 · 120 слов"),
    ).toBeInTheDocument();
    expect(
      within(chapterRow("Финал")).getByText("Активная"),
    ).toBeInTheDocument();
    expect(screen.getByText("Глав: 2 · Всего: 150 слов")).toBeInTheDocument();

    const [patchCall] = callsOf(server, "PATCH", /\/api\/chapters\//u);
    expect(patchCall?.url).toBe(`/api/chapters/${idFor(1)}`);
    expect(patchCall?.body).toEqual({ title: "Глава первая" });
    expect(server.chapters.map((entry) => entry.position)).toEqual([0, 1]);
  });

  it("«выше»/«ниже» меняют порядок и оставляют позиции непрерывными 0…N-1", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Пролог", wordCount: 5 },
        { title: "Основная часть", wordCount: 50 },
        { title: "Эпилог", wordCount: 5 },
      ],
      activeIndex: 2,
    });

    renderApp(server);
    await screen.findByText("Основная часть");
    expect(rowLabels()).toEqual([
      "Глава 1: Пролог",
      "Глава 2: Основная часть",
      "Глава 3: Эпилог",
    ]);
    // На границах перестановка недоступна: сервер на границе делает no-op.
    expect(
      within(chapterRow("Пролог")).getByRole("button", { name: /Выше/u }),
    ).toBeDisabled();
    expect(
      within(chapterRow("Эпилог")).getByRole("button", { name: /Ниже/u }),
    ).toBeDisabled();

    await user.click(
      within(chapterRow("Основная часть")).getByRole("button", { name: /Выше/u }),
    );

    await waitFor(() => {
      expect(rowLabels()).toEqual([
        "Глава 1: Основная часть",
        "Глава 2: Пролог",
        "Глава 3: Эпилог",
      ]);
    });
    const [upCall] = callsOf(server, "POST", /\/move$/u);
    expect(upCall?.url).toBe(`/api/chapters/${idFor(2)}/move`);
    expect(upCall?.body).toEqual({ direction: "up" });
    expect(server.chapters.map((entry) => entry.position)).toEqual([0, 1, 2]);
    expect(server.chapters.map((entry) => entry.title)).toEqual([
      "Основная часть",
      "Пролог",
      "Эпилог",
    ]);

    await user.click(
      within(chapterRow("Основная часть")).getByRole("button", { name: /Ниже/u }),
    );

    await waitFor(() => {
      expect(rowLabels()).toEqual([
        "Глава 1: Пролог",
        "Глава 2: Основная часть",
        "Глава 3: Эпилог",
      ]);
    });
    expect(server.chapters.map((entry) => entry.position)).toEqual([0, 1, 2]);
    // Активная глава перестановкой не меняется.
    expect(within(chapterRow("Эпилог")).getByText("Активная")).toBeInTheDocument();
  });

  it("выбор активной главы обновляет структуру и сохраняется на сервере", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Начало");
    expect(within(chapterRow("Начало")).getByText("Активная")).toBeInTheDocument();

    await user.click(
      within(chapterRow("Финал")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    );

    await waitFor(() => {
      expect(within(chapterRow("Финал")).getByText("Активная")).toBeInTheDocument();
    });
    expect(within(chapterRow("Начало")).queryByText("Активная")).toBeNull();
    expect(
      within(chapterRow("Начало")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    ).toBeInTheDocument();
    expect(server.snapshot().activeChapterId).toBe(idFor(2));

    const [activateCall] = callsOf(server, "POST", /\/activate$/u);
    expect(activateCall?.url).toBe(`/api/chapters/${idFor(2)}/activate`);
  });

  it("сохраняет порядок и активную главу после повторного открытия", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Пролог", wordCount: 5 },
        { title: "Основная часть", wordCount: 50 },
        { title: "Эпилог", wordCount: 5 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Пролог");

    await user.click(
      within(chapterRow("Эпилог")).getByRole("button", { name: /Выше/u }),
    );
    await waitFor(() => {
      expect(rowLabels()).toEqual([
        "Глава 1: Пролог",
        "Глава 2: Эпилог",
        "Глава 3: Основная часть",
      ]);
    });

    await user.click(
      within(chapterRow("Эпилог")).getByRole("button", {
        name: /Сделать активной/u,
      }),
    );
    await waitFor(() => {
      expect(within(chapterRow("Эпилог")).getByText("Активная")).toBeInTheDocument();
    });

    // Новое открытие TMA: новый App и QueryClient, порядок и выбор — с сервера.
    cleanup();
    renderApp(server);
    await screen.findByText("Эпилог");
    expect(rowLabels()).toEqual([
      "Глава 1: Пролог",
      "Глава 2: Эпилог",
      "Глава 3: Основная часть",
    ]);
    expect(within(chapterRow("Эпилог")).getByText("Активная")).toBeInTheDocument();
    expect(within(chapterRow("Пролог")).queryByText("Активная")).toBeNull();
    expect(server.chapters.map((entry) => entry.position)).toEqual([0, 1, 2]);
  });

  it("ошибка перестановки показывает сообщение и не меняет порядок", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });
    server.failMoves = true;

    renderApp(server);
    await screen.findByText("Финал");

    await user.click(
      within(chapterRow("Финал")).getByRole("button", { name: /Выше/u }),
    );

    expect(await screen.findByText("Не удалось переставить главу.")).toBeInTheDocument();
    expect(rowLabels()).toEqual(["Глава 1: Начало", "Глава 2: Финал"]);
    expect(within(chapterRow("Начало")).getByText("Активная")).toBeInTheDocument();
    expect(server.chapters.map((entry) => entry.position)).toEqual([0, 1]);
  });
});

describe("экран «Главы»: переход в главу", () => {
  it("открывает /chapters/:chapterId и возвращает к главам книги", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Начало");

    const link = within(chapterRow("Начало")).getByRole("link", {
      name: /Открыть/u,
    });
    expect(link).toHaveAttribute("href", `/chapters/${idFor(1)}`);

    await user.click(link);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Глава" }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe(`/chapters/${idFor(1)}`);
    // Экран «Глава» (T-009) читает текст этой главы и возвращает к её книге.
    expect(await screen.findByText("Текст главы «Начало».")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Назад к главам книги" }),
    ).toHaveAttribute("href", `/books/${BOOK_ID}/chapters`);
  });
});

describe("экран «Главы»: удаление с инлайн-подтверждением", () => {
  it("показывает «Удалить?» в строке, закрывает по «Отмене» и держит одно подтверждение", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Начало");

    const deleteFirst = within(chapterRow("Начало")).getByRole("button", {
      name: "Удалить главу «Начало»",
    });
    expect(deleteFirst).toHaveClass("button--danger");

    await user.click(deleteFirst);
    const firstRow = chapterRow("Начало");
    expect(within(firstRow).getByText("Удалить?")).toBeInTheDocument();
    expect(within(firstRow).getByRole("button", { name: "Да" })).toBeInTheDocument();
    expect(
      within(firstRow).getByRole("button", { name: "Отмена" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(firstRow).queryByRole("textbox")).toBeNull();

    await user.click(
      within(chapterRow("Финал")).getByRole("button", {
        name: "Удалить главу «Финал»",
      }),
    );
    expect(screen.getAllByText("Удалить?")).toHaveLength(1);
    expect(within(chapterRow("Начало")).queryByText("Удалить?")).toBeNull();
    expect(within(chapterRow("Финал")).getByText("Удалить?")).toBeInTheDocument();

    await user.click(
      within(chapterRow("Финал")).getByRole("button", { name: "Отмена" }),
    );
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(0);
    expect(rowLabels()).toEqual(["Глава 1: Начало", "Глава 2: Финал"]);
  });

  it("удаляет главу по «Да», обновляет структуру с сервера и чистит кэши", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 120 },
        { title: "Финал", wordCount: 30 },
      ],
      activeIndex: 1,
    });
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(queryKeys.chapter(idFor(1)), { chapter: {} });
    queryClient.setQueryData(queryKeys.books, { books: [], activeBookId: null });
    queryClient.setQueryData(dictationTextsQueryKey, { texts: [] });
    queryClient.setQueryData(queryKeys.session, TEST_SESSION_INFO);

    renderChaptersWithCache(server, queryClient);
    await screen.findByText("Начало");
    const initialStructureCalls = callsOf(server, "GET", /\/chapters$/u).length;

    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Удалить главу «Начало»",
      }),
    );
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Начало")).toBeNull();
    });
    expect(rowLabels()).toEqual(["Глава 1: Финал"]);
    expect(within(chapterRow("Финал")).getByText("Позиция 1 · 30 слов")).toBeInTheDocument();
    expect(within(chapterRow("Финал")).getByText("Активная")).toBeInTheDocument();
    expect(screen.getByText("Глав: 1 · Всего: 30 слов")).toBeInTheDocument();
    expect(screen.queryByText("Удалить?")).toBeNull();

    const [deleteCall] = callsOf(server, "DELETE", /\/api\/chapters\//u);
    expect(deleteCall?.url).toBe(`/api/chapters/${idFor(1)}`);
    expect(deleteCall?.body).toBeUndefined();
    expect(deleteCall?.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(deleteCall?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(callsOf(server, "GET", /\/chapters$/u).length).toBeGreaterThan(
      initialStructureCalls,
    );

    expect(queryClient.getQueryData(queryKeys.chapter(idFor(1)))).toBeUndefined();
    expect(queryClient.getQueryState(queryKeys.books)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(dictationTextsQueryKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(queryKeys.session)?.isInvalidated).toBe(true);
  });

  it("удаление активной главы сбрасывает активную и позиции, последней — пустое состояние", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Начало");

    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Удалить главу «Начало»",
      }),
    );
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Начало")).toBeNull();
    });
    expect(rowLabels()).toEqual(["Глава 1: Финал"]);
    const remaining = chapterRow("Финал");
    expect(within(remaining).getByText("Позиция 1 · 20 слов")).toBeInTheDocument();
    expect(within(remaining).queryByText("Активная")).toBeNull();
    expect(
      within(remaining).getByRole("button", { name: /Сделать активной/u }),
    ).toBeInTheDocument();
    expect(screen.getByText("Глав: 1 · Всего: 20 слов")).toBeInTheDocument();

    await user.click(
      within(chapterRow("Финал")).getByRole("button", {
        name: "Удалить главу «Финал»",
      }),
    );
    await user.click(
      within(chapterRow("Финал")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("блокирует кнопки на время запроса и не отправляет повторное удаление", async () => {
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });
    server.deleteGate = deferred<void>();

    renderApp(server);
    await screen.findByText("Начало");
    const row = chapterRow("Начало");
    fireEvent.click(
      within(row).getByRole("button", { name: "Удалить главу «Начало»" }),
    );
    const yes = within(row).getByRole("button", { name: "Да" });

    fireEvent.click(yes);
    fireEvent.click(yes);

    await waitFor(() => {
      expect(within(row).getByRole("button", { name: "Да" })).toBeDisabled();
    });
    expect(within(row).getByRole("button", { name: "Да" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(within(row).getByRole("button", { name: "Отмена" })).toBeDisabled();
    expect(
      within(row).getByRole("button", { name: "Удалить главу «Начало»" }),
    ).toBeDisabled();
    expect(
      within(chapterRow("Финал")).getByRole("button", {
        name: "Удалить главу «Финал»",
      }),
    ).toBeDisabled();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(1);

    server.deleteGate.resolve();
    await waitFor(() => {
      expect(screen.queryByText("Начало")).toBeNull();
    });
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(1);
  });

  it("404 показывает «Не найдено.», обновляет структуру и не предлагает повтор", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: "Начало", wordCount: 10 },
        { title: "Финал", wordCount: 20 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    await screen.findByText("Начало");

    // Главу уже удалили в другой сессии: сервер ответит 404 и вернёт структуру
    // без неё с перенумерованными позициями.
    server.chapters = server.chapters.filter((entry) => entry.id !== idFor(1));
    server.chapters.forEach((entry, position) => {
      entry.position = position;
    });
    server.activeChapterId = null;

    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Удалить главу «Начало»",
      }),
    );
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Начало")).toBeNull();
    });
    expect(rowLabels()).toEqual(["Глава 1: Финал"]);
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(1);
    expect(callsOf(server, "GET", /\/chapters$/u).length).toBeGreaterThan(1);
  });

  it("503 оставляет главу на месте и позволяет повторить удаление", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });
    server.failDeletes = true;

    renderApp(server);
    await screen.findByText("Начало");
    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Удалить главу «Начало»",
      }),
    );
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );

    expect(await screen.findByText("Сервис временно недоступен.")).toBeInTheDocument();
    expect(screen.getByText("Начало")).toBeInTheDocument();
    expect(screen.getByText("Удалить?")).toBeInTheDocument();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(1);

    server.failDeletes = false;
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(2);
  });

  it("сетевая ошибка оставляет главу на месте и позволяет повторить удаление", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });
    server.deleteOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderApp(server);
    await screen.findByText("Начало");
    await user.click(
      within(chapterRow("Начало")).getByRole("button", {
        name: "Удалить главу «Начало»",
      }),
    );
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByText("Начало")).toBeInTheDocument();
    expect(screen.getByText("Удалить?")).toBeInTheDocument();

    server.deleteOverride = null;
    await user.click(
      within(chapterRow("Начало")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(callsOf(server, "DELETE", /\/api\/chapters\//u)).toHaveLength(2);
  });
});

describe("экран «Главы»: вёрстка карточек и группы действий", () => {
  it("выделяет активную главу, переносит действия и сохраняет подписи удаления", async () => {
    const user = userEvent.setup();
    const longTitle =
      "Очень длинное название главы, которое переносится на узком экране";
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [
        { title: longTitle, wordCount: 12 },
        { title: "Финал", wordCount: 8 },
      ],
      activeIndex: 0,
    });

    renderApp(server);
    expect(await screen.findByText(longTitle)).toBeInTheDocument();

    const activeRow = chapterRow(longTitle);
    expect(activeRow).toHaveClass("chapter", "chapter--active");
    expect(activeRow).toHaveAttribute("aria-current", "true");
    expect(within(activeRow).getByText("Активная")).toHaveClass(
      "chapter__badge",
    );
    expect(within(activeRow).getByText(longTitle)).toHaveClass("chapter__title");
    const position = activeRow.querySelector(".chapter__position");
    expect(position).not.toBeNull();
    expect(position).toHaveAttribute("aria-hidden", "true");
    expect(activeRow.querySelector(".chapter__actions")).not.toBeNull();
    expect(
      within(activeRow).getByRole("link", { name: /Открыть/u }),
    ).toHaveClass("button", "button--secondary");

    const deleteButton = within(activeRow).getByRole("button", {
      name: `Удалить главу «${longTitle}»`,
    });
    expect(deleteButton).toHaveClass(
      "button",
      "button--danger",
      "chapter__delete",
    );

    await user.click(deleteButton);
    const confirm = within(activeRow).getByRole("group", {
      name: `Удаление главы «${longTitle}»`,
    });
    expect(confirm).toHaveClass("chapter__confirm");
    expect(within(confirm).getByText("Удалить?")).toHaveClass(
      "chapter__confirm-text",
    );
    expect(
      within(confirm).getByRole("button", { name: "Да" }),
    ).toHaveClass("button", "button--danger");
  });
});

describe("экран «Главы»: чужая книга и ошибки загрузки", () => {
  it("чужая или несуществующая книга даёт «Не найдено.» без названий и id", async () => {
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Чужая книга", true),
      chapters: [{ title: "Чужая глава", wordCount: 10 }],
    });

    renderApp(server, `/books/${OTHER_BOOK_ID}/chapters`);

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByText("Чужая книга")).toBeNull();
    expect(screen.queryByText("Чужая глава")).toBeNull();
    expect(screen.queryByText("Повторить")).toBeNull();
    // В несуществующую книгу нельзя добавить главу из формы.
    expect(screen.queryByLabelText("Название главы")).toBeNull();
    // Ни id книги, ни id глав не попадают на экран.
    expect(document.body.textContent ?? "").not.toContain(OTHER_BOOK_ID);
    expect(document.body.textContent ?? "").not.toContain(BOOK_ID);
    expect(server.calls).toHaveLength(1);
  });

  it("ошибка сети показывает повтор, который загружает структуру", async () => {
    const user = userEvent.setup();
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
      activeIndex: 0,
    });
    server.structureOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderApp(server);

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    server.structureOverride = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByText("Начало")).toBeInTheDocument();
    expect(screen.getByText("Повесть")).toBeInTheDocument();
  });

  it("401 показывает «Откройте из бота» и больше не запрашивает данные", async () => {
    const server = new FakeChaptersServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapters: [{ title: "Начало", wordCount: 10 }],
    });
    server.structureOverride = () =>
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
  });
});
