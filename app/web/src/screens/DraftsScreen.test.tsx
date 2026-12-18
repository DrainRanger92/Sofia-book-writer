/**
 * Компонентные тесты экрана «Черновики» (specs/007-dictation-drafts §7.3,
 * 007/T-006).
 *
 * Сеть не используется: `ApiClient` получает фейковый `fetchImpl`, который
 * ведёт себя как сервер списка/деталей/действий `dictation_texts`, книг и глав.
 * Проверяются статусы по таблице §4.1, цель и превью, раскрытие длинного
 * текста, подтверждение в целевую или выбранную главу, форматирование и
 * повтор, черновик, удаление, изоляция элементов, блокировка кнопок,
 * состояния загрузки/пустого/ошибки, `404`, опрос `queued`/`running` и
 * отсутствие `initData` в DOM и консоли.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApiDictationFormatStatus,
  DictationTextConfirmResponse,
  DictationTextDetail,
  DictationTextListItem,
  DictationTextsListResponse,
} from "@contracts";
import {
  ApiClient,
  IDEMPOTENCY_HEADER,
  INIT_DATA_HEADER,
} from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import { DRAFTS_POLL_INTERVAL_MS, DraftsScreen } from "./DraftsScreen";
import { PATHS } from "../paths";
import { TelegramProvider } from "../telegram/context";
import {
  apiError,
  deferred,
  fakeTelegram,
  jsonResponse,
  TEST_INIT_DATA,
  type Deferred,
} from "../test/fakes";
import type { TelegramContext } from "../telegram/adapter";

const TEXT_ID_1 = "11111111-1111-4111-8111-111111111111";
const TEXT_ID_2 = "22222222-2222-4222-8222-222222222222";
const TEXT_ID_3 = "33333333-3333-4333-8333-333333333333";
const BOOK_ID_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const BOOK_ID_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const CHAPTER_ID_1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const CHAPTER_ID_2 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
const CHAPTER_ID_3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const LONG_TEXT = `${"Длинная фраза черновика без обрезки. ".repeat(70)}\n\n${"Последний абзац. ".repeat(30)}`.trim();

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
  text: string;
}

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

function testBook(id: string, title: string, isActive = false): TestBook {
  return {
    id,
    title,
    isActive,
    createdAt: "2026-02-14T10:00:00.000Z",
  };
}

function testChapter(
  id: string,
  title: string,
  position = 0,
  text = "",
): TestChapter {
  const trimmed = text.trim();
  return {
    id,
    title,
    position,
    text,
    wordCount: trimmed === "" ? 0 : trimmed.split(/\s+/u).length,
  };
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/u).length;
}

interface DetailOverrides {
  id?: string;
  title?: string | null;
  state?: "unconfirmed" | "draft";
  formatStatus?: ApiDictationFormatStatus;
  rawText?: string;
  formattedText?: string | null;
  target?: DictationTextDetail["target"];
  createdAt?: string;
  updatedAt?: string;
}

function defaultTarget(): DictationTextDetail["target"] {
  return {
    bookId: BOOK_ID_1,
    bookTitle: "Повесть",
    chapterId: CHAPTER_ID_1,
    chapterTitle: "Начало",
  };
}

function makeDetail(overrides: DetailOverrides = {}): DictationTextDetail {
  return {
    id: overrides.id ?? TEXT_ID_1,
    title: overrides.title ?? null,
    state: overrides.state ?? "unconfirmed",
    formatStatus: overrides.formatStatus ?? "idle",
    rawText: overrides.rawText ?? "Исходный текст черновика.",
    formattedText: overrides.formattedText ?? null,
    target:
      overrides.target === undefined ? defaultTarget() : overrides.target,
    createdAt: overrides.createdAt ?? "2026-02-14T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-02-14T10:00:00.000Z",
  };
}

function listItemFromDetail(detail: DictationTextDetail): DictationTextListItem {
  return {
    id: detail.id,
    title: detail.title,
    state: detail.state,
    formatStatus: detail.formatStatus,
    preview: detail.rawText.slice(0, 200),
    hasFormatted:
      detail.formattedText !== null && detail.formattedText.trim() !== "",
    target: detail.target,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
  };
}

function noContent(): Response {
  return { ok: true, status: 204, text: async () => "" } as Response;
}

function notFound(): Response {
  return apiError(404, "not_found", "Не найдено.");
}

/**
 * Фейковый сервер: список/детали текстов, книги и главы, действия с записями.
 * Ошибки, задержки и статусы ответа управляются полями сервера.
 */
