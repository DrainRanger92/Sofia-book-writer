/**
 * Фейки экрана «Диктовка» (T-014, 007/T-005): фейковый сервер, `MediaRecorder`
 * и `AudioUploader`.
 *
 * Тесты экрана не ходят в сеть: `GET /api/session`, `GET /api/chapters/:id`,
 * `GET /api/books/:id/chapters`, `GET|POST /api/dictation/pending*`,
 * `POST /api/dictation/text` и маршруты не подтверждённых текстов
 * (`GET /api/dictation/texts/:id`, `POST .../format|draft|confirm`,
 * `DELETE .../:id`) отвечает `FakeDictationServer`; `GET /api/session` отдаёт
 * активную книгу/главу из состояния сервера. Аудио уходит не в XHR, а в
 * `FakeUploader`, поэтому прогресс, успех, ошибка и `abort` управляются тестом.
 * Запись строится на фейковом `MediaRecorder`: проверяются MIME, битрейт, моно
 * и освобождение дорожек без микрофона и разрешений.
 */
import type {
  ChapterTextResponse,
  DictationAudioResponse,
  DictationResponse,
  DictationTextConfirmResponse,
  DictationTextDetail,
  DictationTextDetailResponse,
  DictationTextDraftResponse,
  DictationTextFormatResponse,
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { ApiError } from "../api/client";
import type { SessionInfo } from "../api/session";
import type {
  AudioUploader,
  UploadHandle,
  UploadRequestOptions,
} from "../api/upload";
import {
  createVoiceRecorder,
  type MediaRecorderConstructorLike,
  type MediaRecorderEventLike,
  type MediaRecorderLike,
  type MediaStreamLike,
  type VoiceRecorder,
} from "../media/recorder";
import { deferred, jsonResponse, apiError, type Deferred } from "./fakes";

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
  text: string;
  wordCount: number;
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/u).length;
}

export function testBook(id: string, title: string): TestBook {
  return { id, title, isActive: true, createdAt: "2026-02-14T10:00:00.000Z" };
}

export function testChapter(
  id: string,
  title: string,
  overrides: Partial<TestChapter> = {},
): TestChapter {
  return {
    id,
    title,
    position: 0,
    text: "",
    wordCount: 0,
    ...overrides,
  };
}

/** Идентификатор распознанного текста в фейковом сервере. */
export const RECOGNIZED_TEXT_ID = "55555555-5555-4555-8555-555555555555";

/**
 * Детали не подтверждённого текста для ответа голоса и новых маршрутов:
 * значения по умолчанию соответствуют только что распознанному ASR-тексту.
 */
export function recognizedTextDetail(
  overrides: Partial<DictationTextDetail> = {},
): DictationTextDetail {
  return {
    id: RECOGNIZED_TEXT_ID,
    title: null,
    state: "unconfirmed",
    formatStatus: "idle",
    rawText: "сырая расшифровка",
    formattedText: null,
    target: {
      bookId: "11111111-1111-4111-8111-111111111111",
      bookTitle: "Повесть",
      chapterId: "22222222-2222-4222-8222-222222222222",
      chapterTitle: "Начало",
    },
    createdAt: "2026-02-14T10:00:00.000Z",
    updatedAt: "2026-02-14T10:00:00.000Z",
    ...overrides,
  };
}

/** Ответ `POST /api/dictation/audio`: только распознанный ASR-текст. */
export function recognizedAudioResponse(
  text: DictationTextDetail,
): DictationAudioResponse {
  return { status: "recognized", text };
}

/** Продолжение статуса фонового форматирования при опросе `GET` деталей. */
export type FakeFormatOutcome = "queued" | "running" | "ready" | "failed";

/** Один запрос фейкового сервера: метод, путь, заголовки и тело. */
export interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
  /** Сигнал отмены запроса: тест проверяет, что уход с экрана его оборвал. */
  signal?: AbortSignal | null;
}

export interface FakeDictationServerOptions {
  book: TestBook;
  chapters: TestChapter[];
  /** Активная глава книги для `GET /api/session` и текстовой диктовки. */
  activeChapterId?: string | null;
  /** Отложенный текст на момент открытия экрана. */
  pending?: PendingDictationState;
}

const NOT_FOUND = (): Response => apiError(404, "not_found", "Не найдено.");

