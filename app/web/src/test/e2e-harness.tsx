/**
 * In-process e2e TMA (T-020): реальный HTTP-сервер на `pg-mem`, фейковые
 * ASR/LLM/Telegram и настоящие React-экраны.
 *
 * Что здесь настоящего:
 * - HTTP-слой целиком (`startAppServer`): `initData`, Origin, идемпотентность,
 *   JSON-контракты, лимиты и все обработчики `/api`;
 * - сервисы и репозитории приложения поверх `pg-mem` с боевыми миграциями;
 * - React-экраны и маршруты `web/src/routes.tsx` (через `MemoryRouter`).
 *
 * Что заменено:
 * - `fetch` для API — адаптер на `node:http` по loopback (как браузер ставит
 *   `Origin`); внешней сети, токенов и `.env` нет;
 * - ASR/LLM — фейковые порты, `MessagingPort` — фейковый Telegram, аудио и
 *   экспорт — файловые адаптеры во временных каталогах;
 * - `MediaRecorder` — фейковый порт записи, `AudioUploader` — фейковый
 *   транспортный слой, который отправляет запись в тот же реальный HTTP API
 *   (заголовки, `Idempotency-Key`, прогресс, `abort`), но без XHR.
 *
 * Два маршрута (диктовка и шторка правки) получают элементы с инъекцией портов:
 * `routes.tsx` создаёт `<DictationScreen />`/`<ChapterScreen />` без пропсов, а
 * e2e нужен фейковый микрофон и загрузчик. Для этих двух маршрутов не
 * дублируется guard UUID: сценарии используют реальные UUID, а невалидный id
 * всё равно даёт «Не найдено.» от сервера. Остальные маршруты, guard'ы и
 * экраны — те же объекты, что в приложении.
 */
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, type RouteObject } from "react-router-dom";
import { request as httpRequest } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EditPlan,
  IncomingEvent,
} from "../../../src/domain/types.js";
import { PlanningError } from "../../../src/domain/errors.js";
import type { PlanEditInput } from "../../../src/ports/llm.js";
import { createFileAudioStorage } from "../../../src/adapters/audio/store.js";
import { createFileExportStorage } from "../../../src/adapters/export/store.js";
import { createExportService } from "../../../src/services/export.js";
import {
  createFormattingQueue,
  type FormattingQueue,
} from "../../../src/services/formatting-queue.js";
import { createRouter, type Router } from "../../../src/services/router.js";
import { createTestApp, type TestApp } from "../../../test/helpers/services.js";
import { startTestServer, testConfig, type TestServer } from "../../../test/helpers/http.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type CapturingLogger,
  type FakeMessagingPort,
} from "../../../test/helpers/messaging.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
  type FakeAsr,
  type FakeLlm,
  type TestDictation,
} from "../../../test/helpers/dictation.js";
import { createTestEditService, type TestEdits } from "../../../test/helpers/edits.js";
import {
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "../../../test/helpers/init-data.js";
import {
  ApiClient,
  ApiError,
  ABORTED_ERROR_MESSAGE,
  NETWORK_ERROR_MESSAGE,
  UNKNOWN_ERROR_MESSAGE,
  notifyUnauthorized,
  onUnauthorized,
} from "../api/client";
import { ApiClientProvider } from "../api/context";
import { createAppQueryClient } from "../api/query";
import {
  DEFAULT_AUDIO_PATH,
  type AudioUploader,
  type UploadHandle,
  type UploadRequestOptions,
} from "../api/upload";
import { PATHS } from "../paths";
import { routes } from "../routes";
import { OpenFromBotScreen } from "../screens/OpenFromBotScreen";
import { DictationScreen } from "../screens/DictationScreen";
import { ChapterScreen } from "../screens/ChapterScreen";
import { TelegramProvider } from "../telegram/context";
import type { TelegramContext } from "../telegram/adapter";
import { LampProvider } from "../theme/context";
import { createRecorderHarness, type RecorderHarness } from "./dictation-fakes";
import { fakeTelegram } from "./fakes";

/** Каталог боевых миграций: в jsdom у `import.meta.url` нет схемы `file:`. */
const MIGRATIONS_DIR = join(process.cwd(), "src", "db", "migrations");

/** Фиксированная дата имени файла экспорта: `…-2026-02-14.md`. */
const EXPORTED_AT = new Date("2026-02-14T23:30:00.000Z");

export const ALICE_TELEGRAM_ID = 910_001;
export const BOB_TELEGRAM_ID = 910_002;
export const ALICE_FIRST_NAME = "Анна";
export const ALICE_USERNAME = "anna_e2e";
export const BOB_FIRST_NAME = "Борис";
export const BOB_USERNAME = "boris_e2e";

/** Сценарий фейковых ASR/LLM: тест задаёт расшифровки, тексты и план правки. */
export interface E2EScript {
  /** Очередь расшифровок ASR: диктовка TMA и голосовая правка. */
  transcripts: string[];
  /** Форматирование расшифровки/текста: `сырой текст → текст в главе`. */
  formats: Map<string, string>;
  /** План правки по инструкции; по умолчанию LLM «не умеет» строить план. */
  plan(input: PlanEditInput): Promise<EditPlan>;
}

export interface TmaE2EFixture {
  app: TestApp;
  server: TestServer;
  messaging: FakeMessagingPort;
  logs: CapturingLogger;
  bot: Router;
  script: E2EScript;
  asr: FakeAsr;
  llm: FakeLlm;
  dictation: TestDictation;
  /** Фоновая очередь форматирования: запущена на время теста. */
  formattingQueue: FormattingQueue;
  edits: TestEdits;
  audioDir: string;
  exportDir: string;
  recorder: RecorderHarness;
  uploader: HttpAudioUploader;
  /** Загрузчик для другого автора: свой `initData`, как у `ApiClient`. */
  createUploader(initData: string): HttpAudioUploader;
  aliceClient: ApiClient;
  aliceInitData: string;
  close(): Promise<void>;
}

/** Ошибка отмены для адаптера `fetch`: так её видит `ApiClient`. */
class LoopbackAbortError extends Error {
  override readonly name = "AbortError";
}

function headerRecord(init: RequestInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (init.headers === undefined) {
    return headers;
  }
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });
  return headers;
}

function bodyBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === null || body === undefined) {
    return undefined;
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(body));
  }
  throw new Error("e2e: неподдерживаемое тело запроса");
}

/**
 * `fetch` поверх `node:http` с заголовком `Origin`, который в браузере ставит
 * сам WebView (сервер требует его для `POST`/`PATCH`/`DELETE`). Соединение
 * закрывается после ответа (`agent: false`, `Connection: close`), поэтому
 * после теста не остаётся keep-alive сокетов и таймеров. Внешней сети нет:
 * адрес — loopback-сервер этого же процесса.
 */
export function createLoopbackFetch(origin: string): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new Error("e2e: ожидается строковый URL запроса");
    }
    const url = new URL(String(input));
    const headers = headerRecord(init);
    headers["origin"] = origin;
    headers["connection"] = "close";
    const body = bodyBuffer(init.body);
    if (body !== undefined) {
      headers["content-length"] = String(body.byteLength);
    }

    return await new Promise<Response>((resolve, reject) => {
      const signal = init.signal ?? undefined;
      if (signal?.aborted === true) {
        reject(new LoopbackAbortError("aborted"));
        return;
      }
      const request = httpRequest(
        url,
        {
          method: init.method ?? "GET",
          headers,
          agent: false,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
          });
          response.on("error", (error) => {
            reject(error);
          });
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const responseHeaders: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers)) {
              if (typeof value === "string") {
                responseHeaders[name.toLowerCase()] = value;
              }
            }
            const status = response.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: {
                get: (name: string) => responseHeaders[name.toLowerCase()] ?? null,
              } as Headers,
              text: async () => text,
              json: async () => JSON.parse(text) as unknown,
            } as Response);
          });
        },
      );

      signal?.addEventListener(
        "abort",
        () => {
          request.destroy(new LoopbackAbortError("aborted"));
        },
        { once: true },
      );
      request.on("error", (error) => {
        reject(error);
      });
      request.end(body);
    });
  }) as typeof fetch;
}

/**
 * Фейковый загрузчик аудио: тот же порт, что у XHR (`progress`, `abort`,
 * заголовки), но запрос уходит в настоящий HTTP API этого процесса. Так e2e
 * проверяет приём аудио сервером, не подменяя обработчик.
 */