class DraftsFakeServer {
  items: DictationTextListItem[] = [];
  details = new Map<string, DictationTextDetail>();
  books: TestBook[];
  chaptersByBook = new Map<string, TestChapter[]>();
  calls: RecordedCall[] = [];
  listError: Response | null = null;
  listFailOnce = false;
  detailErrors = new Map<string, Response>();
  formatError: Response | null = null;
  draftError: Response | null = null;
  confirmError: Response | null = null;
  deleteErrors = new Map<string, Response>();
  formatGate: Deferred<void> | null = null;
  draftGate: Deferred<void> | null = null;
  confirmGate: Deferred<void> | null = null;
  deleteGate: Deferred<void> | null = null;
  /** Статус, с которым фейк отвечает на `POST .../format` (по умолчанию queued). */
  formatResponseStatus: ApiDictationFormatStatus = "queued";
  formattedText = "Отформатированный текст.";

  constructor(options: {
    books?: TestBook[];
    chaptersByBook?: Map<string, TestChapter[]>;
  } = {}) {
    this.books = options.books ?? [testBook(BOOK_ID_1, "Повесть", true)];
    this.chaptersByBook =
      options.chaptersByBook ??
      new Map([
        [
          BOOK_ID_1,
          [
            testChapter(CHAPTER_ID_1, "Начало", 0, "Первая строка."),
            testChapter(CHAPTER_ID_2, "Продолжение", 1),
          ],
        ],
      ]);
  }

  addText(overrides: DetailOverrides = {}): DictationTextDetail {
    const detail = makeDetail(overrides);
    this.details.set(detail.id, detail);
    this.items.push(listItemFromDetail(detail));
    return detail;
  }

  callsTo(path: string, method?: string): RecordedCall[] {
    return this.calls.filter(
      (call) =>
        call.url === path && (method === undefined || call.method === method),
    );
  }

  findChapter(
    chapterId: string,
  ): { book: TestBook; chapter: TestChapter } | null {
    for (const book of this.books) {
      const chapter = (this.chaptersByBook.get(book.id) ?? []).find(
        (entry) => entry.id === chapterId,
      );
      if (chapter) {
        return { book, chapter };
      }
    }
    return null;
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    this.calls.push({ method, url, headers, body });

    if (url === "/api/dictation/texts" && method === "GET") {
      if (this.listFailOnce) {
        this.listFailOnce = false;
        throw new TypeError("Failed to fetch");
      }
      if (this.listError) {
        return this.listError;
      }
      const response: DictationTextsListResponse = {
        items: this.items.map((item) => ({ ...item, target: item.target ? { ...item.target } : null })),
      };
      return jsonResponse(response);
    }

    const actionMatch =
      /^\/api\/dictation\/texts\/([^/]+)\/(format|draft|confirm)$/u.exec(url);
    if (actionMatch && method === "POST") {
      const textId = actionMatch[1] ?? "";
      if (actionMatch[2] === "format") {
        return this.formatText(textId);
      }
      if (actionMatch[2] === "draft") {
        return this.draftText(textId);
      }
      return this.confirmText(textId, body);
    }

    const detailMatch = /^\/api\/dictation\/texts\/([^/]+)$/u.exec(url);
    if (detailMatch) {
      const textId = detailMatch[1] ?? "";
      if (method === "GET") {
        const error = this.detailErrors.get(textId);
        if (error) {
          return error;
        }
        const detail = this.details.get(textId);
        const active = this.items.some((item) => item.id === textId);
        if (!detail || !active) {
          return notFound();
        }
        return jsonResponse({
          text: { ...detail, target: detail.target ? { ...detail.target } : null },
        });
      }
      if (method === "DELETE") {
        return this.deleteText(textId);
      }
    }

    if (url === "/api/books" && method === "GET") {
      return jsonResponse({
        books: this.books.map((book) => ({ ...book })),
        activeBookId: this.books.find((book) => book.isActive)?.id ?? null,
      });
    }

    const structureMatch = /^\/api\/books\/([^/]+)\/chapters$/u.exec(url);
    if (structureMatch && method === "GET") {
      const bookId = structureMatch[1] ?? "";
      const book = this.books.find((entry) => entry.id === bookId);
      if (!book) {
        return notFound();
      }
      const chapters = this.chaptersByBook.get(bookId) ?? [];
      return jsonResponse({
        book: { ...book },
        activeChapterId: chapters[0]?.id ?? null,
        chapters: chapters.map((chapter) => ({
          id: chapter.id,
          title: chapter.title,
          position: chapter.position,
          wordCount: chapter.wordCount,
        })),
        totalWords: chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0),
      });
    }

