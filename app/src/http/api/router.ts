/**
 * JSON API мини-приложения: таблица `method + путь → обработчик`, проверка
 * Origin и `initData` на каждом запросе (specs/003-tma/plan.md §4).
 *
 * Любой ответ под `/api` — JSON, включая 404 для неизвестного пути: браузер не
 * должен получить HTML-страницу вместо ошибки API. Содержимое `initData` и тела
 * не логируется; HTTP-слой пишет только метод, шаблон пути, статус и время, а
 * для неожиданных сбоев — ещё код, статус и `describeError` без данных запроса.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../../config.js";
import type { Author, AuthorProfile } from "../../domain/types.js";
import { describeError, type Logger } from "../../logging.js";
import type { ApiRequestRepository } from "../../ports/repositories.js";
import type { AuthorService } from "../../services/authors.js";
import type { BookService } from "../../services/books.js";
import type { ChapterService } from "../../services/chapters.js";
import type { DictationService } from "../../services/dictation.js";
import type { DictationTextService } from "../../services/dictation-texts.js";
import type { EditService } from "../../services/edits.js";
import type { ExportService } from "../../services/export.js";
import type { FormattingQueue } from "../../services/formatting-queue.js";
import { createIdempotencyService } from "../../services/idempotency.js";
import type { SessionService } from "../../services/session.js";
import {
  INIT_DATA_HEADER,
  InitDataError,
  initDataFromHeader,
  isOriginAllowed,
  verifyTelegramInitData,
} from "./auth.js";
import {
  AUDIO_BODY_TIMEOUT_MS,
  BodyReadError,
  readAudioBody,
  readJsonBody,
  type AudioBody,
} from "./body.js";
import {
  ApiError,
  FORBIDDEN_ORIGIN_MESSAGE,
  INTERNAL_ERROR_MESSAGE,
  METHOD_NOT_ALLOWED_MESSAGE,
  NOT_FOUND_MESSAGE,
  PAYLOAD_TOO_LARGE_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  VALIDATION_ERROR_MESSAGE,
  describeHttpError,
  errorEnvelope,
  type HttpErrorDescription,
} from "./errors.js";
import { createBookRoutes } from "./handlers/books.js";
import { createChapterRoutes } from "./handlers/chapters.js";
import { createDictationRoutes } from "./handlers/dictation.js";
import { createDictationTextRoutes } from "./handlers/dictation-texts.js";
import { createEditRoutes } from "./handlers/edits.js";
import { createExportRoutes } from "./handlers/export.js";
import { createSessionHandler } from "./handlers/session.js";
import {
  handleIdempotentRequest,
  requireIdempotencyKey,
  requiresIdempotencyKey,
} from "./idempotency.js";
import { sendJson } from "../respond.js";

/** Поля конфига, которые нужны HTTP-слою (секреты не покидают процесс). */
export type ApiConfig = Pick<
  Config,
  | "telegramBotToken"
  | "telegramBotUsername"
  | "tmaPublicUrl"
  | "tmaAuthMaxAgeSec"
  | "tmaJsonMaxBytes"
  | "tmaAudioMaxBytes"
>;

export interface ApiDependencies {
  config: ApiConfig;
  /** Без базы сессии нет: данные TMA недоступны. */
  session: SessionService | undefined;
  /** Автор из `initData` → внутренний `authorId` для ключей идемпотентности. */
  authors?: AuthorService;
  /** Книги автора; без него маршруты книг отвечают 503. */
  books?: BookService;
  /** Главы автора; без него маршруты глав отвечают 503. */
  chapters?: ChapterService;
  /** Диктовка (T-010); без неё маршруты диктовки отвечают 503. */
  dictation?: DictationService;
  /** Не подтверждённые тексты и черновики (T-004 спеки 007). */
  dictationTexts?: DictationTextService;
  /** Фоновая очередь форматирования: будит воркер после постановки задачи. */
  formattingQueue?: FormattingQueue;
  /** Правки (T-011); без сервиса маршруты правок отвечают 503. */
  edits?: EditService;
  /** Экспорт (T-013); без сервиса маршрут экспорта отвечает 503. */
  exporter?: ExportService;
  /** Структурный логгер: причина внутреннего сбоя обработчика, без данных автора. */
  logger: Logger;
  /** Хранилище ключей; без него создающие операции отвечают 503. */
  apiRequests?: ApiRequestRepository;
  /**
   * Каталог временных загрузок аудио: `.part`-файл удаляется до ответа.
   * В приложении — `AUDIO_DIR/incoming`, в тестах — временный каталог.
   */
  uploadTmpDir: string;
  /**
   * Инъекция таймаута загрузки аудио для тестов; по умолчанию
   * `AUDIO_BODY_TIMEOUT_MS` (180 с).
   */
  audioBodyTimeoutMs?: number;
  /**
   * Тестовая замена таблицы маршрутов (полная): проверка механизма роутера и
   * идемпотентности независимо от обработчиков.
   */
  routes?: readonly ApiRoute[];
  /** Инъекция часов для тестов; по умолчанию `Date.now`. */
  now?: () => number;
}

