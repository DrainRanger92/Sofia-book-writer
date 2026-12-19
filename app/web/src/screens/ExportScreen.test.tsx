/**
 * Компонентные тесты экрана «Экспорт» (T-016) на фейковом API.
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl`, который ведёт себя
 * как сервер экспорта T-013 — книги владельца, структура книги, `POST /api/export`
 * с обязательным `Idempotency-Key`, квитанцией `{ kind: "sent", filename }` и
 * сообщением пустой книги. Поэтому проверяется настоящий путь клиента: заголовки
 * `initData` и ключа, тело запроса, блокировка кнопки и повтор без второго файла.
 *
 * Отдельно фиксируется, что экран ничего не меняет: активная книга и активная
 * глава остаются прежними, а запросов активации (`/activate`) нет вовсе.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BooksResponse,
  ChapterStructure,
  ExportRequest,
  ExportResponse,
} from "@contracts";
import { App } from "../App";
import {
  ApiClient,
  IDEMPOTENCY_HEADER,
  INIT_DATA_HEADER,
} from "../api/client";
import { EXPORT_PATH } from "../api/export";
import { exportFileName as serverExportFileName } from "../../../src/adapters/export/common.js";
import {
  apiError,
  deferred,
  fakeTelegram,
  fakeTelegramWithBack,
  jsonResponse,
  TEST_INIT_DATA,
  type Deferred,
} from "../test/fakes";
import { withTestSession } from "../test/session";
import type { TelegramContext } from "../telegram/adapter";

const ACTIVE_BOOK_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_BOOK_ID = "22222222-2222-4222-8222-222222222222";
const EMPTY_BOOK_ID = "33333333-3333-4333-8333-333333333333";
const FIRST_CHAPTER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SECOND_CHAPTER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const OTHER_CHAPTER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const FOREIGN_BOOK_ID = "99999999-9999-4999-8999-999999999999";

/** Фиксированная дата UTC: имя в предпросмотре и квитанции детерминированно. */
const FIXED_NOW = new Date("2026-02-14T23:30:00.000Z");
const FIXED_DATE = "2026-02-14";
const FORMAT_EXTENSION = { markdown: "md", docx: "docx" } as const;

/** Серверное имя файла для той же цели, формата и даты UTC, что у экрана. */
function serverFileName(
  title: string,
  scope: "book" | "chapter",
  format: keyof typeof FORMAT_EXTENSION,
): string {
  return serverExportFileName(title, FIXED_NOW, scope, FORMAT_EXTENSION[format]);
}