/**
 * Фейковый сервер диктовки: та же семантика, что у HTTP-слоя, без базы.
 * Активация главы меняет `activeChapterId`, успешная текстовая диктовка
 * дописывает текст и пересчитывает объём. Голос TMA отвечает только ASR-текстом,
 * а новые маршруты меняют состояние записи `dictation_texts`; в главу текст
 * попадает только по подтверждению (`confirm`).
 */
export class FakeDictationServer {
  readonly book: TestBook;
  readonly chapters: TestChapter[];
  pendingState: PendingDictationState;
  activeChapterId: string | null;
  readonly calls: RecordedCall[] = [];
  /** Подмена ответа `GET /api/session`: ошибка загрузки или 404. */
  sessionResponse: Response | null = null;
  /** Пока не разрешён, `GET /api/session` не отвечает (состояние загрузки). */
  sessionGate: Deferred<void> | null = null;
  /** Переопределение полей сессии поверх книги/глав фейкового сервера. */
  sessionOverride: Partial<SessionInfo> | null = null;
  /** Пока не разрешён, `POST .../draft` не отвечает. */
  draftGate: Deferred<void> | null = null;
  /** Пока не разрешён, `POST .../format` не отвечает. */
  formatGate: Deferred<void> | null = null;
  /** Подмена ответа текстовой диктовки: `502`, `409 busy`, сеть и т. п. */
  textResponse: Response | null = null;
  /** Симуляция исчерпанной квоты LLM: текст сохраняется с `formatted: false`. */
  unformatted = false;
  /** Пока не разрешён, текстовая диктовка не отвечает: видно состояние ожидания. */
  textGate: Deferred<void> | null = null;
  /** Подмена ответа `pending/apply`; иначе — `applied` для активной главы. */
  pendingApplyResponse: PendingApplyResponse | null = null;
  /** Ответ-ошибка `pending/apply`: например, `409 no_active_chapter`. */
  pendingApplyError: Response | null = null;
  /** Активные записи `dictation_texts` по id: детали, формат, черновик, удаление. */
  readonly texts = new Map<string, DictationTextDetail>();
  /** Удалённые записи (tombstone): повторное удаление тоже `204`. */
  readonly deletedTextIds = new Set<string>();
  /** Каким статусом ответит ближайший опрос деталей после постановки формата. */
  formatOutcome: FakeFormatOutcome = "queued";
  /** Текст, который вернёт `ready` при форматировании. */
  formattedText = "Отформатированный текст.";
  /** Подмена ответа `POST .../format|draft|confirm`: `409`, `404` и т. п. */
  formatError: Response | null = null;
  draftError: Response | null = null;
  confirmError: Response | null = null;
  deleteError: Response | null = null;

  constructor(options: FakeDictationServerOptions) {
    this.book = options.book;
    this.chapters = options.chapters;
    this.pendingState = options.pending ?? { kind: "none", expiresAt: null };
    this.activeChapterId =
      options.activeChapterId === undefined
        ? (options.chapters[0]?.id ?? null)
        : options.activeChapterId;
  }

  /** Запросы к указанному пути: удобно считать вызовы диктовки. */
  callsTo(path: string): RecordedCall[] {
    return this.calls.filter((call) => call.url === path);
  }