export class HttpAudioUploader implements AudioUploader {
  readonly requests: UploadRequestOptions[] = [];

  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch,
    private readonly getInitData: () => string,
  ) {}

  upload<T>(request: UploadRequestOptions): UploadHandle<T> {
    this.requests.push(request);
    const controller = new AbortController();
    const path = request.path ?? DEFAULT_AUDIO_PATH;
    const size = request.audio.size;

    const promise = (async (): Promise<T> => {
      request.onProgress?.({ loaded: 0, total: size, percent: 0 });
      const audio = await readBlob(request.audio);
      const headers: Record<string, string> = {
        "x-telegram-init-data": this.getInitData(),
        "content-type": request.contentType,
        "x-audio-duration-sec": String(Math.max(0, Math.round(request.durationSec))),
      };
      if (request.idempotencyKey !== undefined) {
        headers["idempotency-key"] = request.idempotencyKey;
      }

      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: "POST",
          headers,
          body: audio as unknown as BodyInit,
          signal: controller.signal,
        });
      } catch (error) {
        if ((error as { name?: string }).name === "AbortError") {
          throw new ApiError(0, "aborted", ABORTED_ERROR_MESSAGE);
        }
        throw new ApiError(0, "network_error", NETWORK_ERROR_MESSAGE);
      }

      request.onProgress?.({ loaded: size, total: size, percent: 100 });
      const text = await response.text();
      if (!response.ok) {
        const failure = describeHttpFailure(response.status, text);
        if (failure.status === 401) {
          // Как настоящий XHR-загрузчик: 401 снимает экраны TMA.
          notifyUnauthorized(failure);
        }
        throw failure;
      }
      return (text === "" ? undefined : JSON.parse(text)) as T;
    })();

    return {
      promise,
      abort: () => {
        controller.abort();
      },
    };
  }
}

/**
 * Байты `Blob` без `Blob.arrayBuffer`: jsdom (в отличие от браузера и Node)
 * этого метода не реализует, поэтому запасной путь — `FileReader`.
 */
function readBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("e2e: не удалось прочитать запись"));
    };
    reader.readAsArrayBuffer(blob);
  });
}

function describeHttpFailure(status: number, text: string): ApiError {
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown };
    };
    const code = parsed.error?.code;
    const message = parsed.error?.message;
    if (typeof code === "string" && typeof message === "string") {
      return new ApiError(status, code, message);
    }
  } catch {
    // Неразбираемое тело: обычный текст статуса.
  }
  return new ApiError(
    status,
    `http_${status}`,
    status === 409 ? "Запрос уже выполняется. Попробуйте ещё раз." : UNKNOWN_ERROR_MESSAGE,
  );
}

/** `initData` для автора e2e: подпись тестовым токеном, свежая `auth_date`. */
export function initDataFor(
  telegramId: number,
  firstName: string,
  username: string,
): string {
  return buildSignedInitData({
    authDate: Math.floor(Date.now() / 1000),
    userId: telegramId,
    firstName,
    username,
  });
}

/** Клиент TMA конкретного автора: настоящий HTTP-сервер этого процесса. */
export function createAuthorClient(
  fixture: Pick<TmaE2EFixture, "server">,
  initData: string,
): ApiClient {
  return new ApiClient({
    baseUrl: fixture.server.baseUrl,
    getInitData: () => initData,
    fetchImpl: createLoopbackFetch(TEST_PUBLIC_URL),
  });
}

/**
 * Общий жизненный цикл e2e-файла: свежая фикстура на тест и закрытие всего,
 * что может держать таймеры или дескрипторы (React-дерево, HTTP-сервер, пул,
 * временные каталоги). Возвращает геттер фикстуры для тела теста.
 */
export function useTmaFixture(): () => TmaE2EFixture {
  let current: TmaE2EFixture | undefined;
  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    current = await createTmaE2EFixture();
  });
  afterEach(async () => {
    // Снимаем React-дерево до закрытия сервера: запросы экранов не должны
    // остаться в полёте, когда пул и сервер закрываются.
    cleanup();
    const finished = current;
    current = undefined;
    if (finished === undefined) {
      return;
    }
    await finished.close();
    // Закрытие — часть контракта e2e, а не пожелание: `close()` останавливает
    // сервер (и закрывает пул через `app.close()`), удаляет оба каталога.
    expect(finished.server.handle.server.listening).toBe(false);
    await expect(readdir(finished.audioDir)).rejects.toThrow();
    await expect(readdir(finished.exportDir)).rejects.toThrow();
  });
  return () => {
    if (current === undefined) {
      throw new Error("фикстура e2e не создана");
    }
    return current;
  };
}

