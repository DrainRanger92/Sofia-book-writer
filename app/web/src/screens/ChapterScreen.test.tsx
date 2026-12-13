import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { App } from "../App";
import { ApiClient, INIT_DATA_HEADER } from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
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
import { TelegramProvider } from "../telegram/context";

/**
 * Компонентные тесты экрана «Глава» (T-009) на фейковом API.
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl`, который ведёт себя
 * как `GET /api/chapters/:chapterId` — отдаёт книгу главы, полный текст и объём
 * только владельцу, чужой id получает такой же `404`. Проверяются загрузка,
 * длинный и пустой текст, ошибка с повтором, «Не найдено.» и возврат к главам
 * книги — и ссылкой в шапке, и кнопкой Telegram.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";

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
  text: string;
  wordCount: number;
}

const testBook = (id: string, title: string): TestBook => ({
  id,
  title,
  isActive: true,
  createdAt: "2026-02-14T10:00:00.000Z",
});

const testChapter = (overrides: Partial<TestChapter> = {}): TestChapter => ({
  id: CHAPTER_ID,
  title: "Начало",
  position: 0,
  text: "Первая строка.\nВторая строка.",
  wordCount: 4,
  ...overrides,
});

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
}

interface ServerOptions {
  /** `null` — главы нет у автора: любой запрос получает одинаковый `404`. */
  book?: TestBook | null;
  chapter?: TestChapter | null;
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
  /** Подмена ответа текста: ошибка сети, 401 или задержка. */
  textOverride: (() => Promise<Response> | Response) | null = null;
  /** Пока не разрешена, `GET /api/chapters/:id` не отвечает. */
  gate: Deferred<void> | null = null;

  constructor(options: ServerOptions = {}) {
    this.book = options.book ?? null;
    this.chapter = options.chapter ?? null;
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    this.calls.push({ method, url, headers: new Headers(init?.headers) });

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

    return notFound();
  };

  private chapterResponse(chapterId: string | undefined): Response {
    if (!this.book || !this.chapter || this.chapter.id !== chapterId) {
      return notFound();
    }
    return jsonResponse({
      book: { ...this.book },
      chapter: { ...this.chapter },
      activeChapterId: this.chapter.id,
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
      activeChapterId: this.chapter?.id ?? null,
      chapters,
      totalWords: this.chapter?.wordCount ?? 0,
    };
  }
}

interface RenderOptions {
  path?: string;
  telegram?: ControllableTelegram;
}

/** Открывает мини-приложение на экране главы с фейковым API и Telegram. */
function renderChapter(
  server: FakeChapterServer,
  options: RenderOptions = {},
): ControllableTelegram {
  const telegram = options.telegram ?? fakeTelegramWithBack(TEST_INIT_DATA);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: server.fetch as typeof fetch,
  });
  window.history.pushState({}, "", options.path ?? `/chapters/${CHAPTER_ID}`);
  render(<App telegram={telegram} client={client} />);
  return telegram;
}

/**
 * Рендер экрана вне маршрута с `:chapterId` — сценарий «глава не выбрана»:
 * `routes.tsx` такого маршрута не объявляет, но экран обязан объяснить, что
 * делать без главы, а не показать пустоту и запрос в никуда.
 */