  /** Сохраняет распознанный текст в фейковом хранилище для действий экрана. */
  storeText(text: DictationTextDetail): void {
    this.texts.set(text.id, text);
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    this.calls.push({ method, url, headers, body, signal: init?.signal ?? null });

    if (url === "/api/session" && method === "GET") {
      return this.sessionInfo();
    }

    if (url === "/api/dictation/pending" && method === "GET") {
      return jsonResponse(this.pendingState);
    }

    if (url === "/api/dictation/pending/apply" && method === "POST") {
      return this.applyPending(body);
    }

    if (url === "/api/dictation/text" && method === "POST") {
      return this.dictationText(body);
    }

    const textActionMatch =
      /^\/api\/dictation\/texts\/([^/]+)\/(format|draft|confirm)$/u.exec(url);
    if (textActionMatch && method === "POST") {
      const textId = textActionMatch[1] ?? "";
      const action = textActionMatch[2];
      if (action === "format") {
        return this.formatText(textId);
      }
      if (action === "draft") {
        return this.draftText(textId);
      }
      return this.confirmText(textId, body);
    }

    const textMatch = /^\/api\/dictation\/texts\/([^/]+)$/u.exec(url);
    if (textMatch) {
      const textId = textMatch[1] ?? "";
      if (method === "GET") {
        return this.getText(textId);
      }
      if (method === "DELETE") {
        return this.deleteText(textId);
      }
    }

    const structureMatch = /^\/api\/books\/([^/]+)\/chapters$/u.exec(url);
    if (structureMatch && method === "GET") {
      if (structureMatch[1] !== this.book.id) {
        return NOT_FOUND();
      }
      return jsonResponse(this.structure());
    }

    const activateBookMatch = /^\/api\/books\/([^/]+)\/activate$/u.exec(url);
    if (activateBookMatch && method === "POST") {
      if (activateBookMatch[1] !== this.book.id) {
        return NOT_FOUND();
      }
      this.book.isActive = true;
      return jsonResponse({
        book: { ...this.book },
        activeBookId: this.book.id,
      });
    }

    const activateMatch = /^\/api\/chapters\/([^/]+)\/activate$/u.exec(url);
    if (activateMatch && method === "POST") {
      const chapter = this.findChapter(activateMatch[1]);
      if (!chapter) {
        return NOT_FOUND();
      }
      this.activeChapterId = chapter.id;
      return jsonResponse({
        structure: this.structure(),
        activeChapterId: chapter.id,
      });
    }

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

    return NOT_FOUND();
  };

  private findChapter(chapterId: string | undefined): TestChapter | undefined {
    return this.chapters.find((chapter) => chapter.id === chapterId);
  }

  /** `GET /api/session`: активная книга и глава, как их отдаёт сервер. */
  private async sessionInfo(): Promise<Response> {
    if (this.sessionGate) {
      await this.sessionGate.promise;
    }
    if (this.sessionResponse) {
      return this.sessionResponse;
    }
    const active =
      this.activeChapterId === null
        ? undefined
        : this.findChapter(this.activeChapterId);
    const base: SessionInfo = {
      activeBook: { id: this.book.id, title: this.book.title },
      activeChapter: active
        ? { id: active.id, title: active.title, position: active.position }
        : null,
      botUsername: "sofia_test_bot",
    };
    return jsonResponse({ ...base, ...(this.sessionOverride ?? {}) });
  }

  /** `GET /api/dictation/texts/:textId`: детали и переход формата при опросе. */
  private getText(textId: string): Response {
    const text = this.texts.get(textId);
    if (!text) {
      return NOT_FOUND();
    }
    if (
      text.formatStatus === "queued" ||
      text.formatStatus === "running"
    ) {
      if (this.formatOutcome === "running") {
        text.formatStatus = "running";
      } else if (this.formatOutcome === "ready") {
        text.formatStatus = "ready";
        text.formattedText = this.formattedText;
      } else if (this.formatOutcome === "failed") {
        text.formatStatus = "failed";
        text.formattedText = null;
      }
    }
    const response: DictationTextDetailResponse = { text: { ...text } };
    return jsonResponse(response);
  }

  private async formatText(textId: string): Promise<Response> {
    if (this.formatGate) {
      await this.formatGate.promise;
    }
    if (this.formatError) {
      return this.formatError;
    }
    const text = this.texts.get(textId);
    if (!text) {
      return NOT_FOUND();
    }
    text.formatStatus = "queued";
    text.updatedAt = "2026-02-14T10:00:01.000Z";
    const response: DictationTextFormatResponse = { text: { ...text } };
    return jsonResponse(response);
  }

  private async draftText(textId: string): Promise<Response> {
    if (this.draftGate) {
      await this.draftGate.promise;
    }
    if (this.draftError) {
      return this.draftError;
    }
    const text = this.texts.get(textId);
    if (!text) {
      return NOT_FOUND();
    }
    text.state = "draft";
    const response: DictationTextDraftResponse = { text: { ...text } };
    return jsonResponse(response);
  }

  private deleteText(textId: string): Response {
    if (this.deleteError) {
      return this.deleteError;
    }
    if (this.deletedTextIds.has(textId)) {
      return new Response(null, { status: 204 });
    }
    const text = this.texts.get(textId);
    if (!text) {
      return NOT_FOUND();
    }
    this.texts.delete(textId);
    this.deletedTextIds.add(textId);
    return new Response(null, { status: 204 });
  }