    return notFound();
  };

  private updateDetail(detail: DictationTextDetail): void {
    this.details.set(detail.id, detail);
    const index = this.items.findIndex((item) => item.id === detail.id);
    if (index >= 0) {
      this.items[index] = listItemFromDetail(detail);
    }
  }

  private async formatText(textId: string): Promise<Response> {
    if (this.formatGate) {
      await this.formatGate.promise;
    }
    if (this.formatError) {
      return this.formatError;
    }
    const detail = this.details.get(textId);
    const active = this.items.some((item) => item.id === textId);
    if (!detail || !active) {
      return notFound();
    }
    const next: DictationTextDetail = {
      ...detail,
      formatStatus: this.formatResponseStatus,
      formattedText:
        this.formatResponseStatus === "ready" ? this.formattedText : detail.formattedText,
      updatedAt: "2026-02-14T10:00:01.000Z",
    };
    this.updateDetail(next);
    return jsonResponse({ text: { ...next } }, 202);
  }

  private async draftText(textId: string): Promise<Response> {
    if (this.draftGate) {
      await this.draftGate.promise;
    }
    if (this.draftError) {
      return this.draftError;
    }
    const detail = this.details.get(textId);
    const active = this.items.some((item) => item.id === textId);
    if (!detail || !active) {
      return notFound();
    }
    const next: DictationTextDetail = { ...detail, state: "draft" };
    this.updateDetail(next);
    return jsonResponse({ text: { ...next } });
  }

  private async confirmText(
    textId: string,
    body: string | null,
  ): Promise<Response> {
    if (this.confirmGate) {
      await this.confirmGate.promise;
    }
    if (this.confirmError) {
      return this.confirmError;
    }
    const detail = this.details.get(textId);
    const active = this.items.some((item) => item.id === textId);
    if (!detail || !active) {
      return notFound();
    }
    const parsed = body
      ? (JSON.parse(body) as { variant?: string; chapterId?: string })
      : {};
    const variant = parsed.variant === "formatted" ? "formatted" : "raw";
    if (
      variant === "formatted" &&
      (detail.formatStatus !== "ready" ||
        detail.formattedText === null ||
        detail.formattedText.trim() === "")
    ) {
      return apiError(
        409,
        "format_not_ready",
        "Отформатированный текст ещё не готов.",
      );
    }
    const explicitChapterId =
      typeof parsed.chapterId === "string" ? parsed.chapterId : null;
    const chapterId = explicitChapterId ?? detail.target?.chapterId ?? null;
    if (chapterId === null) {
      const draft: DictationTextDetail = { ...detail, state: "draft" };
      this.updateDetail(draft);
      const response: DictationTextConfirmResponse = {
        kind: "draft_saved",
        textId,
        text: { ...draft },
        message:
          "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      };
      return jsonResponse(response);
    }
    const found = this.findChapter(chapterId);
    if (!found) {
      if (explicitChapterId !== null) {
        return notFound();
      }
      const draft: DictationTextDetail = { ...detail, state: "draft" };
      this.updateDetail(draft);
      const response: DictationTextConfirmResponse = {
        kind: "draft_saved",
        textId,
        text: { ...draft },
        message:
          "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      };
      return jsonResponse(response);
    }
    const addition =
      variant === "formatted"
        ? (detail.formattedText ?? "").trim()
        : detail.rawText.trim();
    found.chapter.text =
      found.chapter.text === ""
        ? addition
        : `${found.chapter.text}\n\n${addition}`;
    found.chapter.wordCount = countWords(found.chapter.text);
    this.items = this.items.filter((item) => item.id !== textId);
    this.details.delete(textId);
    const addedWords = countWords(addition);
    const response: DictationTextConfirmResponse = {
      kind: "appended",
      textId,
      chapter: {
        id: found.chapter.id,
        title: found.chapter.title,
        position: found.chapter.position,
        text: found.chapter.text,
        wordCount: found.chapter.wordCount,
      },
      addedWords,
    };
    return jsonResponse(response);
  }

  private async deleteText(textId: string): Promise<Response> {
    if (this.deleteGate) {
      await this.deleteGate.promise;
    }
    const error = this.deleteErrors.get(textId);
    if (error) {
      return error;
    }
    const active = this.items.some((item) => item.id === textId);
    if (!active) {
      return notFound();
    }
    this.items = this.items.filter((item) => item.id !== textId);
    this.details.delete(textId);
    return noContent();
  }
}

function renderDrafts(options: {
  server: DraftsFakeServer;
  telegram?: TelegramContext;
}): { telegram: TelegramContext } {
  const telegram = options.telegram ?? fakeTelegram(TEST_INIT_DATA);
  const client = new ApiClient({
    getInitData: () => telegram.initData,
    fetchImpl: options.server.fetch as typeof fetch,
  });
  render(
    <TelegramProvider context={telegram}>
      <ApiClientProvider client={client}>
        <QueryClientProvider client={createAppQueryClient()}>
          <MemoryRouter initialEntries={[PATHS.drafts]}>
            <Routes>
              <Route path={PATHS.drafts} element={<DraftsScreen />} />
              <Route path={PATHS.books} element={<p>Экран книг</p>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiClientProvider>
    </TelegramProvider>,
  );
  return { telegram };
}

function cardOf(target: string | HTMLElement): HTMLElement {
  const node = typeof target === "string" ? screen.getByText(target) : target;
  const card = node.closest("article");
  if (!card) {
    throw new Error("Не найдена карточка черновика");
  }
  return card;
}

function lastCall(server: DraftsFakeServer, path: string, method: string): RecordedCall {
  const calls = server.callsTo(path, method);
  const call = calls.at(-1);
  if (!call) {
    throw new Error(`Нет запроса ${method} ${path}`);
  }
  return call;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("экран «Черновики»: список, статусы и детали", () => {
  it("загружает список и статусы, цели и превью элементов", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      formatStatus: "idle",
      rawText: "Первый черновик.",
    });
    server.addText({
      id: TEXT_ID_2,
      formatStatus: "queued",
      rawText: "Текст в очереди.",
    });
    server.addText({
      id: TEXT_ID_3,
      formatStatus: "running",
      rawText: "Текст форматируется.",
    });
    server.addText({
      id: "44444444-4444-4444-8444-444444444444",
      formatStatus: "ready",
      rawText: "Готовый текст.",
      formattedText: "Отформатированный готовый текст.",
    });
    server.addText({
      id: "55555555-5555-4555-8555-555555555555",
      formatStatus: "failed",
      rawText: "Текст с ошибкой.",
    });
    server.addText({
      id: "66666666-6666-4666-8666-666666666666",
      state: "draft",
      formatStatus: "ready",
      rawText: "Черновик без цели.",
      formattedText: "Готовый черновик.",
      target: null,
    });

    renderDrafts({ server });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
    expect(await screen.findByText("Первый черновик.")).toBeInTheDocument();

    const first = cardOf("Первый черновик.");
    expect(within(first).getByText("Не подтверждено")).toBeInTheDocument();
    expect(within(first).getByText("Целевая глава: Начало")).toBeInTheDocument();

    expect(
      within(cardOf("Текст в очереди.")).getByText(
        "В очереди на форматирование",
      ),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Текст форматируется.")).getByText("Форматируется…"),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Готовый текст.")).getByText("Готово: выберите вариант"),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Текст с ошибкой.")).getByText("Ошибка форматирования"),
    ).toBeInTheDocument();
    const draftCard = cardOf("Черновик без цели.");
    expect(within(draftCard).getAllByText("Черновик")).toHaveLength(2);
    expect(
      within(draftCard).getByText("Готово: выберите вариант"),
    ).toBeInTheDocument();

    const calls = server.callsTo("/api/dictation/texts", "GET");
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
  });

  it("оформляет карточки черновиков: статусы, цель, полный текст и действия", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      formatStatus: "idle",
      rawText: "Первый текст для вёрстки.",
    });
    server.addText({
      id: TEXT_ID_2,
      formatStatus: "ready",
      rawText: "Готовый текст для вёрстки.",
      formattedText: "Отформатированный текст для вёрстки.",
    });
    server.addText({
      id: TEXT_ID_3,
      state: "draft",
      formatStatus: "failed",
      rawText: LONG_TEXT,
      target: null,
    });

    renderDrafts({ server });

    const first = cardOf(await screen.findByText("Первый текст для вёрстки."));
    expect(first).toHaveClass("drafts__card");
    const firstStatus = within(first).getByText("Не подтверждено");
    expect(firstStatus).toHaveClass(
      "drafts__status",
      "drafts__status--unconfirmed",
    );
    expect(firstStatus).toHaveAttribute("id");
    expect(first).toHaveAttribute("aria-labelledby", firstStatus.id);
    expect(within(first).getByText("Целевая глава: Начало")).toHaveClass(
      "drafts__target",
    );
    expect(within(first).getByText("Первый текст для вёрстки.")).toHaveClass(
      "drafts__preview",
    );
    expect(first.querySelector(".drafts__head")).not.toBeNull();

    const readyCard = cardOf("Готовый текст для вёрстки.");
    expect(within(readyCard).getByText("Готово: выберите вариант")).toHaveClass(
      "drafts__status",
      "drafts__status--ready",
    );
    expect(readyCard.querySelector(".drafts__variants")).not.toBeNull();
    expect(
      within(readyCard)
        .getByRole("radio", { name: "Исходный" })
        .closest("label"),
    ).toHaveClass("drafts__option");
    expect(
      within(readyCard).getByRole("button", { name: "Отформатировать" }),
    ).toHaveClass("button", "button--secondary");
    expect(
      within(readyCard).getByRole("button", { name: "Записать в главу" }),
    ).toHaveClass("button", "button--primary");
    expect(
      within(readyCard).getByRole("button", { name: "Удалить" }),
    ).toHaveClass("button", "button--danger");
    expect(readyCard.querySelector(".drafts__actions")).not.toBeNull();

    const draftCard = cardOf(LONG_TEXT.slice(0, 200));
    expect(within(draftCard).getByText("Ошибка форматирования")).toHaveClass(
      "drafts__stage",
      "drafts__stage--failed",
    );
    expect(within(draftCard).getAllByText("Черновик")[0]).toHaveClass(
      "drafts__status",
      "drafts__status--draft",
    );
    const summary = within(draftCard).getByText("Полный текст");
    expect(summary.tagName).toBe("SUMMARY");
    expect(summary).toHaveClass("drafts__summary");
    expect(draftCard.querySelector("details.drafts__details")).not.toBeNull();
    const pickerSummary = within(draftCard).getByText("Выбрать другую главу");
    expect(pickerSummary.tagName).toBe("SUMMARY");
    expect(pickerSummary).toHaveClass("drafts__summary");
    expect(pickerSummary.closest("details")).toHaveClass("drafts__picker");

    await user.click(summary);
    await waitFor(() => {
      expect(
        draftCard.querySelector(".drafts__full-text")?.textContent,
      ).toBe(LONG_TEXT);
    });
    expect(draftCard.querySelector(".drafts__full-text")).toHaveClass(
      "drafts__full-text",
    );
  });

  it("раскрывает полный длинный текст через детали без обрезки", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    const detail = server.addText({
      id: TEXT_ID_1,
      rawText: LONG_TEXT,
    });

    renderDrafts({ server });
    expect(await screen.findByText(detail.rawText.slice(0, 200))).toBeInTheDocument();

    await user.click(screen.getByText("Полный текст"));

    const details = document.querySelector("details.drafts__details");
    expect(details).not.toBeNull();
    expect(screen.getByText("Полный текст").tagName).toBe("SUMMARY");

    await waitFor(() => {
      const full = document.querySelector(".drafts__full-text");
      expect(full?.textContent).toBe(LONG_TEXT);
    });
    const full = document.querySelector(".drafts__full-text");
    expect(full?.className).toBe("drafts__full-text");
    expect(server.callsTo(`/api/dictation/texts/${TEXT_ID_1}`, "GET")).toHaveLength(1);
    expect(detail.rawText.endsWith("Последний абзац.")).toBe(true);
  });

  it("показывает «Загрузка черновиков…», пока список не пришёл", async () => {
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Текст после загрузки." });
    const gate = deferred<void>();
    const originalFetch = server.fetch;
    server.fetch = async (input, init) => {
      await gate.promise;
      return originalFetch(input, init);
    };

    renderDrafts({ server });

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Загрузка черновиков…",
    );

    gate.resolve();
    expect(await screen.findByText("Текст после загрузки.")).toBeInTheDocument();
    expect(screen.queryByText("Загрузка черновиков…")).toBeNull();
  });

  it("показывает пустое состояние «Черновиков пока нет»", async () => {
    const server = new DraftsFakeServer();
    renderDrafts({ server });

    expect(await screen.findByText("Черновиков пока нет")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(screen.getByRole("link", { name: "К книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
  });

  it("ошибка сети показывает русский текст и повтор", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Текст после повтора." });
    server.listFailOnce = true;

    renderDrafts({ server });

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("network_error");
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByText("Текст после повтора.")).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/texts", "GET")).toHaveLength(2);
  });

  it("404 списка показывает «Не найдено.» без названий, текста и id и без повтора", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      rawText: "Секретный текст чужого черновика.",
    });
    server.listError = apiError(404, "not_found", "Не найдено.");

    renderDrafts({ server });

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain(TEXT_ID_1);
    expect(text).not.toContain("Секретный текст чужого черновика.");
    expect(text).not.toContain("Начало");
    expect(text).not.toContain("not_found");
  });

  it("404 чужой записи при действии показывает «Не найдено.» и сохраняет остальные", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      rawText: "Первый текст.",
      target: {
        bookId: BOOK_ID_1,
        bookTitle: "Повесть",
        chapterId: CHAPTER_ID_1,
        chapterTitle: "Чужая глава",
      },
    });
    server.addText({
      id: TEXT_ID_2,
      rawText: "Второй текст.",
      target: {
        bookId: BOOK_ID_1,
        bookTitle: "Повесть",
        chapterId: CHAPTER_ID_2,
        chapterTitle: "Своя глава",
      },
    });
    server.deleteErrors.set(TEXT_ID_1, notFound());

    renderDrafts({ server });
    expect(await screen.findByText("Первый текст.")).toBeInTheDocument();

    const firstCard = cardOf("Первый текст.");
    await user.click(within(firstCard).getByRole("button", { name: "Удалить" }));

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(screen.getByText("Второй текст.")).toBeInTheDocument();
    expect(screen.getByText("Целевая глава: Своя глава")).toBeInTheDocument();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain(TEXT_ID_1);
    expect(text).not.toContain("Чужая глава");
    expect(text).not.toContain("Первый текст.");
  });

  it("не выводит initData в DOM и консоль", async () => {
    const marker = "drafts-init-data-marker-7f3a-do-not-leak";
    const consoleSpies = (["log", "info", "warn", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Текст для проверки." });

    renderDrafts({
      server,
      telegram: fakeTelegram(marker),
    });
    expect(await screen.findByText("Текст для проверки.")).toBeInTheDocument();

    expect(document.body.textContent ?? "").not.toContain(marker);
    expect(document.documentElement.outerHTML).not.toContain(marker);
    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        expect(call.map(String).join(" ")).not.toContain(marker);
      }
    }
    const listCall = server.callsTo("/api/dictation/texts", "GET")[0];
    expect(listCall?.headers.get(INIT_DATA_HEADER)).toBe(marker);
  });
});

