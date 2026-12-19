/**
 * Фейковый сервер черновиков для компонентных тестов «Черновиков» и шторки
 * «Просмотр черновика» (009/T-013).
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl` этого сервера.
 * Повторяет семантику HTTP-слоя: серверный поиск `?q=`, `title` и `PATCH`
 * переименования (нормализация, `400`/`404`), `format`/`draft`/`confirm`
 * (`appended`/`draft_saved`, `409`, идемпотентный повтор), `DELETE`, книги и
 * главы. Ошибки, задержки и состояние меняются полями сервера.
 */
import type {
  ApiDictationFormatStatus,
  DictationTextConfirmResponse,
  DictationTextDetail,
  DictationTextListItem,
} from "@contracts";
import {
  DICTATION_TITLE_MAX_LENGTH,
  DICTATION_TITLE_TOO_LONG_MESSAGE,
} from "../../../src/api/contracts.js";
import { apiError, jsonResponse, type Deferred } from "./fakes";

export const DRAFT_TEXT_ID_1 = "11111111-1111-4111-8111-111111111111";
export const DRAFT_TEXT_ID_2 = "22222222-2222-4222-8222-222222222222";
export const DRAFT_TEXT_ID_3 = "33333333-3333-4333-8333-333333333333";
export const DRAFT_BOOK_ID_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
export const DRAFT_BOOK_ID_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
export const DRAFT_CHAPTER_ID_1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
export const DRAFT_CHAPTER_ID_2 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
export const DRAFT_CHAPTER_ID_3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";

export const DRAFT_TITLE_TOO_LONG_MESSAGE = DICTATION_TITLE_TOO_LONG_MESSAGE;
export const DRAFT_SAVED_MESSAGE =
  "Целевая глава не выбрана или удалена. Текст сохранён как черновик.";

export const LONG_DRAFT_TEXT = `${"Длинная фраза черновика без обрезки. ".repeat(70)}\n\n${"Последний абзац. ".repeat(30)}`.trim();

export interface TestBook {
  id: string;
  title: string;
  isActive: boolean;
  createdAt: string;
}

export interface TestChapter {
  id: string;
  title: string;
  position: number;
  wordCount: number;
  text: string;
}

export interface RecordedCall {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body: string | null;
}

export function testBook(
  id: string,
  title: string,
  isActive = false,
): TestBook {
  return {
    id,
    title,
    isActive,
    createdAt: "2026-02-14T10:00:00.000Z",
  };
}

export function testChapter(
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

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/u).length;
}