  private confirmText(textId: string, body: string | null): Response {
    if (this.confirmError) {
      return this.confirmError;
    }
    const text = this.texts.get(textId);
    if (!text) {
      return NOT_FOUND();
    }
    const parsed = body
      ? (JSON.parse(body) as { variant?: string; chapterId?: string })
      : {};
    const variant = parsed.variant === "formatted" ? "formatted" : "raw";
    if (
      variant === "formatted" &&
      (text.formatStatus !== "ready" ||
        text.formattedText === null ||
        text.formattedText.trim() === "")
    ) {
      return apiError(
        409,
        "format_not_ready",
        "Отформатированный текст ещё не готов.",
      );
    }
    const explicitChapterId =
      typeof parsed.chapterId === "string" ? parsed.chapterId : null;
    const chapterId = explicitChapterId ?? text.target?.chapterId ?? null;
    if (chapterId === null) {
      text.state = "draft";
      const response: DictationTextConfirmResponse = {
        kind: "draft_saved",
        textId: text.id,
        text: { ...text },
        message:
          "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      };
      return jsonResponse(response);
    }
    const chapter = this.findChapter(chapterId);
    if (!chapter) {
      if (explicitChapterId !== null) {
        return NOT_FOUND();
      }
      text.state = "draft";
      const response: DictationTextConfirmResponse = {
        kind: "draft_saved",
        textId: text.id,
        text: { ...text },
        message:
          "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      };
      return jsonResponse(response);
    }
    const addition =
      variant === "formatted"
        ? (text.formattedText ?? "").trim()
        : text.rawText.trim();
    chapter.text = chapter.text === "" ? addition : `${chapter.text}\n\n${addition}`;
    chapter.wordCount = countWords(chapter.text);
    this.texts.delete(textId);
    const addedWords = countWords(addition);
    const response: DictationTextConfirmResponse = {
      kind: "appended",
      textId,
      chapter: { ...chapter },
      addedWords,
    };
    return jsonResponse(response);
  }

  private structure(): unknown {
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

  private async dictationText(body: string | null): Promise<Response> {
    if (this.textGate) {
      await this.textGate.promise;
    }
    if (this.textResponse) {
      return this.textResponse;
    }
    const parsed = body ? (JSON.parse(body) as { text?: string }) : {};
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    const chapter =
      this.activeChapterId === null
        ? undefined
        : this.findChapter(this.activeChapterId);
    if (!chapter) {
      return jsonResponse({
        status: "pending",
        addedWords: countWords(text),
        chapter: null,
        pending: {
          expiresAt: "2026-02-15T10:00:00.000Z",
          words: countWords(text),
        },
        formatted: !this.unformatted,
        notice: this.unformatted ? DICTATION_QUOTA_NOTICE : null,
      } satisfies DictationResponse);
    }

    const addedWords = countWords(text);
    chapter.text = chapter.text === "" ? text : `${chapter.text}\n\n${text}`;
    chapter.wordCount += addedWords;
    const response: DictationResponse = {
      status: "ok",
      addedWords,
      chapter: { ...chapter },
      pending: null,
      formatted: !this.unformatted,
      notice: this.unformatted ? DICTATION_QUOTA_NOTICE : null,
    };
    return jsonResponse(response);
  }

  private applyPending(body: string | null): Response {
    if (this.pendingApplyError) {
      return this.pendingApplyError;
    }
    if (this.pendingApplyResponse) {
      return jsonResponse(this.pendingApplyResponse);
    }
    const parsed = body ? (JSON.parse(body) as { chapterId?: string }) : {};
    const chapter =
      typeof parsed.chapterId === "string"
        ? this.findChapter(parsed.chapterId)
        : undefined;
    if (!chapter) {
      return NOT_FOUND();
    }
    this.pendingState = { kind: "none", expiresAt: null };
    return jsonResponse({
      kind: "applied",
      chapter: { ...chapter },
      addedWords: 0,
      expiresAt: null,
    } satisfies PendingApplyResponse);
  }
}

export interface UploaderCall {
  request: UploadRequestOptions;
  aborted: boolean;
}

/**
 * Фейковый загрузчик аудио: запрос не уходит в XHR, а ждёт команды теста.
 * Прогресс, успех, ошибка и `abort` управляются методами класса. Ответ
 * произвольный: диктовка отдаёт `DictationResponse`, правка — предпросмотр.
 */
export class FakeUploader implements AudioUploader {
  readonly calls: UploaderCall[] = [];
  private readonly pending: Array<{
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }> = [];

  upload<T>(request: UploadRequestOptions): UploadHandle<T> {
    const call: UploaderCall = { request, aborted: false };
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

  /** Последний запрос: тест двигает прогресс и завершает его. */
  last(): UploaderCall {
    const call = this.calls.at(-1);
    if (!call) {
      throw new Error("Загрузчик не вызывался.");
    }
    return call;
  }

  progress(percent: number): void {
    this.last().request.onProgress?.({
      loaded: percent,
      total: 100,
      percent,
    });
  }

  succeed(body: unknown): void {
    this.pending.at(-1)?.resolve(body);
  }

  fail(error: unknown): void {
    this.pending.at(-1)?.reject(error);
  }
}

/** Фейковая дорожка потока: `stop()` считается тестом. */
export class FakeTrack {
  stopped = false;

  stop(): void {
    this.stopped = true;
  }
}

export class FakeStream implements MediaStreamLike {
  constructor(readonly tracks: FakeTrack[]) {}

  getTracks(): FakeTrack[] {
    return this.tracks;
  }
}

/** Фейковый `MediaRecorder`: MIME, битрейт, старт/стоп и события. */
export class FakeMediaRecorder implements MediaRecorderLike {
  static supported = new Set<string>([
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
  ]);

  static instances: FakeMediaRecorder[] = [];

  static isTypeSupported = (mimeType: string): boolean =>
    FakeMediaRecorder.supported.has(mimeType);

  static reset(): void {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.supported = new Set([
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
    ]);
  }

  readonly mimeType: string;
  readonly options: { mimeType: string; audioBitsPerSecond: number };
  state = "inactive";
  ondataavailable: ((event: MediaRecorderEventLike) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** Данные, которые придут в `dataavailable` при остановке. */
  payload: Blob | null = new Blob(["voice"], { type: "audio/webm" });

  constructor(
    readonly stream: MediaStreamLike,
    options: { mimeType: string; audioBitsPerSecond: number },
  ) {
    this.options = options;
    this.mimeType = options.mimeType;
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    if (this.payload && this.payload.size > 0) {
      this.ondataavailable?.({ data: this.payload });
    }
    this.state = "inactive";
    this.onstop?.();
  }
}

export interface RecorderHarness {
  recorder: VoiceRecorder;
  /** Запросы `getUserMedia`: проверяются моно и число вызовов. */
  constraints: Array<{ audio: { channelCount: number } }>;
  streams: FakeStream[];
  /** Сколько раз конструктор `MediaRecorder` получил поток. */
  instances(): FakeMediaRecorder[];
}

export interface RecorderHarnessOptions {
  /** Поддерживаемые MIME; `[]` — запись недоступна. */
  supportedMimes?: string[];
  /** `getUserMedia` отклоняется: микрофон запрещён. */
  denyMicrophone?: boolean;
  /** Нет конструктора `MediaRecorder`: среда без записи. */
  withoutRecorder?: boolean;
}

/** Собирает порт записи поверх фейкового `MediaRecorder` без микрофона. */
export function createRecorderHarness(
  options: RecorderHarnessOptions = {},
): RecorderHarness {
  FakeMediaRecorder.reset();
  if (options.supportedMimes) {
    FakeMediaRecorder.supported = new Set(options.supportedMimes);
  }
  const constraints: Array<{ audio: { channelCount: number } }> = [];
  const streams: FakeStream[] = [];

  const mediaDevices = {
    getUserMedia: async (request: {
      audio: { channelCount: number };
    }): Promise<FakeStream> => {
      constraints.push(request);
      if (options.denyMicrophone === true) {
        throw new Error("NotAllowedError");
      }
      const stream = new FakeStream([new FakeTrack()]);
      streams.push(stream);
      return stream;
    },
  };

  const recorderCtor = options.withoutRecorder === true ? undefined : FakeMediaRecorder;

  return {
    recorder: createVoiceRecorder({
      mediaDevices,
      recorderCtor: recorderCtor as MediaRecorderConstructorLike | undefined,
      isTypeSupported: FakeMediaRecorder.isTypeSupported,
    }),
    constraints,
    streams,
    instances: () => FakeMediaRecorder.instances,
  };
}