export interface ApiRequestContext {
  request: IncomingMessage;
  url: URL;
  params: Readonly<Record<string, string>>;
  /** Автор из проверенной подписи; единственный источник владельца. */
  identity: AuthorProfile;
  /**
   * Автор в базе, созданный/найденный по `identity`. Один запрос — один
   * `ensureAuthor`: идемпотентная обёртка и обработчик получают того же
   * автора, а `ownerId` нигде не приходит от клиента.
   */
  author(): Promise<Author>;
  /** JSON-тело с лимитом `TMA_JSON_MAX_BYTES`; бросает `BodyReadError`. */
  jsonBody(): Promise<unknown>;
  /**
   * Сырое аудио с лимитом `TMA_AUDIO_MAX_BYTES`. Тело пишется во временный
   * `.part`-файл, который удаляется до возврата результата (и до ответа), а
   * `413`/`408`/обрыв приходят как `BodyReadError` уже после уборки.
   */
  audioBody(): Promise<AudioBody>;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

export type ApiHandler = (context: ApiRequestContext) => Promise<ApiResponse>;

export interface ApiRoute {
  method: string;
  /** Шаблон пути: сегменты `:name` становятся параметрами. */
  pattern: string;
  handler: ApiHandler;
}

type RouteMatch =
  | { kind: "match"; route: ApiRoute; params: Record<string, string> }
  | { kind: "method"; allow: string[] }
  | { kind: "none" };

/**
 * Роуты API: сессия (T-001), книги (T-003), главы (T-004, текст главы — T-005),
 * диктовка (T-010), не подтверждённые тексты и черновики (007/T-004),
 * предпросмотр правки (T-011) и экспорт (T-013).
 * Тесты подменяют таблицу целиком через `deps.routes`, чтобы проверить механизм
 * идемпотентности независимо от обработчиков.
 */
function createRoutes(deps: ApiDependencies): ApiRoute[] {
  if (deps.routes !== undefined) {
    return [...deps.routes];
  }
  return [
    {
      method: "GET",
      pattern: "/api/session",
      handler: createSessionHandler({ session: deps.session, config: deps.config }),
    },
    ...createBookRoutes({ books: deps.books }),
    ...createChapterRoutes({ chapters: deps.chapters, books: deps.books }),
    ...createDictationRoutes({ dictation: deps.dictation }),
    ...createDictationTextRoutes({
      dictationTexts: deps.dictationTexts,
      ...(deps.chapters === undefined ? {} : { chapters: deps.chapters }),
      ...(deps.formattingQueue === undefined
        ? {}
        : { formattingQueue: deps.formattingQueue }),
    }),
    ...createEditRoutes({ edits: deps.edits }),
    ...createExportRoutes({ exporter: deps.exporter, logger: deps.logger }),
  ];
}

/**
 * Обрабатывает запрос под `/api` и сам пишет JSON-ответ. `onRoute` получает
 * шаблон пути до записи ответа, чтобы access-лог не зависел от гонки с
 * событием `finish`: в лог попадают только метод, шаблон, статус и время.
 */
export async function handleApiRequest(
  deps: ApiDependencies,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  onRoute?: (template: string) => void,
): Promise<void> {
  const method = (request.method ?? "GET").toUpperCase();
  const routes = createRoutes(deps);
  const routeTemplate = templateForPath(routes, url.pathname);
  onRoute?.(routeTemplate);
  const match = matchRoute(routes, method, url.pathname);

  try {
    // TMA без публичного URL и токена бота не может проверить ни Origin, ни
    // подпись: это не 401, а недоступность канала.
    const publicUrl = deps.config.tmaPublicUrl;
    const botToken = deps.config.telegramBotToken;
    if (publicUrl === undefined || botToken === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }

    if (!isOriginAllowed(method, request.headers.origin, publicUrl)) {
      throw new ApiError(403, "forbidden_origin", FORBIDDEN_ORIGIN_MESSAGE);
    }

    if (match.kind === "none") {
      throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
    }
    if (match.kind === "method") {
      sendError(response, 405, "method_not_allowed", METHOD_NOT_ALLOWED_MESSAGE, {
        allow: match.allow.join(", "),
      });
      return;
    }

    const now = deps.now?.();
    const identity = verifyIdentity(request, {
      botToken,
      maxAgeSec: deps.config.tmaAuthMaxAgeSec,
      ...(now === undefined ? {} : { now }),
    });

    const result = await dispatchRoute(deps, match.route, match.params, request, url, identity, now);
    if (result.status === 204) {
      // `204` отдаётся без тела и без `content-type`: JSON-конверт не нужен.
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return;
    }
    sendJson(response, result.status, result.body);
    return;
  } catch (error) {
    if (error instanceof InitDataError) {
      sendError(response, 401, "unauthorized", UNAUTHORIZED_MESSAGE);
      return;
    }
    if (error instanceof BodyReadError) {
      const mapped = mapBodyError(error);
      logUnexpectedError(deps, error, mapped);
      // Недочитанное тело закрываем: клиент не должен ждать ответа на нём.
      sendError(response, mapped.status, mapped.code, mapped.message, {
        ...(mapped.closeConnection ? { closeConnection: true } : {}),
      });
      return;
    }
    const mapped = describeHttpError(error);
    logUnexpectedError(deps, error, mapped);
    sendError(response, mapped.status, mapped.code, mapped.message);
    return;
  }
}

/**
 * Причина неожиданного сбоя — в лог, а не в ответ. Пишутся только `code`,
 * `status` и безопасное описание ошибки; `initData`, тело запроса, имя автора и
 * текст рукописи сюда не попадают. Токен бота передаётся `describeError` как
 * секрет: если он вдруг оказался в сообщении, в лог уйдёт `[redacted]`.
 */
function logUnexpectedError(
  deps: ApiDependencies,
  error: unknown,
  mapped: HttpErrorDescription,
): void {
  if (mapped.unexpected !== true) {
    return;
  }
  const token = deps.config.telegramBotToken;
  deps.logger.error("необработанная ошибка API", {
    code: mapped.code,
    status: mapped.status,
    error: describeError(error, token === undefined ? [] : [token]),
  });
}

/**
 * Вызывает обработчик, при необходимости оборачивая его идемпотентностью.
 * Ключ проверяется до резервирования и до `ensureAuthor`: невалидный запрос не
 * создаёт ни автора, ни строки в `api_requests`.
 */
async function dispatchRoute(
  deps: ApiDependencies,
  route: ApiRoute,
  params: Readonly<Record<string, string>>,
  request: IncomingMessage,
  url: URL,
  identity: AuthorProfile,
  now: number | undefined,
): Promise<ApiResponse> {
  const context = createContext(deps, request, url, params, identity);

  if (!requiresIdempotencyKey(route.method, route.pattern)) {
    return route.handler(context);
  }

  const key = requireIdempotencyKey(request);
  // Автор нужен ключу идемпотентности: `api_requests` привязан к `author_id`.
  // Обработчик получит того же автора из замыкания `context.author()`.
  const author = await context.author();
  const service =
    deps.apiRequests === undefined
      ? undefined
      : createIdempotencyService({
          repository: deps.apiRequests,
          ...(now === undefined ? {} : { now: () => new Date(now) }),
        });

  return handleIdempotentRequest({
    context,
    route: route.pattern,
    authorId: author.id,
    key,
    service,
    handler: route.handler,
  });
}

/**
 * Контекст запроса. Автор разрешается лениво и ровно один раз: обработчику и
 * идемпотентной обёртке нужен один и тот же `authorId`, а запрос без базы
 * получает `503 tma_unavailable`, а не падение.
 */
function createContext(
  deps: ApiDependencies,
  request: IncomingMessage,
  url: URL,
  params: Readonly<Record<string, string>>,
  identity: AuthorProfile,
): ApiRequestContext {
  let authorPromise: Promise<Author> | undefined;
  return {
    request,
    url,
    params,
    identity,
    author() {
      const authors = deps.authors;
      if (authors === undefined) {
        return Promise.reject(
          new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE),
        );
      }
      authorPromise ??= authors.ensureAuthor(identity);
      return authorPromise;
    },
    jsonBody: () => readJsonBody(request, { maxBytes: deps.config.tmaJsonMaxBytes }),
    audioBody: () =>
      readAudioBody(request, {
        maxBytes: deps.config.tmaAudioMaxBytes,
        tempDir: deps.uploadTmpDir,
        timeoutMs: deps.audioBodyTimeoutMs ?? AUDIO_BODY_TIMEOUT_MS,
      }),
  };
}