export interface DetailOverrides {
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

export function defaultDraftTarget(): DictationTextDetail["target"] {
  return {
    bookId: DRAFT_BOOK_ID_1,
    bookTitle: "Повесть",
    chapterId: DRAFT_CHAPTER_ID_1,
    chapterTitle: "Начало",
  };
}

export function makeDraftDetail(
  overrides: DetailOverrides = {},
): DictationTextDetail {
  return {
    id: overrides.id ?? DRAFT_TEXT_ID_1,
    title: overrides.title ?? null,
    state: overrides.state ?? "unconfirmed",
    formatStatus: overrides.formatStatus ?? "idle",
    rawText: overrides.rawText ?? "Исходный текст черновика.",
    formattedText: overrides.formattedText ?? null,
    target:
      overrides.target === undefined
        ? defaultDraftTarget()
        : overrides.target,
    createdAt: overrides.createdAt ?? "2026-02-14T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-02-14T10:00:00.000Z",
  };
}

export function listItemFromDraftDetail(
  detail: DictationTextDetail,
): DictationTextListItem {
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

function copyDetail(detail: DictationTextDetail): DictationTextDetail {
  return {
    ...detail,
    target: detail.target ? { ...detail.target } : null,
  };
}

function copyListItem(item: DictationTextListItem): DictationTextListItem {
  return {
    ...item,
    target: item.target ? { ...item.target } : null,
  };
}

function noContent(): Response {
  return { ok: true, status: 204, text: async () => "" } as Response;
}

function notFound(): Response {
  return apiError(404, "not_found", "Не найдено.");
}

export class DraftsFakeServer {
  items: DictationTextListItem[] = [];
  details = new Map<string, DictationTextDetail>();
  books: TestBook[];
  chaptersByBook = new Map<string, TestChapter[]>();
  calls: RecordedCall[] = [];
  /** Ошибка всех запросов списка (например, `404` или `503`). */
  listError: Response | null = null;
  /** Ошибка списка для конкретного `q` (ключ — точный query, `""` — без q). */
  listErrorsByQuery = new Map<string, Response>();
  /** Ошибка поиска при любом непустом `q`. */
  searchError: Response | null = null;
  listFailOnce = false;
  /** Не фильтровать на сервере: проверка отсутствия клиентской фильтрации. */
  ignoreSearch = false;
  /** Задержка ответа списка по значению `q`. */
  listGates = new Map<string, Deferred<void>>();
  detailErrors = new Map<string, Response>();
  renameError: Response | null = null;
  renameErrors = new Map<string, Response>();
  renameFailOnce = false;
  renameGate: Deferred<void> | null = null;
  formatError: Response | null = null;
  formatFailOnce = false;
  draftError: Response | null = null;
  draftFailOnce = false;
  confirmError: Response | null = null;
  confirmFailOnce = false;
  deleteErrors = new Map<string, Response>();
  deleteFailOnce = false;
  formatGate: Deferred<void> | null = null;
  draftGate: Deferred<void> | null = null;
  confirmGate: Deferred<void> | null = null;
  deleteGate: Deferred<void> | null = null;
  formatResponseStatus: ApiDictationFormatStatus = "queued";
  formattedText = "Отформатированный текст.";

  constructor(options: {
    books?: TestBook[];
    chaptersByBook?: Map<string, TestChapter[]>;
  } = {}) {
    this.books = options.books ?? [testBook(DRAFT_BOOK_ID_1, "Повесть", true)];
    this.chaptersByBook =
      options.chaptersByBook ??
      new Map([
        [
          DRAFT_BOOK_ID_1,
          [
            testChapter(DRAFT_CHAPTER_ID_1, "Начало", 0, "Первая строка."),
            testChapter(DRAFT_CHAPTER_ID_2, "Продолжение", 1),
          ],
        ],
      ]);
  }

  addText(overrides: DetailOverrides = {}): DictationTextDetail {
    const detail = makeDraftDetail(overrides);
    this.details.set(detail.id, detail);
    this.items.push(listItemFromDraftDetail(detail));
    return detail;
  }

  callsTo(path: string, method?: string): RecordedCall[] {
    return this.calls.filter(
      (call) =>
        call.path === path && (method === undefined || call.method === method),
    );
  }

  listCalls(): RecordedCall[] {
    return this.callsTo("/api/dictation/texts", "GET");
  }

  queryOf(call: RecordedCall): string | null {
    return new URL(call.url, "http://drafts.test").searchParams.get("q");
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
    const parsed = new URL(url, "http://drafts.test");
    const path = parsed.pathname;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    this.calls.push({ method, url, path, headers, body });

    if (path === "/api/dictation/texts" && method === "GET") {
      const q = parsed.searchParams.get("q") ?? "";
      const gate = this.listGates.get(q);
      if (gate) {
        await gate.promise;
      }
      if (this.listFailOnce) {
        this.listFailOnce = false;
        throw new TypeError("Failed to fetch");
      }
      const error = this.listErrorsByQuery.get(q) ?? this.listError;
      if (error) {
        return error;
      }
      if (q.trim() !== "" && this.searchError) {
        return this.searchError;
      }
      const response: {
        items: DictationTextListItem[];
      } = { items: this.filteredItems(q).map(copyListItem) };
      return jsonResponse(response);
    }

    const actionMatch =
      /^\/api\/dictation\/texts\/([^/]+)\/(format|draft|confirm)$/u.exec(path);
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

    const detailMatch = /^\/api\/dictation\/texts\/([^/]+)$/u.exec(path);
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
        return jsonResponse({ text: copyDetail(detail) });
      }
      if (method === "PATCH") {
        return this.renameText(textId, body);
      }
      if (method === "DELETE") {
        return this.deleteText(textId);
      }
    }

    if (path === "/api/books" && method === "GET") {
      return jsonResponse({
        books: this.books.map((book) => ({ ...book })),
        activeBookId: this.books.find((book) => book.isActive)?.id ?? null,
      });
    }

    const structureMatch = /^\/api\/books\/([^/]+)\/chapters$/u.exec(path);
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

  private filteredItems(q: string): DictationTextListItem[] {
    const normalized = q.trim().toLowerCase();
    if (normalized === "" || this.ignoreSearch) {
      return this.items;
    }
    return this.items.filter((item) => {
      const detail = this.details.get(item.id);
      const haystack = `${item.title ?? ""}\n${detail?.rawText ?? ""}`.toLowerCase();
      return haystack.includes(normalized);
    });
  }

  private updateDetail(detail: DictationTextDetail): void {
    this.details.set(detail.id, detail);
    const index = this.items.findIndex((item) => item.id === detail.id);
    if (index >= 0) {
      this.items[index] = listItemFromDraftDetail(detail);
    }
  }

  private async renameText(
    textId: string,
    body: string | null,
  ): Promise<Response> {
    if (this.renameGate) {
      await this.renameGate.promise;
    }
    const error = this.renameErrors.get(textId) ?? this.renameError;
    if (error) {
      return error;
    }
    if (this.renameFailOnce) {
      this.renameFailOnce = false;
      throw new TypeError("Failed to fetch");
    }
    const detail = this.details.get(textId);
    const active = this.items.some((item) => item.id === textId);
    if (!detail || !active) {
      return notFound();
    }
    const parsed = body === null ? undefined : (JSON.parse(body) as unknown);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("title" in parsed)
    ) {
      return apiError(
        400,
        "validation_error",
        "Название черновика должно быть строкой или пустым.",
      );
    }
    const rawTitle = (parsed as { title: unknown }).title;
    if (rawTitle !== null && typeof rawTitle !== "string") {
      return apiError(
        400,
        "validation_error",
        "Название черновика должно быть строкой или пустым.",
      );
    }
    let title: string | null;
    if (rawTitle === null) {
      title = null;
    } else {
      const trimmed = rawTitle.trim();
      if (trimmed === "") {
        title = null;
      } else if ([...trimmed].length > DICTATION_TITLE_MAX_LENGTH) {
        return apiError(400, "title_too_long", DICTATION_TITLE_TOO_LONG_MESSAGE);
      } else {
        title = trimmed;
      }
    }
    const next: DictationTextDetail = {
      ...detail,
      title,
      updatedAt: "2026-02-14T10:05:00.000Z",
    };
    this.updateDetail(next);
    return jsonResponse({ text: copyDetail(next) });
  }