describe("экран «Черновики»: действия и подтверждение", () => {
  it("«Записать в главу» пишет в целевую главу без явного выбора", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Текст в целевую главу." });

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Текст в целевую главу."));
    await user.click(within(card).getByRole("button", { name: "Записать в главу" }));

    const confirmPath = `/api/dictation/texts/${TEXT_ID_1}/confirm`;
    await waitFor(() => {
      expect(server.callsTo(confirmPath, "POST")).toHaveLength(1);
    });
    const call = lastCall(server, confirmPath, "POST");
    expect(JSON.parse(call.body ?? "{}")).toEqual({ variant: "raw" });
    expect(call.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText("Текст записан в главу «Начало»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Текст в целевую главу.")).toBeNull();
    expect(server.chaptersByBook.get(BOOK_ID_1)?.[0]?.text).toBe(
      "Первая строка.\n\nТекст в целевую главу.",
    );
  });

  it("подтверждение с удалённой целью сохраняет черновик и показывает сообщение", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      rawText: "Текст без цели.",
      target: null,
    });

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Текст без цели."));
    await user.click(within(card).getByRole("button", { name: "Записать в главу" }));

    expect(
      await screen.findByText(
        "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      ),
    ).toBeInTheDocument();
    const updated = cardOf("Текст без цели.");
    expect(within(updated).getAllByText("Черновик").length).toBeGreaterThanOrEqual(1);
    expect(
      within(updated).getByRole("button", { name: "Сохранить в черновик" }),
    ).toBeDisabled();
    expect(server.chaptersByBook.get(BOOK_ID_1)?.[0]?.text).toBe(
      "Первая строка.",
    );
  });

  it("выбирает книгу и главу и записывает текст в выбранную главу", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer({
      books: [
        testBook(BOOK_ID_1, "Повесть", true),
        testBook(BOOK_ID_2, "Роман"),
      ],
      chaptersByBook: new Map([
        [
          BOOK_ID_1,
          [
            testChapter(CHAPTER_ID_1, "Начало", 0, "Первая строка."),
            testChapter(CHAPTER_ID_2, "Продолжение", 1),
          ],
        ],
        [BOOK_ID_2, [testChapter(CHAPTER_ID_3, "Пролог", 0)]],
      ]),
    });
    server.addText({ id: TEXT_ID_1, rawText: "Текст в другую главу." });

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Текст в другую главу."));
    await user.click(
      within(card).getByText("Выбрать другую главу"),
    );

    const bookSelect = await screen.findByLabelText("Книга");
    await user.selectOptions(bookSelect, BOOK_ID_2);
    expect(await screen.findByRole("option", { name: "Пролог" })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Глава"), CHAPTER_ID_3);
    await user.click(within(card).getByRole("button", { name: "Записать в главу" }));

    const confirmPath = `/api/dictation/texts/${TEXT_ID_1}/confirm`;
    await waitFor(() => {
      expect(server.callsTo(confirmPath, "POST")).toHaveLength(1);
    });
    const call = lastCall(server, confirmPath, "POST");
    expect(JSON.parse(call.body ?? "{}")).toEqual({
      variant: "raw",
      chapterId: CHAPTER_ID_3,
    });
    expect(call.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText("Текст записан в главу «Пролог»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Текст в другую главу.")).toBeNull();
    expect(server.callsTo("/api/books", "GET")).toHaveLength(1);
    expect(
      server.callsTo(`/api/books/${BOOK_ID_2}/chapters`, "GET"),
    ).toHaveLength(1);
  });

  it("форматирует текст, повторяет после ошибки и сбрасывает ключ при смене действия", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      formatStatus: "failed",
      rawText: "Текст для формата.",
    });
    server.formatError = apiError(
      500,
      "internal_error",
      "Не удалось отформатировать. Попробуйте ещё раз.",
    );

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Текст для формата."));
    const formatPath = `/api/dictation/texts/${TEXT_ID_1}/format`;

    await user.click(
      within(card).getByRole("button", { name: "Повторить форматирование" }),
    );
    expect(
      await screen.findByText("Не удалось отформатировать. Попробуйте ещё раз."),
    ).toBeInTheDocument();
    expect(server.callsTo(formatPath, "POST")).toHaveLength(1);
    const firstKey = lastCall(server, formatPath, "POST").headers.get(
      IDEMPOTENCY_HEADER,
    );
    expect(firstKey).toMatch(UUID_PATTERN);

    // Повтор после ошибки сохраняет тот же Idempotency-Key.
    await user.click(
      within(card).getByRole("button", { name: "Повторить форматирование" }),
    );
    await waitFor(() => {
      expect(server.callsTo(formatPath, "POST")).toHaveLength(2);
    });
    expect(
      lastCall(server, formatPath, "POST").headers.get(IDEMPOTENCY_HEADER),
    ).toBe(firstKey);

    // Успешный повтор сбрасывает ключ; ответ снова failed оставляет кнопку.
    server.formatError = null;
    server.formatResponseStatus = "failed";
    await user.click(
      within(card).getByRole("button", { name: "Повторить форматирование" }),
    );
    await waitFor(() => {
      expect(server.callsTo(formatPath, "POST")).toHaveLength(3);
    });
    expect(
      lastCall(server, formatPath, "POST").headers.get(IDEMPOTENCY_HEADER),
    ).toBe(firstKey);
    await waitFor(() => {
      expect(
        within(card).getByText("Ошибка форматирования"),
      ).toBeInTheDocument();
    });

    await user.click(
      within(card).getByRole("button", { name: "Повторить форматирование" }),
    );
    await waitFor(() => {
      expect(server.callsTo(formatPath, "POST")).toHaveLength(4);
    });
    const afterSuccessKey = lastCall(server, formatPath, "POST").headers.get(
      IDEMPOTENCY_HEADER,
    );
    expect(afterSuccessKey).toMatch(UUID_PATTERN);
    expect(afterSuccessKey).not.toBe(firstKey);

    // Смена действия — новый ключ.
    await user.click(
      within(card).getByRole("button", { name: "Сохранить в черновик" }),
    );
    const draftPath = `/api/dictation/texts/${TEXT_ID_1}/draft`;
    await waitFor(() => {
      expect(server.callsTo(draftPath, "POST")).toHaveLength(1);
    });
    const draftKey = lastCall(server, draftPath, "POST").headers.get(
      IDEMPOTENCY_HEADER,
    );
    expect(draftKey).toMatch(UUID_PATTERN);
    expect(draftKey).not.toBe(afterSuccessKey);
    expect(JSON.parse(lastCall(server, formatPath, "POST").body ?? "{}")).toEqual(
      {},
    );
  });

  it("сохраняет в черновик и показывает признак черновика", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Текст станет черновиком." });
    server.addText({ id: TEXT_ID_2, rawText: "Второй текст остаётся." });

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Текст станет черновиком."));
    await user.click(
      within(card).getByRole("button", { name: "Сохранить в черновик" }),
    );
    const draftPath = `/api/dictation/texts/${TEXT_ID_1}/draft`;
    await waitFor(() => {
      expect(server.callsTo(draftPath, "POST")).toHaveLength(1);
    });
    expect(
      lastCall(server, draftPath, "POST").headers.get(IDEMPOTENCY_HEADER),
    ).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText("Текст сохранён в черновик."),
    ).toBeInTheDocument();
    const updated = cardOf("Текст станет черновиком.");
    expect(within(updated).getAllByText("Черновик").length).toBeGreaterThanOrEqual(1);
    expect(
      within(updated).getByRole("button", { name: "Сохранить в черновик" }),
    ).toBeDisabled();
    expect(screen.getByText("Второй текст остаётся.")).toBeInTheDocument();
  });

  it("удаляет только выбранный элемент и не теряет остальные", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Первый на удаление." });
    server.addText({ id: TEXT_ID_2, rawText: "Второй остаётся." });

    renderDrafts({ server });
    const card = cardOf(await screen.findByText("Первый на удаление."));
    await user.click(within(card).getByRole("button", { name: "Удалить" }));

    expect(await screen.findByText("Текст удалён.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Первый на удаление.")).toBeNull();
    });
    expect(screen.getByText("Второй остаётся.")).toBeInTheDocument();
    const deleteCall = lastCall(
      server,
      `/api/dictation/texts/${TEXT_ID_1}`,
      "DELETE",
    );
    expect(deleteCall.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
    expect(server.items.map((item) => item.id)).toEqual([TEXT_ID_2]);
  });

  it("блокирует кнопки элемента на время запроса и не блокирует соседние", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: TEXT_ID_1, rawText: "Первый запрос." });
    server.addText({ id: TEXT_ID_2, rawText: "Соседний элемент." });
    const gate = deferred<void>();
    server.draftGate = gate;

    renderDrafts({ server });
    const firstCard = cardOf(await screen.findByText("Первый запрос."));
    const secondCard = cardOf("Соседний элемент.");
    await user.click(
      within(firstCard).getByRole("button", { name: "Сохранить в черновик" }),
    );

    await waitFor(() => {
      expect(server.callsTo(`/api/dictation/texts/${TEXT_ID_1}/draft`, "POST")).toHaveLength(1);
    });
    expect(
      within(firstCard).getByRole("button", { name: "Сохранить в черновик" }),
    ).toBeDisabled();
    expect(within(firstCard).getByRole("button", { name: "Удалить" })).toBeDisabled();
    expect(
      within(firstCard).getByRole("button", { name: "Записать в главу" }),
    ).toBeDisabled();
    expect(
      within(firstCard).getByRole("button", { name: "Отформатировать" }),
    ).toBeDisabled();
    expect(
      within(secondCard).getByRole("button", { name: "Удалить" }),
    ).toBeEnabled();

    gate.resolve();
    expect(
      await screen.findByText("Текст сохранён в черновик."),
    ).toBeInTheDocument();
    expect(
      within(secondCard).getByRole("button", { name: "Удалить" }),
    ).toBeEnabled();
  });
});

