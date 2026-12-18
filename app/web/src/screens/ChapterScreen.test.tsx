import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { ChapterStructure, ChapterTextResponse } from "@contracts";
import { App } from "../App";
import { ApiClient, INIT_DATA_HEADER } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient, queryKeys } from "../api/query";
import type { SessionInfo } from "../api/session";
import { ChapterScreen } from "./ChapterScreen";
import {
  apiError,
  deferred,
  fakeTelegram,
  fakeTelegramWithBack,
  jsonResponse,
  TEST_INIT_DATA,
  type ControllableTelegram,
  type Deferred,
} from "../test/fakes";
import {
  testBook,
  testChapter,
  type RecordedCall,
  type TestBook,
  type TestChapter,
} from "../test/dictation-fakes";
import {
  TEST_SESSION_INFO,
  testSessionResponse,
  withTestSession,
} from "../test/session";
import { TelegramProvider } from "../telegram/context";

/**
 * Компонентные тесты экрана «Глава» (T-009, T-010) на фейковом API.
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl`, который ведёт себя
 * как `GET /api/chapters/:chapterId` — отдаёт книгу главы, полный текст и объём
 * только владельцу, чужой id получает такой же `404`; `GET /api/session` идёт
 * через общий ответ сессии (`withTestSession`). Проверяются основной маршрут
 * `/` с активной главой из сессии, явный маршрут `/chapters/:chapterId`,
 * загрузка-скелетон, абзацы и переход в правку абзаца по тапу/Enter/Space,
 * подсказка, ссылки действий, пустое состояние, ошибки с повтором, `404`,
 * отмена последней правки с обновлением кэшей и отсутствие `innerHTML`.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";

/** Глава с текстом по умолчанию; фикстуры книги и главы — общие с T-014. */
const chapter = (overrides: Partial<TestChapter> = {}): TestChapter =>
  testChapter(CHAPTER_ID, "Начало", {
    text: "Первая строка.\nВторая строка.",
    wordCount: 4,
    ...overrides,
  });

interface ServerOptions {
  /** `null` — главы нет у автора: любой запрос получает одинаковый `404`. */
  book?: TestBook | null;
  chapter?: TestChapter | null;
  /** Активная глава книги: `null` — перед отменой правки её надо активировать. */
  activeChapterId?: string | null;
  /** Итог отмены правки по умолчанию: без него текст главы не меняется. */
  undoResult?: { text: string; wordCount: number } | null;
}

const notFound = (): Response => apiError(404, "not_found", "Не найдено.");

/**
 * Фейковый сервер главы: та же семантика, что у `/api/chapters/:chapterId` и
 * `/api/books/:bookId/chapters`, без базы и сети. Текст отдаётся целиком, без
 * обрезки; чужой/несуществующий id даёт `404` с тем же телом.
 */
class FakeChapterServer {
  readonly book: TestBook | null;
  readonly chapter: TestChapter | null;
  readonly calls: RecordedCall[] = [];
  activeChapterId: string | null;
  /** Итог отмены правки: новый текст и объём главы. */
  undoResult: { text: string; wordCount: number } | null;
  /** Подмена ответа текста: ошибка сети, 401 или задержка. */
  textOverride: (() => Promise<Response> | Response) | null = null;
  /** Подмена ответа отмены правки: `chapter_changed`, `nothing_to_undo` и т. п. */
  undoOverride: (() => Promise<Response> | Response) | null = null;
  /** Пока не разрешена, `GET /api/chapters/:id` не отвечает. */
  gate: Deferred<void> | null = null;

  /** Запросы к указанному пути: удобно считать вызовы отмены и активации. */
  callsTo(path: string): RecordedCall[] {
    return this.calls.filter((call) => call.url === path);
  }