/** Собирает приложение, сервер, фейковые порты и автора для одного теста. */
export async function createTmaE2EFixture(): Promise<TmaE2EFixture> {
  const audioDir = await mkdtemp(join(tmpdir(), "sofia-e2e-audio-"));
  const exportDir = await mkdtemp(join(tmpdir(), "sofia-e2e-export-"));
  const app = await createTestApp({ migrationsDir: MIGRATIONS_DIR });
  const logs = createCapturingLogger();
  const messaging = createFakeMessagingPort();

  const script: E2EScript = {
    transcripts: [],
    formats: new Map(),
    plan: async () => {
      throw new PlanningError("invalid-schema");
    },
  };
  const asr = createFakeAsr(async () => {
    const text = script.transcripts.shift();
    if (text === undefined) {
      throw new Error("e2e: не задана расшифровка ASR для голосового шага");
    }
    return { text, model: "fake-asr" };
  });
  const llm = createFakeLlm(
    async (rawText) => script.formats.get(rawText) ?? rawText.trim(),
    (input) => script.plan(input),
  );

  const storage = createFileAudioStorage(audioDir);
  const formattingQueue = createFormattingQueue({
    texts: app.repositories.dictationTexts,
    queue: app.repositories.dictationTextQueue,
    llm,
    logger: logs,
  });
  const dictation = createTestDictation({
    app,
    logger: logs,
    storage,
    asr,
    llm,
    pendingTtlMinutes: 60,
    onFormatRequested: () => formattingQueue.wake(),
  });
  const edits = createTestEditService({
    app,
    logger: logs,
    storage,
    asr,
    llm,
  });
  const exporter = createExportService({
    books: app.repositories.books,
    chapters: app.repositories.chapters,
    storage: createFileExportStorage(exportDir),
    messaging,
    logger: logs,
    now: () => EXPORTED_AT,
  });

  const server = await startTestServer({
    app,
    dictation: dictation.service,
    dictationTexts: dictation.dictationTexts,
    formattingQueue,
    edits: edits.service,
    exporter,
    config: testConfig({ AUDIO_DIR: audioDir, EXPORT_DIR: exportDir }),
  });
  const bot = createRouter({
    authors: app.authors,
    messaging,
    logger: logs,
    tmaPublicUrl: TEST_PUBLIC_URL,
  });

  const aliceInitData = initDataFor(
    ALICE_TELEGRAM_ID,
    ALICE_FIRST_NAME,
    ALICE_USERNAME,
  );
  const recorder = createRecorderHarness();
  // Загрузчик конкретного автора: у второго автора свой экземпляр с его
  // `initData`, как и у `ApiClient`.
  const uploaderFor = (initData: string): HttpAudioUploader =>
    new HttpAudioUploader(
      server.baseUrl,
      createLoopbackFetch(TEST_PUBLIC_URL),
      () => initData,
    );
  const uploader = uploaderFor(aliceInitData);
  await formattingQueue.start();

  return {
    app,
    server,
    messaging,
    logs,
    bot,
    script,
    asr,
    llm,
    dictation,
    formattingQueue,
    edits,
    audioDir,
    exportDir,
    recorder,
    uploader,
    createUploader: uploaderFor,
    aliceInitData,
    aliceClient: createAuthorClient({ server }, aliceInitData),
    close: async () => {
      await formattingQueue.stop();
      await server.close();
      await app.close();
      await rm(audioDir, { recursive: true, force: true });
      await rm(exportDir, { recursive: true, force: true });
    },
  };
}

/** Маршруты приложения с инъекцией портов записи и загрузки для e2e. */
function e2eRoutes(
  fixture: TmaE2EFixture,
  uploader: AudioUploader,
): RouteObject[] {
  const mapRoute = (route: RouteObject): RouteObject => {
    let next: RouteObject = route;
    if (route.path === "/chapters/:chapterId/dictate") {
      next = {
        ...route,
        element: (
          <DictationScreen
            recorder={fixture.recorder.recorder}
            uploader={uploader}
          />
        ),
      };
    } else if (route.path === "/chapters/:chapterId/edit") {
      next = {
        ...route,
        element: (
          <ChapterScreen
            editRecorder={fixture.recorder.recorder}
            editUploader={uploader}
          />
        ),
      };
    }
    if (next.children) {
      next = { ...next, children: next.children.map(mapRoute) };
    }
    return next;
  };
  return routes.map(mapRoute);
}