beforeEach(() => {
  // Подменяем только Date: таймеры Testing Library и React Query остаются
  // настоящими, а оба имени считаются на одну и ту же дату UTC.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Ключ идемпотентности — UUID v4, как его проверяет сервер. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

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

const testBook = (
  id: string,
  title: string,
  isActive = false,
): TestBook => ({
  id,
  title,
  isActive,
  createdAt: "2026-02-14T10:00:00.000Z",
});

const testChapter = (
  id: string,
  title: string,
  position: number,
  wordCount: number,
): TestChapter => ({ id, title, position, wordCount });

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

interface ServerOptions {
  books?: TestBook[];
  activeBookId?: string | null;
  chapters?: Record<string, TestChapter[]>;
  activeChapterIds?: Record<string, string | null>;
  /** Любой запрос отвечает `401`: приложение показывает «Откройте из бота». */
  unauthorized?: boolean;
}

interface ServerSnapshot {
  activeBookId: string | null;
  activeChapterIds: Record<string, string | null>;
  chapters: Array<[string, TestChapter[]]>;
}

const DEFAULT_BOOKS = (): TestBook[] => [
  testBook(ACTIVE_BOOK_ID, "Повесть", true),
  testBook(OTHER_BOOK_ID, "Роман"),
];

const DEFAULT_CHAPTERS = (): Record<string, TestChapter[]> => ({
  [ACTIVE_BOOK_ID]: [
    testChapter(FIRST_CHAPTER_ID, "Начало", 0, 120),
    testChapter(SECOND_CHAPTER_ID, "Поединок", 1, 30),
  ],
  [OTHER_BOOK_ID]: [testChapter(OTHER_CHAPTER_ID, "Пролог", 0, 40)],
});

/**
 * Фейковый сервер экспорта: та же семантика, что у `/api/books`,
 * `/api/books/:id/chapters` и `POST /api/export` без базы, Telegram и файлов.
 * Повтор с тем же ключом возвращает сохранённый ответ и не отправляет файл.
 */
class FakeExportServer {
  readonly books: TestBook[];
  activeBookId: string | null;
  readonly chapters: Map<string, TestChapter[]>;
  readonly activeChapterIds: Map<string, string | null>;
  readonly calls: RecordedCall[] = [];
  /** Тела попыток экспорта в порядке запросов (включая повтор с тем же ключом). */
  readonly exportBodies: ExportRequest[] = [];
  /** Ключи идемпотентности попыток в порядке запросов. */
  readonly exportKeys: string[] = [];
  /** Файлы, реально отправленные в чат: replay сюда не попадает. */
  readonly sentFiles: string[] = [];
  /** Пока не разрешён, `POST /api/export` не отвечает. */
  exportGate: Deferred<void> | null = null;
  /** Один раз отвечает этой ошибкой (сеть, `502 export_failed`, другое). */
  failExportWith: Response | Error | null = null;
  private readonly replies = new Map<string, ExportResponse>();
  private readonly unauthorized: boolean;

  constructor(options: ServerOptions = {}) {
    this.books = (options.books ?? DEFAULT_BOOKS()).map((book) => ({
      ...book,
    }));
    this.activeBookId =
      options.activeBookId === undefined ? ACTIVE_BOOK_ID : options.activeBookId;
    this.chapters = new Map(
      Object.entries(options.chapters ?? DEFAULT_CHAPTERS()).map(
        ([bookId, chapters]) => [
          bookId,
          chapters.map((chapter) => ({ ...chapter })),
        ],
      ),
    );
    this.activeChapterIds = new Map(
      Object.entries(
        options.activeChapterIds ?? { [ACTIVE_BOOK_ID]: FIRST_CHAPTER_ID },
      ),
    );
    this.unauthorized = options.unauthorized ?? false;
  }

  snapshot(): ServerSnapshot {
    return {
      activeBookId: this.activeBookId,
      activeChapterIds: Object.fromEntries(this.activeChapterIds),
      chapters: [...this.chapters.entries()].map(
        ([bookId, chapters]) =>
          [bookId, chapters.map((chapter) => ({ ...chapter }))] as [
            string,
            TestChapter[],
          ],
      ),
    };
  }

  /** Удаляет главу: экспорт уже загруженной цели должен ответить `404`. */
  removeChapter(chapterId: string): void {
    for (const chapters of this.chapters.values()) {
      const index = chapters.findIndex((chapter) => chapter.id === chapterId);
      if (index >= 0) {
        chapters.splice(index, 1);
        chapters.forEach((chapter, position) => {
          chapter.position = position;
        });
      }
    }
  }

  private bookById(bookId: string): TestBook | null {
    return this.books.find((book) => book.id === bookId) ?? null;
  }

  private chaptersOf(bookId: string): TestChapter[] {
    return this.chapters.get(bookId) ?? [];
  }

  /** Та же последовательность, что у `ExportService`: цель, формат, файл. */
  private outcome(request: ExportRequest): ExportResponse | null {
    const extension = request.format === "docx" ? "docx" : "md";
    if (request.scope === "book") {
      const book = this.bookById(request.targetId);
      if (!book) {
        return null;
      }
      if (this.chaptersOf(book.id).length === 0) {
        return {
          kind: "empty-book",
          message: `В книге «${book.title}» пока нет глав — экспортировать нечего. Добавьте главу и повторите экспорт.`,
        };
      }
      return {
        kind: "sent",
        filename: serverExportFileName(book.title, new Date(), "book", extension),
        format: request.format,
      };
    }

    for (const chapters of this.chapters.values()) {
      const chapter = chapters.find((entry) => entry.id === request.targetId);
      if (chapter) {
        return {
          kind: "sent",
          filename: serverExportFileName(
            chapter.title,
            new Date(),
            "chapter",
            extension,
          ),
          format: request.format,
        };
      }
    }
    return null;
  }

  private async handleExport(
    headers: Headers,
    request: ExportRequest,
  ): Promise<Response> {
    const key = headers.get(IDEMPOTENCY_HEADER);
    if (key === null || !UUID_PATTERN.test(key)) {
      return apiError(
        400,
        "validation_error",
        "Некорректный ключ идемпотентности.",
      );
    }
    this.exportBodies.push(request);
    this.exportKeys.push(key);

    if (this.exportGate !== null) {
      await this.exportGate.promise;
    }

    const replay = this.replies.get(key);
    if (replay !== undefined) {
      return jsonResponse(replay);
    }
    if (this.failExportWith !== null) {
      const failure = this.failExportWith;
      this.failExportWith = null;
      if (failure instanceof Error) {
        throw failure;
      }
      return failure;
    }

    const outcome = this.outcome(request);
    if (outcome === null) {
      return apiError(404, "not_found", "Не найдено.");
    }
    if (outcome.kind === "sent") {
      this.sentFiles.push(outcome.filename);
    }
    this.replies.set(key, outcome);
    return jsonResponse(outcome);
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

    if (this.unauthorized) {
      return apiError(401, "unauthorized", "Откройте мини-приложение из бота.");
    }

    if (method === "GET" && url === "/api/books") {
      const response: BooksResponse = {
        books: this.books.map((book) => ({ ...book })),
        activeBookId: this.activeBookId,
      };
      return jsonResponse(response);
    }

    const structureMatch = /^\/api\/books\/([^/]+)\/chapters$/u.exec(url);
    if (method === "GET" && structureMatch) {
      const bookId = decodeURIComponent(structureMatch[1] ?? "");
      const book = this.bookById(bookId);
      if (!book) {
        return apiError(404, "not_found", "Не найдено.");
      }
      const chapters = this.chaptersOf(bookId);
      const structure: ChapterStructure = {
        book: { ...book },
        activeChapterId: this.activeChapterIds.get(bookId) ?? null,
        chapters: chapters.map((chapter) => ({ ...chapter })),
        totalWords: chapters.reduce(
          (sum, chapter) => sum + chapter.wordCount,
          0,
        ),
      };
      return jsonResponse(structure);
    }

    if (method === "POST" && url === EXPORT_PATH) {
      return this.handleExport(headers, body as ExportRequest);
    }

    return apiError(404, "not_found", "Не найдено.");
  };
}

/** Открывает мини-приложение на экране экспорта с фейковым API и Telegram. */
function renderExport(
  server: FakeExportServer,
  path = "/export",
  telegram: TelegramContext = fakeTelegram(TEST_INIT_DATA),
): void {
  const client = new ApiClient({
    getInitData: () => TEST_INIT_DATA,
    fetchImpl: withTestSession(server.fetch as typeof fetch),
  });
  window.history.pushState({}, "", path);
  render(<App telegram={telegram} client={client} />);
}

/** Ждёт загрузку книг и выбранную книгу по умолчанию. */
async function waitForBook(bookId: string): Promise<HTMLSelectElement> {
  const select = (await screen.findByLabelText("Книга")) as HTMLSelectElement;
  await waitFor(() => {
    expect(select).toHaveValue(bookId);
  });
  return select;
}

const structureUrls = (server: FakeExportServer): string[] =>
  server.calls
    .filter(
      (call) => call.method === "GET" && /\/chapters$/u.test(call.url),
    )
    .map((call) => call.url);

describe("экран «Экспорт»: выбор книги и главы", () => {
  it("по умолчанию выбирает активную книгу и показывает главы, цель и форматы", async () => {
    const server = new FakeExportServer();

    renderExport(server);

    expect(screen.getByRole("status")).toHaveTextContent("Загрузка книг…");

    const bookSelect = await waitForBook(ACTIVE_BOOK_ID);
    expect(
      within(bookSelect).getByRole("option", { name: "Повесть · активная" }),
    ).toBeInTheDocument();
    expect(
      within(bookSelect).getByRole("option", { name: "Роман" }),
    ).toBeInTheDocument();

    expect(
      await screen.findByText("Глав: 2 · Всего: 150 слов"),
    ).toBeInTheDocument();

    // Главы выбранной книги видны сразу, но выбрать одну можно только в
    // варианте «Глава».
    const chapterSelect = screen.getByRole("combobox", { name: "Глава" });
    expect(chapterSelect).toBeDisabled();
    expect(
      within(chapterSelect).getByRole("option", { name: "Начало" }),
    ).toBeInTheDocument();
    expect(
      within(chapterSelect).getByRole("option", { name: "Поединок" }),
    ).toBeInTheDocument();

    expect(screen.getByRole("radio", { name: "Вся книга" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Глава" })).not.toBeChecked();
    // Формат по умолчанию не выбран: автор выбирает Markdown или DOCX явно.
    expect(screen.getByRole("radio", { name: "Markdown" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "DOCX" })).not.toBeChecked();

    // Владелец из UI не передаётся, активная книга и глава не меняются.
    expect(server.calls[0]?.url).toBe("/api/books");
    expect(server.calls[0]?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(structureUrls(server)).toEqual([
      `/api/books/${ACTIVE_BOOK_ID}/chapters`,
    ]);
    expect(server.calls.some((call) => /activate/u.test(call.url))).toBe(false);
  });

  it("показывает активные сегменты области и формата и предпросмотр «Будет отправлен: …»", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await screen.findByText("Глав: 2 · Всего: 150 слов");

    const scopeBook = screen.getByRole("radio", { name: "Вся книга" });
    const scopeChapter = screen.getByRole("radio", { name: "Глава" });
    const markdown = screen.getByRole("radio", { name: "Markdown" });
    const docx = screen.getByRole("radio", { name: "DOCX" });

    // Явное активное состояние сегментов: класс на карточке и checked у radio.
    expect(scopeBook).toBeChecked();
    expect(scopeBook.closest("label")).toHaveClass(
      "export__option",
      "export__option--active",
    );
    expect(scopeChapter.closest("label")).toHaveClass("export__option");
    expect(scopeChapter.closest("label")).not.toHaveClass(
      "export__option--active",
    );
    expect(markdown.closest("label")).not.toHaveClass("export__option--active");
    expect(docx.closest("label")).not.toHaveClass("export__option--active");

    // До выбора формата предпросмотр показывает только цель.
    expect(document.querySelector(".export__preview")).toHaveClass(
      "export__preview",
    );
    expect(screen.getByText("Предпросмотр файла")).toHaveClass(
      "export__preview-label",
    );
    expect(screen.getByText("Будет отправлен: Повесть")).toHaveClass(
      "export__preview-name",
    );

    await user.click(markdown);
    expect(markdown).toBeChecked();
    expect(markdown.closest("label")).toHaveClass("export__option--active");
    expect(scopeBook.closest("label")).toHaveClass("export__option--active");
    expect(screen.getByText("Будет отправлен: povest-2026-02-14.md")).toHaveClass(
      "export__preview-name",
    );

    await user.click(scopeChapter);
    expect(scopeChapter).toBeChecked();
    expect(scopeChapter.closest("label")).toHaveClass("export__option--active");
    expect(scopeBook.closest("label")).not.toHaveClass("export__option--active");
    expect(screen.getByText("Будет отправлен: nachalo-2026-02-14.md")).toBeInTheDocument();

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Глава" }),
      SECOND_CHAPTER_ID,
    );
    expect(screen.getByText("Будет отправлен: poedinok-2026-02-14.md")).toBeInTheDocument();

    await user.click(docx);
    expect(docx).toBeChecked();
    expect(docx.closest("label")).toHaveClass("export__option--active");
    expect(markdown.closest("label")).not.toHaveClass("export__option--active");
    expect(
      screen.getByText("Будет отправлен: poedinok-2026-02-14.docx"),
    ).toBeInTheDocument();
  });

  it("паритет имени в предпросмотре и квитанции: транслит, дата UTC и фолбэки", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer({
      books: [
        testBook(ACTIVE_BOOK_ID, "Моя книга: черновик", true),
        testBook(OTHER_BOOK_ID, "   "),
      ],
      activeBookId: ACTIVE_BOOK_ID,
      chapters: {
        [ACTIVE_BOOK_ID]: [
          testChapter(FIRST_CHAPTER_ID, "Глава 1. Начало", 0, 10),
          testChapter(SECOND_CHAPTER_ID, "   ", 1, 5),
        ],
        [OTHER_BOOK_ID]: [testChapter(OTHER_CHAPTER_ID, "", 0, 5)],
      },
    });
    const previewName = (): string =>
      document.querySelector(".export__preview-name")?.textContent ?? "";
    const receiptName = (): string =>
      document.querySelector(".export__result-file")?.textContent ?? "";

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await screen.findByText("Глав: 2 · Всего: 15 слов");
    await user.click(screen.getByRole("radio", { name: "Markdown" }));

    // Кириллица транслитерируется, дата и расширение — как у сервера.
    const bookName = serverFileName("Моя книга: черновик", "book", "markdown");
    expect(bookName).toBe("moya-kniga-chernovik-2026-02-14.md");
    expect(previewName()).toBe(`Будет отправлен: ${bookName}`);
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );
    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(receiptName()).toBe(bookName);
    expect(previewName()).toBe(`Будет отправлен: ${receiptName()}`);
    expect(server.sentFiles).toEqual([bookName]);

    // Пробельное название главы даёт серверный фолбэк chapter и новый формат.
    await user.click(screen.getByRole("radio", { name: "Глава" }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Глава" }),
      SECOND_CHAPTER_ID,
    );
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    const chapterName = serverFileName("   ", "chapter", "docx");
    expect(chapterName).toBe(`chapter-${FIXED_DATE}.docx`);
    expect(previewName()).toBe(`Будет отправлен: ${chapterName}`);
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );
    await screen.findByText("Файл отправлен в чат бота");
    expect(receiptName()).toBe(chapterName);
    expect(previewName()).toBe(`Будет отправлен: ${receiptName()}`);
    expect(server.sentFiles).toEqual([bookName, chapterName]);

    // Пустое название книги даёт фолбэк book; пустое название главы — chapter.
    await user.selectOptions(screen.getByLabelText("Книга"), OTHER_BOOK_ID);
    expect(
      await screen.findByText("Глав: 1 · Всего: 5 слов"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Markdown" }));
    const fallbackBookName = serverFileName("   ", "book", "markdown");
    expect(fallbackBookName).toBe(`book-${FIXED_DATE}.md`);
    expect(previewName()).toBe(`Будет отправлен: ${fallbackBookName}`);
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );
    await screen.findByText("Файл отправлен в чат бота");
    expect(receiptName()).toBe(fallbackBookName);
    expect(previewName()).toBe(`Будет отправлен: ${receiptName()}`);
    expect(server.sentFiles).toEqual([bookName, chapterName, fallbackBookName]);

    await user.click(screen.getByRole("radio", { name: "Глава" }));
    const fallbackChapterName = serverFileName("", "chapter", "markdown");
    expect(fallbackChapterName).toBe(`chapter-${FIXED_DATE}.md`);
    expect(previewName()).toBe(`Будет отправлен: ${fallbackChapterName}`);
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    const fallbackChapterDocx = serverFileName("", "chapter", "docx");
    expect(previewName()).toBe(`Будет отправлен: ${fallbackChapterDocx}`);
  });

  it("выбор другой книги загружает её главы и не меняет активную книгу", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();
    const before = server.snapshot();

    renderExport(server);
    const bookSelect = await waitForBook(ACTIVE_BOOK_ID);

    await user.selectOptions(bookSelect, OTHER_BOOK_ID);

    expect(
      await screen.findByText("Глав: 1 · Всего: 40 слов"),
    ).toBeInTheDocument();
    expect(structureUrls(server)).toEqual([
      `/api/books/${ACTIVE_BOOK_ID}/chapters`,
      `/api/books/${OTHER_BOOK_ID}/chapters`,
    ]);
    expect(within(bookSelect).getByRole("option", { name: "Роман" })).toBeVisible();
    expect(server.snapshot()).toEqual(before);
  });

  it("предвыбор из главы: выбраны книга, глава и вариант «глава»", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();
    const before = server.snapshot();

    renderExport(
      server,
      `/export?bookId=${OTHER_BOOK_ID}&chapterId=${OTHER_CHAPTER_ID}`,
    );

    // Книга из ссылки важнее активной «Повести».
    const bookSelect = await waitForBook(OTHER_BOOK_ID);
    expect(
      within(bookSelect).getByRole("option", { name: "Роман" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Глава" })).toBeChecked();
    });
    const chapterSelect = screen.getByRole("combobox", { name: "Глава" });
    expect(chapterSelect).toBeEnabled();
    expect(chapterSelect).toHaveValue(OTHER_CHAPTER_ID);
    expect(
      screen.getByRole("link", { name: "Назад" }),
    ).toHaveAttribute("href", `/chapters/${OTHER_CHAPTER_ID}`);

    // Экспорт главы неактивной книги работает: цель берётся из ссылки, а
    // активная книга и глава не меняются.
    await user.click(await screen.findByRole("radio", { name: "Markdown" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );
    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(screen.getByText("prolog-2026-02-14.md")).toBeInTheDocument();
    expect(server.exportBodies).toEqual([
      { scope: "chapter", targetId: OTHER_CHAPTER_ID, format: "markdown" },
    ]);
    expect(server.snapshot()).toEqual(before);
    // Кроме GET книг и структуры был только экспорт: ни активаций, ни правок.
    expect(
      server.calls.every(
        (call) => call.method === "GET" || call.url === EXPORT_PATH,
      ),
    ).toBe(true);
  });

  it("чужая книга в ссылке не подставляется и объясняется «Не найдено.»", async () => {
    const server = new FakeExportServer();

    renderExport(
      server,
      `/export?bookId=${FOREIGN_BOOK_ID}&chapterId=${SECOND_CHAPTER_ID}`,
    );

    await waitForBook(ACTIVE_BOOK_ID);
    expect(
      screen.getByText(/Не найдено\. Книга или глава из ссылки недоступна/u),
    ).toBeInTheDocument();
    // Чужой id не уходит даже в запрос структуры.
    expect(server.calls.some((call) => call.url.includes(FOREIGN_BOOK_ID))).toBe(
      false,
    );
  });

  it("работает без активной книги: книгу можно выбрать вручную", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer({
      books: [
        testBook(ACTIVE_BOOK_ID, "Повесть"),
        testBook(OTHER_BOOK_ID, "Роман"),
      ],
      activeBookId: null,
    });
    const before = server.snapshot();

    renderExport(server);

    const bookSelect = (await screen.findByLabelText("Книга")) as HTMLSelectElement;
    await waitFor(() => {
      expect(bookSelect).toHaveValue("");
    });
    expect(
      screen.getByText(/Выберите книгу — покажем её главы/u),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    ).toBeDisabled();
    // Без книги структура не запрашивается.
    expect(structureUrls(server)).toEqual([]);

    await user.selectOptions(bookSelect, OTHER_BOOK_ID);

    expect(
      await screen.findByText("Глав: 1 · Всего: 40 слов"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    expect(await screen.findByText("Файл отправлен в чат бота")).toBeInTheDocument();
    expect(screen.getByText("roman-2026-02-14.docx")).toBeInTheDocument();
    // Экспорт не активировал книгу и не изменил серверное состояние.
    expect(server.snapshot()).toEqual(before);
    expect(server.calls.some((call) => /activate/u.test(call.url))).toBe(false);
  });
});

describe("экран «Экспорт»: отправка файла", () => {
  it("экспорт всей книги в Markdown: квитанция и имя файла", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await user.click(await screen.findByRole("radio", { name: "Markdown" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(screen.getByText("povest-2026-02-14.md")).toBeInTheDocument();
    expect(screen.queryByText("Экспортировать нечего")).toBeNull();

    expect(server.exportBodies).toEqual([
      { scope: "book", targetId: ACTIVE_BOOK_ID, format: "markdown" },
    ]);
    expect(server.exportKeys[0]).toMatch(UUID_PATTERN);
    const exportCall = server.calls.find(
      (call) => call.method === "POST" && call.url === EXPORT_PATH,
    );
    expect(exportCall?.headers.get(IDEMPOTENCY_HEADER)).toBe(
      server.exportKeys[0],
    );
    expect(exportCall?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(server.sentFiles).toEqual(["povest-2026-02-14.md"]);
    // Экран ничего не меняет: никаких активаций, переименований и правок.
    expect(
      server.calls.every(
        (call) => call.method === "GET" || call.url === EXPORT_PATH,
      ),
    ).toBe(true);
  });

  it("экспорт одной главы в DOCX: цель — выбранная глава", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await user.click(await screen.findByRole("radio", { name: "Глава" }));

    const chapterSelect = screen.getByRole("combobox", { name: "Глава" });
    expect(chapterSelect).toBeEnabled();
    // При переходе к главе подставляется первая глава книги.
    expect(chapterSelect).toHaveValue(FIRST_CHAPTER_ID);
    await user.selectOptions(chapterSelect, SECOND_CHAPTER_ID);
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(screen.getByText("poedinok-2026-02-14.docx")).toBeInTheDocument();
    expect(server.exportBodies).toEqual([
      { scope: "chapter", targetId: SECOND_CHAPTER_ID, format: "docx" },
    ]);
    expect(server.sentFiles).toEqual(["poedinok-2026-02-14.docx"]);
  });

  it("блокирует кнопку на время запроса, повтор не отправляет второй файл", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await user.click(await screen.findByRole("radio", { name: "Markdown" }));

    const gate = deferred<void>();
    server.exportGate = gate;
    const button = screen.getByRole("button", {
      name: "Отправить файл в чат",
    });
    // Два клика подряд до перерисовки: второй не должен создать вторую попытку.
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(button).toBeDisabled();
    });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(server.exportBodies).toHaveLength(1);

    gate.resolve();
    server.exportGate = null;

    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(server.sentFiles).toEqual(["povest-2026-02-14.md"]);

    // Повторное нажатие после успеха идёт с тем же ключом: сервер возвращает
    // сохранённый ответ, второй файл в чат не уходит.
    await user.click(button);
    await waitFor(() => {
      expect(server.exportBodies).toHaveLength(2);
    });
    expect(server.exportKeys[1]).toBe(server.exportKeys[0]);
    expect(server.sentFiles).toEqual(["povest-2026-02-14.md"]);
  });

  it("пустая книга: понятное сообщение без файла", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer({
      books: [testBook(EMPTY_BOOK_ID, "Пустая повесть", true)],
      activeBookId: EMPTY_BOOK_ID,
      chapters: { [EMPTY_BOOK_ID]: [] },
    });

    renderExport(server);
    await waitForBook(EMPTY_BOOK_ID);

    expect(
      await screen.findByText(/файл не будет создан/u),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Markdown" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    expect(await screen.findByText("Экспортировать нечего")).toBeInTheDocument();
    expect(
      screen.getByText("Экспортировать нечего").closest(".export__result"),
    ).toHaveClass("export__result", "export__result--empty");
    expect(
      screen.getByText(/Добавьте главу и повторите экспорт/u),
    ).toBeInTheDocument();
    expect(screen.queryByText("Файл отправлен в чат бота")).toBeNull();
    expect(server.sentFiles).toEqual([]);
    expect(server.exportBodies).toEqual([
      { scope: "book", targetId: EMPTY_BOOK_ID, format: "markdown" },
    ]);
  });

  it("без выбранного формата не отправляет запрос", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await screen.findByText("Глав: 2 · Всего: 150 слов");
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Выберите формат: Markdown или DOCX.",
    );
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("ошибки 400, 409, 502, 503 и сети показывают русский текст с повтором", async () => {
    const scenarios: ReadonlyArray<{
      readonly failure: Response | Error;
      readonly expected: string;
    }> = [
      {
        failure: apiError(400, "validation_error", "Некорректный запрос экспорта."),
        expected: "Некорректный запрос экспорта.",
      },
      {
        failure: apiError(409, "busy", "Экспорт уже выполняется. Попробуйте ещё раз."),
        expected: "Экспорт уже выполняется. Попробуйте ещё раз.",
      },
      {
        failure: apiError(
          502,
          "export_failed",
          "Не удалось отправить файл в чат. Попробуйте ещё раз.",
        ),
        expected: "Не удалось отправить файл в чат. Попробуйте ещё раз.",
      },
      {
        failure: apiError(503, "unavailable", "Сервис временно недоступен."),
        expected: "Сервис временно недоступен.",
      },
      {
        failure: new TypeError("Failed to fetch"),
        expected: "Нет соединения с сервером. Проверьте сеть.",
      },
    ];

    for (const scenario of scenarios) {
      const user = userEvent.setup();
      const server = new FakeExportServer();
      server.failExportWith = scenario.failure;

      renderExport(server);
      await waitForBook(ACTIVE_BOOK_ID);
      await user.click(await screen.findByRole("radio", { name: "Markdown" }));
      await user.click(
        screen.getByRole("button", { name: "Отправить файл в чат" }),
      );

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(scenario.expected);
      expect(
        within(alert).getByRole("button", { name: "Повторить" }),
      ).toBeInTheDocument();
      expect(server.sentFiles).toEqual([]);
      cleanup();
    }
  });

  it("ошибка: русский текст, повтор с тем же ключом и сохранённый выбор", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();
    server.failExportWith = apiError(
      502,
      "export_failed",
      "Не удалось отправить файл в чат. Попробуйте ещё раз.",
    );

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    await user.click(await screen.findByRole("radio", { name: "Глава" }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Глава" }),
      SECOND_CHAPTER_ID,
    );
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Не удалось отправить файл в чат. Попробуйте ещё раз.",
    );
    // Выбор не сбрасывается после ошибки.
    expect(screen.getByLabelText("Книга")).toHaveValue(ACTIVE_BOOK_ID);
    expect(screen.getByRole("radio", { name: "Глава" })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Глава" })).toHaveValue(
      SECOND_CHAPTER_ID,
    );
    expect(screen.getByRole("radio", { name: "DOCX" })).toBeChecked();
    expect(server.sentFiles).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(
      await screen.findByText("Файл отправлен в чат бота"),
    ).toBeInTheDocument();
    expect(screen.getByText("poedinok-2026-02-14.docx")).toBeInTheDocument();
    // Повтор идёт с тем же ключом, поэтому второй файл не отправляется.
    expect(server.exportKeys).toHaveLength(2);
    expect(server.exportKeys[1]).toBe(server.exportKeys[0]);
    expect(server.sentFiles).toEqual(["poedinok-2026-02-14.docx"]);
  });

  it("исчезнувшая цель даёт «Не найдено.» без повтора и не сбрасывает выбор", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(
      server,
      `/export?bookId=${ACTIVE_BOOK_ID}&chapterId=${SECOND_CHAPTER_ID}`,
    );
    const bookSelect = await waitForBook(ACTIVE_BOOK_ID);
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Глава" })).toBeChecked();
    });
    // Главу удалили между загрузкой структуры и экспортом: сервер отвечает 404.
    server.removeChapter(SECOND_CHAPTER_ID);
    await user.click(screen.getByRole("radio", { name: "Markdown" }));
    await user.click(
      screen.getByRole("button", { name: "Отправить файл в чат" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Не найдено.");
    expect(alert).toHaveTextContent("Книга или глава не найдена среди ваших.");
    expect(
      within(alert).queryByRole("button", { name: "Повторить" }),
    ).toBeNull();
    // Выбор остаётся прежним, чтобы автор мог исправить цель.
    expect(bookSelect).toHaveValue(ACTIVE_BOOK_ID);
    expect(screen.getByRole("combobox", { name: "Глава" })).toHaveValue(
      SECOND_CHAPTER_ID,
    );
    expect(screen.getByRole("radio", { name: "Markdown" })).toBeChecked();
    expect(server.sentFiles).toEqual([]);
  });
});

describe("экран «Экспорт»: вёрстка формы и квитанции", () => {
  it("оформляет форму экспорта, варианты и квитанцию", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server);
    await waitForBook(ACTIVE_BOOK_ID);
    const summary = await screen.findByText("Глав: 2 · Всего: 150 слов");
    expect(summary).toHaveClass("export__summary");

    expect(document.querySelector("form.export")).not.toBeNull();
    const bookSelect = screen.getByLabelText("Книга");
    expect(bookSelect).toHaveClass("field__control");
    expect(bookSelect.closest(".field")).toHaveClass("export__field");
    expect(
      screen.getByRole("group", { name: "Что экспортировать" }),
    ).toHaveClass("export__group");
    expect(screen.getByRole("group", { name: "Формат" })).toHaveClass(
      "export__group",
    );

    const scopeBook = screen
      .getByRole("radio", { name: "Вся книга" })
      .closest("label");
    expect(scopeBook).toHaveClass("export__option");
    expect(scopeBook?.parentElement).toHaveClass("export__options");
    expect(
      screen.getByRole("radio", { name: "Глава" }).closest("label"),
    ).toHaveClass("export__option");
    for (const name of ["Markdown", "DOCX"]) {
      expect(screen.getByRole("radio", { name }).closest("label")).toHaveClass(
        "export__option",
      );
    }

    const submit = screen.getByRole("button", {
      name: "Отправить файл в чат",
    });
    expect(submit).toHaveClass("button", "button--primary", "button--full");

    await user.click(screen.getByRole("radio", { name: "Markdown" }));
    await user.click(submit);

    const receipt = await screen.findByRole("status");
    expect(receipt).toHaveClass("export__result", "export__result--sent");
    expect(receipt).toHaveAttribute("role", "status");
    expect(screen.getByText("Файл отправлен в чат бота")).toHaveClass(
      "export__result-title",
    );
    expect(screen.getByText("povest-2026-02-14.md")).toHaveClass("export__result-file");
  });
});

describe("экран «Экспорт»: возврат и оболочка", () => {
  it("ссылка «Назад» и Telegram BackButton ведут в главу из предвыбора", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();
    const telegram = fakeTelegramWithBack(TEST_INIT_DATA);
    const path = `/export?bookId=${OTHER_BOOK_ID}&chapterId=${OTHER_CHAPTER_ID}`;

    renderExport(server, path, telegram);
    await waitForBook(OTHER_BOOK_ID);

    const backLink = screen.getByRole("link", { name: "Назад" });
    expect(backLink).toHaveAttribute("href", `/chapters/${OTHER_CHAPTER_ID}`);
    await waitFor(() => {
      expect(telegram.isBackVisible()).toBe(true);
    });
    await user.click(backLink);
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/chapters/${OTHER_CHAPTER_ID}`);
    });
    cleanup();

    renderExport(server, path, telegram);
    await waitForBook(OTHER_BOOK_ID);
    await waitFor(() => {
      expect(telegram.isBackVisible()).toBe(true);
    });
    act(() => {
      telegram.pressBack();
    });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/chapters/${OTHER_CHAPTER_ID}`);
    });
  });

  it("меню-переплёт открывает /export, где по умолчанию выбрана активная книга", async () => {
    const user = userEvent.setup();
    const server = new FakeExportServer();

    renderExport(server, "/toc");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    const exportLink = within(dialog).getByRole("link", { name: "Экспорт" });
    expect(exportLink).toHaveAttribute("href", "/export");

    await user.click(exportLink);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/export");
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Экспорт" }),
    ).toBeInTheDocument();
    const bookSelect = await waitForBook(ACTIVE_BOOK_ID);
    expect(bookSelect).toHaveValue(ACTIVE_BOOK_ID);
    expect(
      screen.getByRole("radio", { name: "Вся книга" }),
    ).toBeChecked();
    expect(server.calls.some((call) => /activate/u.test(call.url))).toBe(false);
  });
});

describe("экран «Экспорт»: доступ", () => {
  it("401 показывает «Откройте из бота» и не запрашивает книги", async () => {
    const server = new FakeExportServer({ unauthorized: true });

    renderExport(server);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Книга")).toBeNull();
    expect(server.calls).toHaveLength(1);
  });
});