  constructor(options: ServerOptions = {}) {
    this.book = options.book ?? null;
    this.chapter = options.chapter ?? null;
    this.activeChapterId =
      options.activeChapterId === undefined
        ? (this.chapter?.id ?? null)
        : options.activeChapterId;
    this.undoResult = options.undoResult ?? null;
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    this.calls.push({
      method,
      url,
      headers: new Headers(init?.headers),
      body: null,
    });

    const chapterRequest = /^\/api\/chapters\/([^/]+)$/u.exec(url);
    if (chapterRequest && method === "GET") {
      if (this.gate) {
        await this.gate.promise;
      }
      if (this.textOverride) {
        return this.textOverride();
      }
      return this.chapterResponse(chapterRequest[1]);
    }

    const structureRequest = /^\/api\/books\/([^/]+)\/chapters$/u.exec(url);
    if (structureRequest && method === "GET") {
      if (!this.book || this.book.id !== structureRequest[1]) {
        return notFound();
      }
      return jsonResponse(this.structureResponse());
    }

    const activateBookRequest = /^\/api\/books\/([^/]+)\/activate$/u.exec(url);
    if (activateBookRequest && method === "POST") {
      if (!this.book || this.book.id !== activateBookRequest[1]) {
        return notFound();
      }
      this.book.isActive = true;
      return jsonResponse({ book: { ...this.book }, activeBookId: this.book.id });
    }

    const activateRequest = /^\/api\/chapters\/([^/]+)\/activate$/u.exec(url);
    if (activateRequest && method === "POST") {
      if (!this.chapter || this.chapter.id !== activateRequest[1]) {
        return notFound();
      }
      this.activeChapterId = this.chapter.id;
      return jsonResponse({
        structure: this.structureResponse(),
        activeChapterId: this.chapter.id,
      });
    }

    if (url === "/api/edits/undo" && method === "POST") {
      if (this.undoOverride) {
        return this.undoOverride();
      }
      if (!this.chapter) {
        return notFound();
      }
      if (this.undoResult) {
        this.chapter.text = this.undoResult.text;
        this.chapter.wordCount = this.undoResult.wordCount;
      }
      return jsonResponse({
        kind: "undone",
        chapter: { ...this.chapter },
        restoredWords: this.chapter.wordCount,
      });
    }

    return notFound();
  };

  private chapterResponse(chapterId: string | undefined): Response {
    if (!this.book || !this.chapter || this.chapter.id !== chapterId) {
      return notFound();
    }
    return jsonResponse({
      book: { ...this.book },
      chapter: { ...this.chapter },
      activeChapterId: this.activeChapterId,
    });
  }

  /** Структура книги — нужна экрану «Главы» после возврата. */
  private structureResponse(): unknown {
    if (!this.book) {
      throw new Error("Структура запрошена у сервера без книги.");
    }
    const chapters = this.chapter
      ? [
          {
            id: this.chapter.id,
            title: this.chapter.title,
            position: this.chapter.position,
            wordCount: this.chapter.wordCount,
          },
        ]
      : [];
    return {
      book: { ...this.book },
      activeChapterId: this.activeChapterId,
      chapters,
      totalWords: this.chapter?.wordCount ?? 0,
    };
  }
}

interface RenderOptions {
  path?: string;
  telegram?: ControllableTelegram;
  /** Переопределения общего ответа `GET /api/session`. */
  session?: Partial<SessionInfo>;
}

/** Открывает мини-приложение на экране главы с фейковым API и Telegram. */
function renderChapter(
  server: FakeChapterServer,
  options: RenderOptions = {},
): ControllableTelegram {
  const telegram = options.telegram ?? fakeTelegramWithBack(TEST_INIT_DATA);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: withTestSession(server.fetch as typeof fetch, options.session ?? {}),
  });
  window.history.pushState({}, "", options.path ?? `/chapters/${CHAPTER_ID}`);
  render(<App telegram={telegram} client={client} />);
  return telegram;
}

interface QueryRenderOptions {
  path?: string;
  session?: Partial<SessionInfo>;
  structure?: ChapterStructure;
}

/**
 * Рендер экрана с доступом к `QueryClient`: так проверяется, что отмена правки
 * кладёт главу и объём в кэши `chapter`/`structure` без второго `GET`.
 */