describe("экран «Черновики»: опрос статусов", () => {
  it("опрос списка при queued/running меняет статусы и останавливается без активных задач", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: TEXT_ID_1,
      formatStatus: "queued",
      rawText: "Ожидает форматирования.",
    });
    server.addText({
      id: TEXT_ID_2,
      formatStatus: "running",
      rawText: "Форматируется сейчас.",
    });

    renderDrafts({ server });
    expect(
      await screen.findByText("В очереди на форматирование"),
    ).toBeInTheDocument();
    expect(screen.getByText("Форматируется…")).toBeInTheDocument();

    const firstItem = server.items.find((item) => item.id === TEXT_ID_1);
    const secondItem = server.items.find((item) => item.id === TEXT_ID_2);
    const firstDetail = server.details.get(TEXT_ID_1);
    const secondDetail = server.details.get(TEXT_ID_2);
    if (!firstItem || !secondItem || !firstDetail || !secondDetail) {
      throw new Error("Фейковые тексты не созданы");
    }
    firstItem.formatStatus = "ready";
    firstItem.hasFormatted = true;
    firstDetail.formatStatus = "ready";
    firstDetail.formattedText = "Отформатированный текст.";
    secondItem.formatStatus = "failed";
    secondDetail.formatStatus = "failed";

    expect(
      await screen.findByText("Готово: выберите вариант", undefined, {
        timeout: DRAFTS_POLL_INTERVAL_MS + 2_000,
      }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Ошибка форматирования")).toBeInTheDocument();

    const callsAfterReady = server.callsTo("/api/dictation/texts", "GET").length;
    expect(callsAfterReady).toBeGreaterThanOrEqual(2);
    // Опрос остановился: без queued/running новых запросов списка нет.
    await wait(DRAFTS_POLL_INTERVAL_MS + 200);
    expect(server.callsTo("/api/dictation/texts", "GET").length).toBe(
      callsAfterReady,
    );
  }, 15_000);
});