/** Основной контент экрана без глобальной шапки TMA: для точных текстовых проверок. */
export function screenMain(): ReturnType<typeof within> {
  return within(screen.getByRole("main"));
}

export interface TmaView {
  router: ReturnType<typeof createMemoryRouter>;
  telegram: TelegramContext;
  /** Кэш TanStack Query: проверки обновления главы и структуры из ответа. */
  queryClient: ReturnType<typeof createAppQueryClient>;
  unmount(): void;
}

interface AuthorizedRootProps {
  client: ApiClient;
  telegram: TelegramContext;
  queryClient: ReturnType<typeof createAppQueryClient>;
  router: ReturnType<typeof createMemoryRouter>;
}

/**
 * Корень e2e: те же провайдеры, что у `App` (Telegram → API → Query → Router),
 * и тот же переход на «Откройте из бота» по `401`.
 */
function AuthorizedRoot({
  client,
  telegram,
  queryClient,
  router,
}: AuthorizedRootProps): ReactNode {
  const [unauthorized, setUnauthorized] = useState(
    () => telegram.initData.trim() === "",
  );
  useEffect(() => onUnauthorized(() => setUnauthorized(true)), []);
  return (
    <LampProvider>
      <TelegramProvider context={telegram}>
        <ApiClientProvider client={client}>
          <QueryClientProvider client={queryClient}>
            {unauthorized ? <OpenFromBotScreen /> : <RouterProvider router={router} />}
          </QueryClientProvider>
        </ApiClientProvider>
      </TelegramProvider>
    </LampProvider>
  );
}

/**
 * Открывает TMA автора в MemoryRouter, как это делает WebView Telegram.
 * Router возвращается наружу: части сценариев нужен прямой переход
 * (например, повторно открыть `/edits/:id` или `/export`).
 */
export function openTma(options: {
  fixture: TmaE2EFixture;
  client?: ApiClient;
  telegram?: TelegramContext;
  /** Загрузчик автора: по умолчанию первого (Alice). */
  uploader?: AudioUploader;
  initialEntries?: string[];
}): TmaView {
  const client = options.client ?? options.fixture.aliceClient;
  const telegram =
    options.telegram ?? fakeTelegram(options.fixture.aliceInitData);
  const initialEntries = options.initialEntries ?? [PATHS.books];
  const queryClient = createAppQueryClient();
  const router = createMemoryRouter(
    e2eRoutes(options.fixture, options.uploader ?? options.fixture.uploader),
    { initialEntries },
  );
  const view = render(
    <AuthorizedRoot
      client={client}
      telegram={telegram}
      queryClient={queryClient}
      router={router}
    />,
  );
  return { router, telegram, queryClient, unmount: view.unmount };
}

/** Профиль автора для события бота (`IncomingEvent.author`). */
export function authorProfile(
  telegramId: number,
  firstName: string,
  username: string,
): { telegramId: number; firstName: string; username: string } {
  return { telegramId, firstName, username };
}

export function textEvent(
  author: ReturnType<typeof authorProfile>,
  chatId: number,
  text: string,
): IncomingEvent {
  return { author, chatId, text, voice: null, callback: null };
}

export function voiceEvent(
  author: ReturnType<typeof authorProfile>,
  chatId: number,
  durationSec: number,
  fileId: string,
): IncomingEvent {
  return {
    author,
    chatId,
    text: null,
    voice: {
      fileId,
      durationSec,
      mimeType: "audio/ogg",
      fileSizeBytes: 1024,
    },
    callback: null,
  };
}

export function callbackEvent(
  author: ReturnType<typeof authorProfile>,
  chatId: number,
  data: string,
  id: string,
): IncomingEvent {
  return {
    author,
    chatId,
    text: null,
    voice: null,
    callback: { id, data, messageId: 42 },
  };
}

/** Текст последнего ответа бота: по нему проверяется сценарий. */
export function lastBotText(messaging: FakeMessagingPort): string {
  return messaging.lastMessage()?.text ?? "";
}