function verifyIdentity(
  request: IncomingMessage,
  options: { botToken: string; maxAgeSec: number; now?: number },
): AuthorProfile {
  const header = request.headers[INIT_DATA_HEADER];
  const initData = initDataFromHeader(
    typeof header === "string" || Array.isArray(header) ? header : undefined,
  );
  return verifyTelegramInitData(initData, options);
}

function mapBodyError(
  error: BodyReadError,
): HttpErrorDescription & { closeConnection: boolean } {
  switch (error.reason) {
    case "too_large":
      return {
        status: 413,
        code: "payload_too_large",
        message: PAYLOAD_TOO_LARGE_MESSAGE,
        closeConnection: true,
      };
    case "timeout":
      return {
        status: 408,
        code: "request_timeout",
        message: REQUEST_TIMEOUT_MESSAGE,
        closeConnection: true,
      };
    case "invalid_json":
    case "aborted":
      return {
        status: 400,
        code: "validation_error",
        message: VALIDATION_ERROR_MESSAGE,
        closeConnection: false,
      };
    case "storage_failed":
      // Сбой файловой системы при приёме аудио: детали в ответ не идут, но
      // причина — неожиданная и пишется в лог через `unexpected`.
      return {
        status: 500,
        code: "internal_error",
        message: INTERNAL_ERROR_MESSAGE,
        closeConnection: true,
        unexpected: true,
      };
  }
}

