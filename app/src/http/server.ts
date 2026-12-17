/**
 * Общий HTTP-сервер приложения (specs/003-tma/plan.md §4.5):
 * `/health`, `/ready`, JSON API под `/api` и статика TMA в одном процессе.
 *
 * Access-лог пишет только метод, шаблон пути, статус и время. `initData`, тело,
 * текст рукописи, ключи и строки подключения в лог не попадают.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { ReadinessProbe } from "../db/readiness.js";
import type { Logger } from "../logging.js";
import type { ApiRequestRepository } from "../ports/repositories.js";
import type { AuthorService } from "../services/authors.js";
import type { BookService } from "../services/books.js";
import type { ChapterService } from "../services/chapters.js";
import type { DictationService } from "../services/dictation.js";
import type { DictationTextService } from "../services/dictation-texts.js";
import type { EditService } from "../services/edits.js";
import type { ExportService } from "../services/export.js";
import type { FormattingQueue } from "../services/formatting-queue.js";
import type { SessionService } from "../services/session.js";
import {
  METHOD_NOT_ALLOWED_MESSAGE,
  errorEnvelope,
} from "./api/errors.js";
import { handleApiRequest, type ApiConfig, type ApiRoute } from "./api/router.js";
import { healthPayload } from "./health.js";
import { sendJson, sendText } from "./respond.js";
import { setSecurityHeaders } from "./security.js";
import { serveStatic } from "./static.js";

export interface AppServerDependencies {
  config: Config;
  /** Готовность пула и миграций для `/ready`. */
  readiness: ReadinessProbe;
  /** Без базы данных API сессии недоступен. */
  session: SessionService | undefined;
  /** Автор из `initData` → внутренний `authorId` для идемпотентных операций. */
  authors?: AuthorService;
  /** Книги автора для `/api/books`; те же, что у бота. */
  books?: BookService;
  /** Главы автора для `/api/books/:bookId/chapters` и `/api/chapters/*`. */
  chapters?: ChapterService;
  /** Диктовка для `/api/dictation/*` (T-010). */
  dictation?: DictationService;
  /** Не подтверждённые тексты и черновики для `/api/dictation/texts*` (007/T-004). */
  dictationTexts?: DictationTextService;
  /** Фоновая очередь форматирования: HTTP будит воркер после постановки. */
  formattingQueue?: FormattingQueue;
  /** Предпросмотр правки для `/api/edits/*` (T-011). */
  edits?: EditService;
  /** Экспорт для `POST /api/export`: файл уходит в чат автора (T-013). */
  exporter?: ExportService;
  /** Хранилище ключей идемпотентности; без базы отсутствует. */
  apiRequests?: ApiRequestRepository;
  /**
   * Каталог временных загрузок аудио. По умолчанию `AUDIO_DIR/incoming`:
   * `.part`-файл удаляется до ответа, поэтому каталог остаётся пустым.
   */
  uploadTmpDir?: string;
  /** Инъекция таймаута загрузки аудио для тестов; по умолчанию 180 с. */
  audioBodyTimeoutMs?: number;
  /** Подмена таблицы маршрутов для тестов (правки/экспорт — T-011, T-013). */
  routes?: readonly ApiRoute[];
  logger: Logger;
  /** Инъекция часов для тестов. */
  now?: () => number;
}

export interface AppServerHandle {
  server: Server;
  port: number;
  url: string;
}

interface RequestLog {
  /** Шаблон пути, а не запрошенный URL: в логах нет данных запроса. */
  route: string;
}

export function createAppServer(
  deps: AppServerDependencies,
  startedAt = Date.now(),
): Server {
  return createServer((request, response) => {
    setSecurityHeaders(response);

    const started = process.hrtime.bigint();
    const method = (request.method ?? "GET").toUpperCase();
    const log: RequestLog = { route: "unknown" };
    response.once("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      deps.logger.info("http-запрос", {
        method,
        route: log.route,
        status: response.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
      });
    });

    void dispatch(deps, request, response, startedAt, log).catch(() => {
      // Непредвиденный сбой вне API: тело ошибки без деталей и секретов.
      if (!response.headersSent) {
        sendText(response, 500, "Внутренняя ошибка сервиса.");
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });
}