function renderWithoutChapter(server: FakeChapterServer): void {
  const client = new ApiClient({
    getInitData: () => TEST_INIT_DATA,
    fetchImpl: server.fetch as typeof fetch,
  });
  render(
    <TelegramProvider context={fakeTelegram(TEST_INIT_DATA)}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={createAppQueryClient()}>
          <MemoryRouter initialEntries={["/chapters"]}>
            <Routes>
              <Route path="/chapters" element={<ChapterScreen />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
}

/** Блок с текстом главы: `white-space: pre-wrap` объявлен в components.css. */
function textBlock(): HTMLElement {
  const element = document.querySelector<HTMLElement>(".chapter-view__text");
  if (!element) {
    throw new Error("Блок текста главы не найден.");
  }
  return element;
}

describe("экран «Глава»: чтение", () => {
  it("загружает главу и показывает книгу, название, объём и полный текст", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: testChapter({
        title: "Глава 1. Начало",
        position: 2,
        text: "Первая строка.\n\nВторая строка.",
        wordCount: 4,
      }),
    });
    server.gate = deferred<void>();

    renderChapter(server);

    // До ответа сервера видно состояние загрузки, а не пустой экран.
    expect(screen.getByRole("status")).toHaveTextContent("Загрузка главы…");
    server.gate.resolve();

    expect(
      await screen.findByRole("heading", { level: 2, name: "Глава 1. Начало" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Глава" })).toBeInTheDocument();
    expect(screen.getByText("Повесть")).toBeInTheDocument();
    expect(screen.getByText("Позиция 3 · 4 слова")).toBeInTheDocument();
    // Переводы строк сохранены, текст не обрезан и не нормализован.
    expect(textBlock().textContent).toBe("Первая строка.\n\nВторая строка.");

    // Запрошен ровно один адрес и владелец не передаётся из UI.
    expect(server.calls).toHaveLength(1);
    const [call] = server.calls;
    expect(call?.method).toBe("GET");
    expect(call?.url).toBe(`/api/chapters/${CHAPTER_ID}`);
    expect(call?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(call?.url).not.toMatch(/owner|author|user/u);

    // Только чтение: ни полей ввода, ни редактируемых блоков, ни кнопок
    // (действия «Правка» и «Экспорт» появятся вместе с T-015 и T-016).
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.querySelector("[contenteditable]")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    // Действие «Диктовать» ведёт на экран диктовки (T-014).
    expect(screen.getByRole("link", { name: "Диктовать" })).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}/dictate`,
    );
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
      chapter: testChapter({ title: "Длинная глава", text, wordCount: 6_400 }),
    });

    renderChapter(server);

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
    expect(screen.getByText("Позиция 1 · 6400 слов")).toBeInTheDocument();
  });

  it("пустой текст показывает пустое состояние вместо пустой области", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: testChapter({ title: "Новая глава", text: "", wordCount: 0 }),
    });

    renderChapter(server);

    expect(await screen.findByText("Глава пока пустая")).toBeInTheDocument();
    expect(screen.getByText("Позиция 1 · 0 слов")).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    // Пробельный текст тоже нечего показывать: подсказка остаётся.
    cleanup();
    const whitespaceServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: testChapter({ title: "Новая глава", text: "  \n\t ", wordCount: 0 }),
    });
    renderChapter(whitespaceServer);

    expect(await screen.findByText("Глава пока пустая")).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")).toBeNull();
  });

  it("без главы в маршруте предлагает открыть главу и не запрашивает данные", () => {
    const server = new FakeChapterServer();

    renderWithoutChapter(server);

    expect(screen.getByText("Глава не выбрана")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Выбрать книгу" }),
    ).toHaveAttribute("href", "/books");
    expect(server.calls).toHaveLength(0);
  });
});

describe("экран «Глава»: ошибки", () => {
  it("ошибка сети показывает русский текст и повтор загружает текст", async () => {
    const user = userEvent.setup();
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: testChapter({ title: "Начало" }),
    });
    server.textOverride = () => Promise.reject(new TypeError("Failed to fetch"));

    renderChapter(server);

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    // Возврат есть и на ошибке: он ведёт к книгам, пока книга неизвестна.
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      "/books",
    );
    expect(server.calls).toHaveLength(1);

    server.textOverride = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(server.calls).toHaveLength(2);
  });

  it("чужая или несуществующая глава показывает «Не найдено.» без названий и id", async () => {
    const server = new FakeChapterServer({
      book: testBook(BOOK_ID, "Чужая повесть"),
      chapter: testChapter({ title: "Чужая глава" }),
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
  });
});

describe("экран «Глава»: возврат", () => {
  it("кнопка в заголовке и back-кнопка Telegram ведут на главы книги", async () => {
    const user = userEvent.setup();

    // Ссылка в шапке.
    const firstServer = new FakeChapterServer({
      book: testBook(BOOK_ID, "Повесть"),
      chapter: testChapter({ title: "Начало" }),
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
      chapter: testChapter({ title: "Начало" }),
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
