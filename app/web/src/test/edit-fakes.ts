/**
 * Фейки экранов правки (T-015): фейковый сервер правок и предпросмотра.
 *
 * Тесты не ходят в сеть: `GET /api/chapters/:id`, активация книги и главы,
 * `POST /api/edits/text`, `GET /api/edits/:editId`, `apply`, `reject` и `undo`
 * отвечает `FakeEditServer`. Голосовая инструкция идёт не в XHR, а в
 * `FakeUploader` (`test/dictation-fakes.ts`), поэтому её путь и `Idempotency-Key`
 * проверяются без сети, а ошибка ASR/LLM подставляется тестом.
 *
 * Сервер повторяет семантику HTTP-слоя T-011/T-012: предпросмотр пересчитывается
 * по сохранённому плану (поэтому перезагрузка `/edits/:editId` его
 * восстанавливает), чужая правка даёт `404`, применение меняет текст главы,
 * отказ — нет, а отмена восстанавливает текст «до».
 */
import type {
  BookResponse,
  ChapterActivatedResponse,
  ChapterTextResponse,
  EditPreviewResponse,
  EditUndoResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import type {
  AudioUploader,
  UploadHandle,
  UploadRequestOptions,
} from "../api/upload";
import { deferred, type Deferred, apiError, jsonResponse } from "./fakes";
import {
  countWords,
  testBook,
  testChapter,
  type RecordedCall,
  type TestBook,
  type TestChapter,
} from "./dictation-fakes";

/** Стабильные id фейкового сервера: глава, книга и правка. */
export const EDIT_CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
export const EDIT_BOOK_ID = "11111111-1111-4111-8111-111111111111";
export const EDIT_ID = "44444444-4444-4444-8444-444444444444";

const NOT_FOUND = (): Response => apiError(404, "not_found", "Не найдено.");

/** Предпросмотр, который фейковый сервер сохранил и отдаёт после перезагрузки. */
interface StoredEdit {
  response: EditPreviewResponse;
  /** Текст главы после применения плана: `apply` переписывает `chapters.text`. */
  afterText: string;
}

export interface FakeEditServerOptions {
  /** Книга в `GET /api/chapters/:id`; по умолчанию активная «Повесть». */
  book?: TestBook;
  /** Глава: её текст — исходный фрагмент и «до» после отмены. */
  chapter?: TestChapter;
  /** Активная глава на момент открытия; `null` — главу надо активировать. */
  activeChapterId?: string | null;
  editId?: string;
  summary?: string;
  /** Текст первого абзаца «до»; по умолчанию — начало текста главы. */
  before?: string;
  /** Текст первого абзаца «после»; по умолчанию — текст с пометкой правки. */
  after?: string;
  /** Итоговый текст главы после `apply`; по умолчанию — `after`. */
  resultText?: string;
}

/**
 * Фейковый сервер правок. Тесты управляют задержками (`textGate`), подменой
 * ответов (`textResponse`, `applyResponse`, `rejectResponse`, `undoResponse`) и
 * проверяют записанные вызовы (`calls`, `callsTo`).
 */
export class FakeEditServer {
  readonly book: TestBook;
  readonly chapters: TestChapter[];
  readonly editId: string;
  readonly summary: string;
  readonly before: string;
  readonly after: string;
  readonly resultText: string;
  readonly calls: RecordedCall[] = [];
  readonly edits = new Map<string, StoredEdit>();

  activeChapterId: string | null;

  /** Пока не разрешён, `POST /api/edits/text` не отвечает: видно обработку. */
  textGate: Deferred<void> | null = null;

  /** Подмена ответа текстовой инструкции: `502`, `409 busy`, сеть и т. п. */
  textResponse: (() => Promise<Response> | Response) | null = null;
  /** Подмена ответа применения: устаревший план, повторное решение. */
  applyResponse: Response | null = null;
  /** Подмена ответа отказа. */
  rejectResponse: Response | null = null;
  /** Подмена ответа отмены: `chapter_changed`, `nothing_to_undo` и т. п. */
  undoResponse: Response | null = null;

  constructor(options: FakeEditServerOptions = {}) {
    this.book = options.book ?? testBook(EDIT_BOOK_ID, "Повесть");
    const chapter = options.chapter ?? testChapter(EDIT_CHAPTER_ID, "Начало", {
      text: "Первый абзац главы.\n\nВторой абзац главы.",
      wordCount: 6,
    });
    this.chapters = [chapter];
    this.editId = options.editId ?? EDIT_ID;
    this.summary = options.summary ?? "Сократить первый абзац главы.";
    this.before = options.before ?? chapter.text;
    this.after = options.after ?? "Первый абзац главы.";
    this.resultText = options.resultText ?? this.after;
    this.activeChapterId =
      options.activeChapterId === undefined ? chapter.id : options.activeChapterId;
  }

  /** Запросы к указанному пути: удобно считать вызовы решения и отмены. */
  callsTo(path: string): RecordedCall[] {
    return this.calls.filter((call) => call.url === path);
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    this.calls.push({
      method,
      url,
      headers,
      body,
      signal: init?.signal ?? null,
    });

    const chapterMatch = /^\/api\/chapters\/([^/]+)$/u.exec(url);
    if (chapterMatch && method === "GET") {
      const chapter = this.findChapter(chapterMatch[1]);
      if (!chapter) {
        return NOT_FOUND();
      }
      const response: ChapterTextResponse = {
        book: { ...this.book },
        chapter: { ...chapter },
        activeChapterId: this.activeChapterId,
      };
      return jsonResponse(response);
    }

    const activateBookMatch = /^\/api\/books\/([^/]+)\/activate$/u.exec(url);
    if (activateBookMatch && method === "POST") {
      if (activateBookMatch[1] !== this.book.id) {
        return NOT_FOUND();
      }
      this.book.isActive = true;
      const response: BookResponse = {
        book: { ...this.book },
        activeBookId: this.book.id,
      };
      return jsonResponse(response);
    }

    const activateChapterMatch = /^\/api\/chapters\/([^/]+)\/activate$/u.exec(url);
    if (activateChapterMatch && method === "POST") {
      const chapter = this.findChapter(activateChapterMatch[1]);
      if (!chapter) {
        return NOT_FOUND();
      }
      this.activeChapterId = chapter.id;
      const response: ChapterActivatedResponse = {
        structure: this.structure(),
        activeChapterId: chapter.id,
      };
      return jsonResponse(response);
    }

    if (url === "/api/edits/text" && method === "POST") {
      return this.proposeText(body);
    }

    if (url === "/api/edits/undo" && method === "POST") {
      return this.undo();
    }

    const applyMatch = /^\/api\/edits\/([^/]+)\/apply$/u.exec(url);
    if (applyMatch && method === "POST") {
      return this.apply(applyMatch[1]);
    }

    const rejectMatch = /^\/api\/edits\/([^/]+)\/reject$/u.exec(url);
    if (rejectMatch && method === "POST") {
      return this.reject(rejectMatch[1]);
    }

    const editMatch = /^\/api\/edits\/([^/]+)$/u.exec(url);
    if (editMatch && method === "GET") {
      return this.previewResponse(editMatch[1]);
    }

    return NOT_FOUND();
  };

  private chapter(): TestChapter {
    const chapter = this.chapters[0];
    if (!chapter) {
      throw new Error("У фейкового сервера правок нет главы.");
    }
    return chapter;
  }

  private findChapter(chapterId: string | undefined): TestChapter | undefined {
    return this.chapters.find((chapter) => chapter.id === chapterId);
  }

  private structure(): ChapterActivatedResponse["structure"] {
    return {
      book: { ...this.book },
      activeChapterId: this.activeChapterId,
      chapters: this.chapters.map((chapter) => ({
        id: chapter.id,
        title: chapter.title,
        position: chapter.position,
        wordCount: chapter.wordCount,
      })),
      totalWords: this.chapters.reduce((total, chapter) => total + chapter.wordCount, 0),
    };
  }

  private async proposeText(body: string | null): Promise<Response> {
    if (this.textGate) {
      await this.textGate.promise;
    }
    if (this.textResponse) {
      return this.textResponse();
    }
    if (this.activeChapterId === null) {
      return apiError(409, "no_active_chapter", "Сначала выберите главу.");
    }
    const chapter = this.findChapter(this.activeChapterId);
    if (!chapter) {
      return NOT_FOUND();
    }
    const parsed = body ? (JSON.parse(body) as { instruction?: string }) : {};
    const instruction =
      typeof parsed.instruction === "string" ? parsed.instruction.trim() : "";
    if (instruction === "") {
      return apiError(400, "validation_error", "Опишите, что изменить в главе.");
    }

    const edit = this.createEdit();
    this.edits.set(edit.response.editId, edit);
    return jsonResponse(edit.response, 201);
  }

  /**
   * Регистрирует предпросмотр, который вернул `POST /api/edits/audio`: голосовая
   * инструкция идёт через `FakeEditUploader`, поэтому сервер узнаёт о правке из
   * этого вызова, а `GET /api/edits/:editId` отдаёт её после перезагрузки.
   */
  registerPreview(response: EditPreviewResponse): Response {
    const edit: StoredEdit = {
      response,
      afterText: this.resultText,
    };
    this.edits.set(edit.response.editId, edit);
    return jsonResponse(edit.response, 201);
  }

  private createEdit(): StoredEdit {
    const response: EditPreviewResponse = {
      editId: this.editId,
      chapterTitle: this.chapter().title,
      summary: this.summary,
      fragment: {
        paragraphIndex: 0,
        before: this.before,
        after: this.after,
      },
    };
    return { response, afterText: this.resultText };
  }

  /** Предпросмотр по сохранённому плану: после перезагрузки ответ тот же. */
  private previewResponse(editId: string | undefined): Response {
    const edit = editId ? this.edits.get(editId) : undefined;
    return edit ? jsonResponse(edit.response) : NOT_FOUND();
  }

  private apply(editId: string | undefined): Response {
    if (this.applyResponse) {
      return this.applyResponse;
    }
    const edit = editId ? this.edits.get(editId) : undefined;
    if (!edit) {
      return NOT_FOUND();
    }
    const chapter = this.chapter();
    chapter.text = edit.afterText;
    chapter.wordCount = countWords(chapter.text);
    return jsonResponse({
      kind: "applied",
      chapter: { ...chapter },
    });
  }

  private reject(editId: string | undefined): Response {
    if (this.rejectResponse) {
      return this.rejectResponse;
    }
    if (!editId || !this.edits.has(editId)) {
      return NOT_FOUND();
    }
    this.edits.delete(editId);
    return jsonResponse({ kind: "rejected" });
  }

  private undo(): Response {
    if (this.undoResponse) {
      return this.undoResponse;
    }
    const chapter = this.chapter();
    chapter.text = this.before;
    chapter.wordCount = countWords(chapter.text);
    const response: EditUndoResponse = {
      kind: "undone",
      chapter: { ...chapter },
      restoredWords: chapter.wordCount,
    };
    return jsonResponse(response);
  }
}

/**
 * Фейковый загрузчик правки: как `FakeUploader`, но отвечает предпросмотром и
 * запоминает путь. Тест проверяет, что аудио уходит на `/api/edits/audio` с
 * `Idempotency-Key`, а не на маршрут диктовки.
 */
export class FakeEditUploader implements AudioUploader {
  readonly calls: Array<{ request: UploadRequestOptions; aborted: boolean }> = [];
  private readonly pending: Array<{
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }> = [];

  upload<T>(request: UploadRequestOptions): UploadHandle<T> {
    const call = { request, aborted: false };
    this.calls.push(call);
    const gate: Deferred<unknown> = deferred<unknown>();
    this.pending.push({
      resolve: (value) => {
        gate.resolve(value);
      },
      reject: (reason) => {
        gate.reject(reason);
      },
    });
    return {
      promise: gate.promise as Promise<T>,
      abort: () => {
        if (call.aborted) {
          return;
        }
        call.aborted = true;
        gate.reject(new ApiError(0, "aborted", "Запрос отменён."));
      },
    };
  }

  last(): { request: UploadRequestOptions; aborted: boolean } {
    const call = this.calls.at(-1);
    if (!call) {
      throw new Error("Загрузчик правки не вызывался.");
    }
    return call;
  }

  progress(percent: number): void {
    this.last().request.onProgress?.({ loaded: percent, total: 100, percent });
  }

  succeed(body: unknown): void {
    this.pending.at(-1)?.resolve(body);
  }

  fail(error: unknown): void {
    this.pending.at(-1)?.reject(error);
  }
}