function renderWithQueryClient(
  server: FakeChapterServer,
  options: QueryRenderOptions = {},
): ReturnType<typeof createAppQueryClient> {
  const queryClient = createAppQueryClient();
  if (options.structure) {
    queryClient.setQueryData(queryKeys.structure(BOOK_ID), options.structure);
  }
  const client = new ApiClient({
    getInitData: () => TEST_INIT_DATA,
    fetchImpl: withTestSession(server.fetch as typeof fetch, options.session ?? {}),
  });
  render(
    <TelegramProvider context={fakeTelegram(TEST_INIT_DATA)}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={[options.path ?? `/chapters/${CHAPTER_ID}`]}
          >
            <Routes>
              <Route path="/chapters/:chapterId" element={<ChapterScreen />} />
              <Route path="/" element={<ChapterScreen />} />
              <Route path="/books" element={<p>Книги</p>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
  return queryClient;
}

/** Блок с текстом главы: `white-space: pre-wrap` объявлен в components.css. */
function textBlock(): HTMLElement {
  const element = document.querySelector<HTMLElement>(".chapter-view__text");
  if (!element) {
    throw new Error("Блок текста главы не найден.");
  }
  return element;
}

/** Кнопки-абзацы внутри блока текста в порядке главы. */
function paragraphButtons(): HTMLElement[] {
  return within(textBlock()).getAllByRole("button");
}

describe("экран «Глава»: чтение", () => {
  it("загружает главу по активной из сессии на /: скелетон, книга, позиция, абзацы и текст", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({
        title: "Глава 1. Начало",
        position: 2,
        text: "Первая строка.\n\nВторая строка.",
        wordCount: 4,
      }),
    });
    server.gate = deferred<void>();

    const telegram = renderChapter(server, { path: "/" });

    // До ответа сервера видно состояние загрузки со скелетоном, а не пустой экран.
    expect(screen.getByRole("status")).toHaveTextContent("Загрузка главы…");
    expect(document.querySelector(".loading__skeleton")).not.toBeNull();
    server.gate.resolve();

    expect(
      await screen.findByRole("heading", { level: 2, name: "Глава 1. Начало" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    expect(screen.getByText("Повесть")).toBeInTheDocument();
    expect(screen.getByText("Позиция 3 · 4 слова")).toBeInTheDocument();
    // Переводы строк сохранены, текст не обрезан и не нормализован.
    expect(textBlock().textContent).toBe("Первая строка.\n\nВторая строка.");
    expect(paragraphButtons()).toHaveLength(2);
    expect(
      screen.getByText("Нажмите на абзац, чтобы поправить текст"),
    ).toBeInTheDocument();

    // Запрошен ровно один адрес главы и владелец не передаётся из UI.
    expect(server.calls).toHaveLength(1);
    const [call] = server.calls;
    expect(call?.method).toBe("GET");
    expect(call?.url).toBe(`/api/chapters/${CHAPTER_ID}`);
    expect(call?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(call?.url).not.toMatch(/owner|author|user/u);

    // Только чтение: полей ввода и редактируемых блоков нет.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.querySelector("[contenteditable]")).toBeNull();

    // Действия и ссылки ведут на свои экраны (T-014, T-015, T-016).
    expect(screen.getByRole("link", { name: "Все главы →" })).toHaveAttribute(
      "href",
      `/books/${BOOK_ID}/chapters`,
    );
    expect(screen.getByRole("link", { name: "Правка главы" })).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}/edit`,
    );
    expect(screen.getByRole("link", { name: "Диктовать" })).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}/dictate`,
    );
    expect(screen.getByRole("link", { name: "Правка" })).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}/edit`,
    );
    expect(screen.getByRole("link", { name: "Экспорт" })).toHaveAttribute(
      "href",
      `/export?bookId=${BOOK_ID}&chapterId=${CHAPTER_ID}`,
    );
    expect(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    ).toBeEnabled();

    // На основном экране нет возврата: это корневой экран приложения.
    expect(telegram.isBackVisible()).toBe(false);
    expect(screen.queryByRole("link", { name: /Назад/u })).toBeNull();
  });

  it("рендерит абзацы и открывает правку с индексом по тапу, Enter и Space", async () => {
    const text = "Первый абзац.\n\nВторой абзац.\n\nТретий абзац.";
    const cases: ReadonlyArray<{
      how: "tap" | "Enter" | "Space";
      index: number;
      key: string;
    }> = [
      { how: "tap", index: 0, key: "" },
      { how: "Enter", index: 1, key: "{Enter}" },
      { how: "Space", index: 2, key: " " },
    ];

    for (const scenario of cases) {
      cleanup();
      const server = new FakeChapterServer({
        book: testBook(BOOK_ID, "Повесть"),
        chapter: chapter({ title: "Начало", text, wordCount: 6 }),
      });
      const user = userEvent.setup();
      renderChapter(server, { path: "/" });

      expect(
        await screen.findByRole("heading", { level: 2, name: "Начало" }),
      ).toBeInTheDocument();
      const paragraphs = paragraphButtons();
      expect(paragraphs.map((paragraph) => paragraph.textContent)).toEqual([
        "Первый абзац.",
        "Второй абзац.",
        "Третий абзац.",
      ]);
      for (const paragraph of paragraphs) {
        expect(paragraph).toHaveAttribute("role", "button");
        expect(paragraph).toHaveAttribute("tabindex", "0");
        expect(paragraph).toHaveClass("chapter-view__paragraph");
      }
      expect(textBlock()).toHaveClass("chapter-view__text");

      const target = paragraphs[scenario.index];
      if (!target) {
        throw new Error(`Нет абзаца с индексом ${scenario.index}.`);
      }
      if (scenario.how === "tap") {
        await user.click(target);
      } else {
        target.focus();
        expect(target).toHaveFocus();
        await user.keyboard(scenario.key);
      }

      await waitFor(() => {
        expect(window.location.pathname).toBe(`/chapters/${CHAPTER_ID}/edit`);
      });
      expect(window.location.search).toBe(`?paragraph=${scenario.index}`);
    }
  });

  it("длинный текст доступен целиком: 800 абзацев без обрезки", async () => {
    const paragraphs = Array.from(
      { length: 800 },
      (_, index) => `Абзац ${index + 1}: ${"слово ".repeat(8).trim()}.`,
    );
    paragraphs[799] = "Абзац 800: конец рукописи.";
    const text = paragraphs.join("\n\n");
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Роман"),
      chapter: chapter({ title: "Длинная глава", text, wordCount: 6_400 }),
    });

    renderChapter(server, { path: "/" });

    expect(
      await screen.findByRole("heading", { level: 2, name: "Длинная глава" }),
    ).toBeInTheDocument();
    const block = textBlock();
    // Данные не обрезаны: блок содержит ровно то, что вернул сервер.
    expect(block.textContent).toBe(text);
    expect(block.textContent?.split("\n\n")).toHaveLength(800);
    expect(block.textContent?.startsWith("Абзац 1:")).toBe(true);
    expect(block.textContent?.endsWith("Абзац 800: конец рукописи.")).toBe(true);
    // Блок текста — область чтения; прокрутка и pre-wrap заданы в CSS
    // (проверяется в styles/tokens.test.ts).
    expect(block).toHaveClass("chapter-view__text");
    expect(paragraphButtons()).toHaveLength(800);
    expect(screen.getByText("Позиция 1 · 6400 слов")).toBeInTheDocument();
  });

  it("оформляет главу: заголовок, литературная карточка, подсказка и группа действий", async () => {
    const longTitle =
      "Очень длинное название главы, которое переносится на узком экране";
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: longTitle, text: "Текст.", wordCount: 1 }),
    });

    renderChapter(server, { path: "/" });

    expect(
      await screen.findByRole("heading", { level: 2, name: longTitle }),
    ).toBeInTheDocument();
    const article = screen.getByRole("article");
    expect(article).toHaveClass("chapter-view");
    expect(article).toHaveAttribute("aria-labelledby", "chapter-heading");
    expect(article.querySelector(".chapter-view__head")).not.toBeNull();

    const heading = screen.getByRole("heading", { level: 2, name: longTitle });
    expect(heading).toHaveClass("chapter-view__title");
    expect(heading).toHaveAttribute("id", "chapter-heading");
    expect(screen.getByText("Позиция 1 · 1 слово")).toHaveClass(
      "chapter-view__meta",
    );
    const allChapters = screen.getByRole("link", { name: "Все главы →" });
    expect(allChapters).toHaveClass("chapter-view__all");
    expect(allChapters).toHaveAttribute("href", `/books/${BOOK_ID}/chapters`);

    expect(screen.getByText("Нажмите на абзац, чтобы поправить текст")).toHaveClass(
      "chapter-view__hint",
    );
    expect(document.querySelector(".chapter-view__actions")).not.toBeNull();
    for (const label of ["Диктовать", "Правка", "Экспорт"]) {
      expect(screen.getByRole("link", { name: label })).toHaveClass("button");
    }
    expect(screen.getByRole("link", { name: "Правка главы" })).toHaveClass(
      "button",
      "button--secondary",
    );
    expect(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    ).toHaveClass("button", "button--secondary");
    expect(textBlock()).toHaveClass("chapter-view__text");
  });

  it("пустой текст показывает «Глава пока пустая» вместо пустой области", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Новая глава", text: "", wordCount: 0 }),
    });

    renderChapter(server, { path: "/" });

    expect(await screen.findByText("Глава пока пустая")).toBeInTheDocument();
    expect(screen.getByText("Позиция 1 · 0 слов")).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    // Пробельный текст тоже нечего показывать: подсказка остаётся.
    cleanup();
    const whitespaceServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Новая глава", text: "  \n\t ", wordCount: 0 }),
    });
    renderChapter(whitespaceServer, { path: "/" });

    expect(await screen.findByText("Глава пока пустая")).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")).toBeNull();
  });

  it("нет активной главы: пустое состояние с объяснением и ссылкой в «Оглавление»", async () => {
    const cases: ReadonlyArray<Partial<SessionInfo>> = [
      { activeBook: null, activeChapter: null },
      { activeBook: null, activeChapter: TEST_SESSION_INFO.activeChapter },
      { activeBook: TEST_SESSION_INFO.activeBook, activeChapter: null },
    ];

    for (const session of cases) {
      cleanup();
      const server = new FakeChapterServer({
        book: testBook(BOOK_ID, "Повесть"),
        chapter: chapter({ title: "Начало" }),
      });
      renderChapter(server, { path: "/", session });

      expect(await screen.findByText("Глава не выбрана")).toBeInTheDocument();
      expect(
        screen.getByText(/Активная глава пока не выбрана/u),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { level: 1, name: "Глава" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Оглавление" })).toHaveAttribute(
        "href",
        "/books",
      );
      expect(document.querySelector(".chapter-view__text")).toBeNull();
      // Главу не запрашиваем, пока активной главы нет.
      expect(server.calls).toHaveLength(0);
    }
  });

  it("глава по явному id открывается на /chapters/:chapterId с возвратом к главам книги", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });

    renderChapter(server, { path: `/chapters/${OTHER_CHAPTER_ID}` });
    // Сервер не знает эту главу — экран показывает «Не найдено.».
    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(server.calls[0]?.url).toBe(`/api/chapters/${OTHER_CHAPTER_ID}`);

    cleanup();
    const ownServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    renderChapter(ownServer, { path: `/chapters/${CHAPTER_ID}` });

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Повесть")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Назад к главам книги" }),
    ).toHaveAttribute("href", `/books/${BOOK_ID}/chapters`);
  });
});

describe("экран «Глава»: ошибки", () => {
  it("ошибка сети показывает русский текст и повтор загружает текст", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    server.textOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderChapter(server, { path: "/" });

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();
    expect(server.calls).toHaveLength(1);

    server.textOverride = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(server.calls).toHaveLength(2);
  });

  it("ошибка загрузки сессии показывает русский текст с «Повторить» и повторяет запрос", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    let sessionCalls = 0;
    const fetchImpl = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (
        method === "GET" &&
        (url === "/api/session" || url.endsWith("/api/session"))
      ) {
        sessionCalls += 1;
        if (sessionCalls === 1) {
          return apiError(500, "internal_error", "Сервер временно недоступен.");
        }
        return testSessionResponse();
      }
      return server.fetch(input, init);
    }) as typeof fetch;
    const client = new ApiClient({
      getInitData: () => TEST_INIT_DATA,
      fetchImpl,
    });
    window.history.pushState({}, "", "/");
    render(<App telegram={fakeTelegramWithBack(TEST_INIT_DATA)} client={client} />);

    expect(
      await screen.findByText("Сервер временно недоступен."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(sessionCalls).toBeGreaterThanOrEqual(2);
  });

  it("чужая или несуществующая глава показывает «Не найдено.» без названий и id", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Чужая повесть"),
      chapter: chapter({ title: "Чужая глава" }),
    });

    renderChapter(server, { path: `/chapters/${OTHER_CHAPTER_ID}` });

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByText("Повторить")).toBeNull();
    expect(screen.queryByText("Чужая повесть")).toBeNull();
    expect(screen.queryByText("Чужая глава")).toBeNull();
    // Ни id главы, ни текст не попадают на экран.
    expect(document.body.textContent ?? "").not.toContain(OTHER_CHAPTER_ID);
    expect(document.body.textContent ?? "").not.toContain(CHAPTER_ID);
    expect(server.calls).toHaveLength(1);

    // Несуществующая глава даёт тот же ответ, что и чужая.
    cleanup();
    const emptyServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
    });
    renderChapter(emptyServer);

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByText("Повторить")).toBeNull();
    expect(emptyServer.calls).toHaveLength(1);

    // Активная глава из сессии, которой нет у сервера, на `/` тоже даёт 404.
    cleanup();
    const missingActiveServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
    });
    renderChapter(missingActiveServer, {
      path: "/",
      session: {
        activeChapter: {
          id: OTHER_CHAPTER_ID,
          title: "Чужая глава",
          position: 0,
        },
      },
    });

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByText("Повторить")).toBeNull();
    expect(screen.queryByText("Чужая глава")).toBeNull();
  });
});

describe("экран «Глава»: возврат", () => {
  it("кнопка в заголовке и back-кнопка Telegram ведут на главы книги", async () => {
    const user = userEvent.setup();

    // Ссылка в шапке.
    const firstServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    const telegram = renderChapter(firstServer);

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(telegram.isBackVisible()).toBe(true);
    const link = screen.getByRole("link", { name: "Назад к главам книги" });
    expect(link).toHaveAttribute("href", `/books/${BOOK_ID}/chapters`);

    await user.click(link);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/books/${BOOK_ID}/chapters`);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Главы" }),
    ).toBeInTheDocument();

    // Telegram BackButton — тот же адрес, что у ссылки.
    cleanup();
    const secondServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    const backTelegram = renderChapter(secondServer);

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(backTelegram.isBackVisible()).toBe(true);

    act(() => {
      backTelegram.pressBack();
    });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/books/${BOOK_ID}/chapters`);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Главы" }),
    ).toBeInTheDocument();
  });
});

describe("экран «Глава»: отмена последней правки", () => {
  it("отменяет последнюю правку, показывает восстановленный текст и обновляет кэши chapter/structure", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({
        title: "Начало",
        text: "Текст после правки.",
        wordCount: 6,
      }),
      undoResult: { text: "Текст до правки.\n\nЕщё абзац.", wordCount: 5 },
    });
    const queryClient = renderWithQueryClient(server, {
      structure: {
        book: { ...server.book! },
        activeChapterId: CHAPTER_ID,
        chapters: [
          {
            id: CHAPTER_ID,
            title: "Начало",
            position: 0,
            wordCount: 6,
          },
        ],
        totalWords: 10,
      },
    });

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    expect(
      await screen.findByText("Правка отменена. В главе снова 5 слов."),
    ).toBeInTheDocument();
    expect(screen.getByText("Позиция 1 · 5 слов")).toBeInTheDocument();
    expect(textBlock().textContent).toBe("Текст до правки.\n\nЕщё абзац.");
    expect(server.callsTo("/api/edits/undo")).toHaveLength(1);

    const cachedChapter = queryClient.getQueryData<ChapterTextResponse>(
      queryKeys.chapter(CHAPTER_ID),
    );
    expect(cachedChapter?.chapter.text).toBe("Текст до правки.\n\nЕщё абзац.");
    expect(cachedChapter?.chapter.wordCount).toBe(5);
    const cachedStructure = queryClient.getQueryData<ChapterStructure>(
      queryKeys.structure(BOOK_ID),
    );
    expect(cachedStructure?.chapters[0]?.wordCount).toBe(5);
    expect(cachedStructure?.totalWords).toBe(9);
  });

  it("перед отменой делает главу из URL активной", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
      activeChapterId: null,
      undoResult: { text: "Возвращённый текст.", wordCount: 2 },
    });

    renderChapter(server);

    await screen.findByRole("heading", { level: 2, name: "Начало" });
    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    await screen.findByText("Правка отменена. В главе снова 2 слова.");
    expect(server.callsTo(`/api/books/${BOOK_ID}/activate`)).toHaveLength(0);
    expect(server.callsTo(`/api/chapters/${CHAPTER_ID}/activate`)).toHaveLength(1);
    const activateIndex = server.calls.findIndex(
      (call) => call.url === `/api/chapters/${CHAPTER_ID}/activate`,
    );
    const undoIndex = server.calls.findIndex((call) => call.url === "/api/edits/undo");
    expect(activateIndex).toBeGreaterThanOrEqual(0);
    expect(activateIndex).toBeLessThan(undoIndex);
  });

  it("в неактивной книге сначала активирует книгу, затем главу и только потом отменяет", async () => {
    const user = userEvent.setup();
    const book = testBook(BOOK_ID, "Повесть");
    book.isActive = false;
    const server = new FakeChapterServer({
      book,
      chapter: chapter({ title: "Начало" }),
      activeChapterId: null,
      undoResult: { text: "Возвращённый текст.", wordCount: 2 },
    });

    renderChapter(server);

    await screen.findByRole("heading", { level: 2, name: "Начало" });
    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    await screen.findByText("Правка отменена. В главе снова 2 слова.");
    const bookIndex = server.calls.findIndex(
      (call) => call.url === `/api/books/${BOOK_ID}/activate`,
    );
    const chapterIndex = server.calls.findIndex(
      (call) => call.url === `/api/chapters/${CHAPTER_ID}/activate`,
    );
    const undoIndex = server.calls.findIndex((call) => call.url === "/api/edits/undo");
    expect(bookIndex).toBeGreaterThanOrEqual(0);
    expect(bookIndex).toBeLessThan(chapterIndex);
    expect(chapterIndex).toBeLessThan(undoIndex);
    expect(book.isActive).toBe(true);
    expect(textBlock().textContent).toBe("Возвращённый текст.");
  });

  it("неактивную книгу активирует, даже если глава в ней уже выбрана", async () => {
    const user = userEvent.setup();
    const book = testBook(BOOK_ID, "Повесть");
    book.isActive = false;
    const server = new FakeChapterServer({
      book,
      chapter: chapter({ title: "Начало" }),
      undoResult: { text: "Возвращённый текст.", wordCount: 2 },
    });

    renderChapter(server);

    await screen.findByRole("heading", { level: 2, name: "Начало" });
    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    await screen.findByText("Правка отменена. В главе снова 2 слова.");
    expect(server.callsTo(`/api/books/${BOOK_ID}/activate`)).toHaveLength(1);
    // Глава уже активна в книге: повторно её не выбираем.
    expect(server.callsTo(`/api/chapters/${CHAPTER_ID}/activate`)).toHaveLength(0);
    expect(server.callsTo("/api/edits/undo")).toHaveLength(1);
    expect(server.calls.at(-1)?.url).toBe("/api/edits/undo");
  });

  it("«глава изменилась» объясняет отказ и не трогает текст", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    server.undoOverride = () =>
      apiError(
        409,
        "chapter_changed",
        "Глава изменилась после правки. Отмена невозможна.",
      );

    renderChapter(server);
    await screen.findByRole("heading", { level: 2, name: "Начало" });
    const before = textBlock().textContent;

    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    expect(
      await screen.findByText(
        "Глава изменилась после правки. Отмена невозможна — текст остался прежним.",
      ),
    ).toBeInTheDocument();
    expect(textBlock().textContent).toBe(before);
  });

  it("«нечего отменять» объясняет, что применённых правок нет", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    server.undoOverride = () => apiError(409, "nothing_to_undo", "Нечего отменять.");

    renderChapter(server);
    await screen.findByRole("heading", { level: 2, name: "Начало" });

    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    expect(
      await screen.findByText("Нечего отменять: применённых правок нет."),
    ).toBeInTheDocument();
  });

  it("«нет активной главы» подсказывает выбрать главу", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    server.undoOverride = () =>
      apiError(409, "no_active_chapter", "Сначала выберите главу.");

    renderChapter(server);
    await screen.findByRole("heading", { level: 2, name: "Начало" });

    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    expect(
      await screen.findByText("Сначала выберите главу, затем повторите отмену."),
    ).toBeInTheDocument();
  });

  it("сетевая ошибка отмены показывает русский текст и не теряет главу", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало" }),
    });
    server.undoOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderChapter(server);
    await screen.findByRole("heading", { level: 2, name: "Начало" });
    const before = textBlock().textContent;

    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(textBlock().textContent).toBe(before);
    // Уведомление можно закрыть, текст остаётся на месте.
    await user.click(screen.getByRole("button", { name: "Закрыть уведомление" }));
    expect(screen.queryByText("Нет соединения с сервером. Проверьте сеть.")).toBeNull();
    expect(textBlock().textContent).toBe(before);
  });
});

describe("экран «Глава»: безопасность разметки", () => {
  it("не использует innerHTML и dangerouslySetInnerHTML", async () => {
    const source = readFileSync(join(import.meta.dirname, "ChapterScreen.tsx"), "utf8");
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/u);

    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: chapter({ title: "Начало", text: "Первый абзац.\n\nВторой." }),
    });
    renderChapter(server, { path: "/" });

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    // Абзацы — React-узлы с ролью кнопки, а не вставленный HTML.
    expect(paragraphButtons()).toHaveLength(2);
    expect(document.querySelector("[dangerouslysetinnerhtml]")).toBeNull();
  });
});