/**
 * Сопоставляет путь с шаблоном. Для лога возвращается шаблон роута, а не
 * запрошенный путь: неизвестные пути не создают уникальных строк в логах.
 */
function templateForPath(routes: readonly ApiRoute[], pathname: string): string {
  for (const route of routes) {
    if (matchPattern(route.pattern, pathname) !== null) {
      return route.pattern;
    }
  }
  return "/api/*";
}

function matchRoute(
  routes: readonly ApiRoute[],
  method: string,
  pathname: string,
): RouteMatch {
  const allowed = new Set<string>();
  for (const route of routes) {
    const params = matchPattern(route.pattern, pathname);
    if (params === null) {
      continue;
    }
    allowed.add(route.method);
    if (route.method === method) {
      return { kind: "match", route, params };
    }
  }
  return allowed.size > 0
    ? { kind: "method", allow: [...allowed] }
    : { kind: "none" };
}

function matchPattern(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const patternParts = pattern.split("/").filter((part) => part !== "");
  const pathParts = pathname.split("/").filter((part) => part !== "");
  if (patternParts.length !== pathParts.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const patternPart = patternParts[index];
    const pathPart = pathParts[index];
    if (patternPart === undefined || pathPart === undefined) {
      return null;
    }
    if (patternPart.startsWith(":")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        return null;
      }
      if (decoded === "") {
        return null;
      }
      params[patternPart.slice(1)] = decoded;
      continue;
    }
    if (patternPart !== pathPart) {
      return null;
    }
  }
  return params;
}

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  options: { allow?: string; closeConnection?: boolean } = {},
): void {
  const headers: Record<string, string> = {};
  if (options.allow !== undefined) {
    headers["allow"] = options.allow;
  }
  if (options.closeConnection === true) {
    headers["connection"] = "close";
  }
  sendJson(response, status, errorEnvelope(code, message), headers);
}
