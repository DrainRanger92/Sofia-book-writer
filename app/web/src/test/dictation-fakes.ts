/**
 * Фейки экрана «Диктовка» (T-014): фейковый сервер, `MediaRecorder` и
 * `AudioUploader`.
 *
 * Тесты экрана не ходят в сеть: `GET /api/chapters/:id`, `POST .../activate`,
 * `GET|POST /api/dictation/pending*`, `POST /api/dictation/text` и
 * `GET /api/session` отвечает `FakeDictationServer`. Аудио уходит не в XHR, а в
 * `FakeUploader`, поэтому прогресс, успех, ошибка и `abort` управляются тестом.
 * Запись строится на фейковом `MediaRecorder`: проверяются MIME, битрейт, моно
 * и освобождение дорожек без микрофона и разрешений.
 */
import type {
  ChapterTextResponse,
  DictationResponse,
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { ApiError } from "../api/client";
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
  /** Имя бота в `GET /api/session`; `null` — ссылка на бота скрыта. */
  botUsername?: string | null;
  /** Отложенный текст на момент открытия экрана. */
  pending?: PendingDictationState;
  /** Заставить `GET /api/session` упасть: экран скрывает ссылку на бота. */
  sessionFails?: boolean;
}

const NOT_FOUND = (): Response => apiError(404, "not_found", "Не найдено.");

/**
 * Фейковый сервер диктовки: та же семантика, что у HTTP-слоя, без базы.
 * Активация главы меняет `activeChapterId`, успешная текстовая диктовка
 * дописывает текст и пересчитывает объём — как это делает `DictationService`.
 */
export class FakeDictationServer {
  readonly book: TestBook;
  readonly chapters: TestChapter[];
  botUsername: string | null;
  pendingState: PendingDictationState;
  sessionFails: boolean;
  activeChapterId: string | null = null;
  readonly calls: RecordedCall[] = [];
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

  constructor(options: FakeDictationServerOptions) {
    this.book = options.book;
    this.chapters = options.chapters;
    this.botUsername = options.botUsername ?? null;
    this.pendingState = options.pending ?? { kind: "none", expiresAt: null };
    this.sessionFails = options.sessionFails === true;
  }

  /** Запросы к указанному пути: удобно считать вызовы диктовки. */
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
    this.calls.push({ method, url, headers, body });

    if (url === "/api/session" && method === "GET") {
      if (this.sessionFails) {
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse({
        author: { firstName: "Анна", username: "anna" },
        activeBook: null,
        activeChapter: null,
        botUsername: this.botUsername,
        publicUrl: "https://tma.example.test",
        limits: { maxAudioSec: 600, maxAudioBytes: 20 * 1024 * 1024, maxJsonBytes: 65536 },
      });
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