async function dispatch(
  deps: AppServerDependencies,
  request: IncomingMessage,
  response: ServerResponse,
  startedAt: number,
  log: RequestLog,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(request.url ?? "/", "http://localhost");
  } catch {
    log.route = "invalid-url";
    sendJson(response, 400, errorEnvelope("validation_error", "Некорректный запрос."));
    return;
  }

  const method = (request.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (pathname === "/health") {
    log.route = "/health";
    if (method !== "GET") {
      sendMethodNotAllowed(response, "GET");
      return;
    }
    sendJson(response, 200, healthPayload(deps.config, startedAt));
    return;
  }

  if (pathname === "/ready") {
    log.route = "/ready";
    if (method !== "GET") {
      sendMethodNotAllowed(response, "GET");
      return;
    }
    let readiness: Awaited<ReturnType<ReadinessProbe["check"]>>;
    try {
      readiness = await deps.readiness.check();
    } catch {
      // Сбой проверки — это неготовность, а не 500: оркестратор увидит 503 и
      // повторит проверку, не раскрывая причину.
      readiness = { ready: false, db: "unavailable", migrations: "unknown" };
    }
    sendJson(response, readiness.ready ? 200 : 503, {
      status: readiness.ready ? "ready" : "not_ready",
      db: readiness.db,
      migrations: readiness.migrations,
    });
    return;
  }

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    await handleApiRequest(
      toApiDependencies(deps),
      request,
      response,
      url,
      (template) => {
        log.route = template;
      },
    );
    return;
  }

  log.route = "static";
  await serveStatic(request, response, url, { rootDir: deps.config.tmaStaticDir });
}

function toApiDependencies(deps: AppServerDependencies): {
  config: ApiConfig;
  session: SessionService | undefined;
  authors?: AuthorService;
  books?: BookService;
  chapters?: ChapterService;
  dictation?: DictationService;
  dictationTexts?: DictationTextService;
  formattingQueue?: FormattingQueue;
  edits?: EditService;
  exporter?: ExportService;
  apiRequests?: ApiRequestRepository;
  logger: Logger;
  uploadTmpDir: string;
  audioBodyTimeoutMs?: number;
  routes?: readonly ApiRoute[];
  now?: () => number;
} {
  const config: ApiConfig = {
    telegramBotToken: deps.config.telegramBotToken,
    telegramBotUsername: deps.config.telegramBotUsername,
    tmaPublicUrl: deps.config.tmaPublicUrl,
    tmaAuthMaxAgeSec: deps.config.tmaAuthMaxAgeSec,
    tmaJsonMaxBytes: deps.config.tmaJsonMaxBytes,
    tmaAudioMaxBytes: deps.config.tmaAudioMaxBytes,
  };
  return {
    config,
    session: deps.session,
    logger: deps.logger,
    ...(deps.authors === undefined ? {} : { authors: deps.authors }),
    ...(deps.books === undefined ? {} : { books: deps.books }),
    ...(deps.chapters === undefined ? {} : { chapters: deps.chapters }),
    ...(deps.dictation === undefined ? {} : { dictation: deps.dictation }),
    ...(deps.dictationTexts === undefined
      ? {}
      : { dictationTexts: deps.dictationTexts }),
    ...(deps.formattingQueue === undefined
      ? {}
      : { formattingQueue: deps.formattingQueue }),
    ...(deps.edits === undefined ? {} : { edits: deps.edits }),
    ...(deps.exporter === undefined ? {} : { exporter: deps.exporter }),
    ...(deps.apiRequests === undefined ? {} : { apiRequests: deps.apiRequests }),
    uploadTmpDir: deps.uploadTmpDir ?? join(deps.config.audioDir, "incoming"),
    ...(deps.audioBodyTimeoutMs === undefined
      ? {}
      : { audioBodyTimeoutMs: deps.audioBodyTimeoutMs }),
    ...(deps.routes === undefined ? {} : { routes: deps.routes }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
}

function sendMethodNotAllowed(response: ServerResponse, allow: string): void {
  sendJson(
    response,
    405,
    errorEnvelope("method_not_allowed", METHOD_NOT_ALLOWED_MESSAGE),
    { allow },
  );
}

/**
 * Поднимает сервер на `HOST`/`APP_PORT` (`PORT`, затем 3000). В тестах порт 0
 * выбирает свободный порт, а хост — loopback.
 */
export async function startAppServer(
  deps: AppServerDependencies,
  options: { host?: string; port?: number; startedAt?: number } = {},
): Promise<AppServerHandle> {
  const server = createAppServer(deps, options.startedAt ?? Date.now());
  const host = options.host ?? deps.config.host;
  const port = options.port ?? deps.config.port;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("HTTP-сервер не получил TCP-адрес");
  }
  const actualPort = (address as AddressInfo).port;
  return { server, port: actualPort, url: `http://${host}:${actualPort}` };
}

/** Закрывает сервер, не дожидаясь keep-alive соединений. */
export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeIdleConnections();
  });
}