  private async formatText(textId: string): Promise<Response> {
    if (this.formatGate) {
      await this.formatGate.promise;
    }
    if (this.formatError) {
      return this.formatError;
    }
    if (this.formatFailOnce) {
      this.formatFailOnce = false;
      throw new TypeError("Failed to fetch");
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
        this.formatResponseStatus === "ready"
          ? this.formattedText
          : detail.formattedText,
      updatedAt: "2026-02-14T10:00:01.000Z",
    };
    this.updateDetail(next);
    return jsonResponse({ text: copyDetail(next) }, 202);
  }

  private async draftText(textId: string): Promise<Response> {
    if (this.draftGate) {
      await this.draftGate.promise;
    }
    if (this.draftError) {
      return this.draftError;
    }
    if (this.draftFailOnce) {
      this.draftFailOnce = false;
      throw new TypeError("Failed to fetch");
    }
    const detail = this.details.get(textId);
    const active = this.items.some((item) => item.id === textId);
    if (!detail || !active) {
      return notFound();
    }
    const next: DictationTextDetail = { ...detail, state: "draft" };
    this.updateDetail(next);
    return jsonResponse({ text: copyDetail(next) });
  }

  private draftSaved(detail: DictationTextDetail): Response {
    const next: DictationTextDetail = {
      ...detail,
      state: "draft",
      target: null,
    };
    this.updateDetail(next);
    const response: DictationTextConfirmResponse = {
      kind: "draft_saved",
      textId: detail.id,
      text: copyDetail(next),
      message: DRAFT_SAVED_MESSAGE,
    };
    return jsonResponse(response);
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
    if (this.confirmFailOnce) {
      this.confirmFailOnce = false;
      throw new TypeError("Failed to fetch");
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
    if (explicitChapterId === null && detail.target === null) {
      return this.draftSaved(detail);
    }
    const chapterId = explicitChapterId ?? detail.target?.chapterId ?? null;
    const found = chapterId === null ? null : this.findChapter(chapterId);
    if (!found) {
      if (explicitChapterId !== null) {
        return notFound();
      }
      return this.draftSaved(detail);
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
    if (this.deleteFailOnce) {
      this.deleteFailOnce = false;
      throw new TypeError("Failed to fetch");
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
