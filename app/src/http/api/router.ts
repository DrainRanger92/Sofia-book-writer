/**
 * JSON API мини-приложения: таблица `method + путь → обработчик`, проверка
 * Origin и `initData` на каждом запросе (specs/003-tma/plan.md §4).
 *
 * Любой ответ под `/api` — JSON, включая 404 для неизвестного пути: браузер не
 * должен получить HTML-страницу вместо ошибки API. Содержимое `initData` и тела
 * не логируется; HTTP-слой пишет только метод, шаблон пути, статус и время.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../../config.js";
import type { AuthorProfile } from "../../domain/types.js";
import type { SessionService } from "../../services/session.js";
import {
  INIT_DATA_HEADER,
  InitDataError,
  initDataFromHeader,
  isOriginAllowed,
  verifyTelegramInitData,
} from "./auth.js";
import { BodyReadError, readJsonBody, readRawBody } from "./body.js";
import {
  ApiError,
  FORBIDDEN_ORIGIN_MESSAGE,
  METHOD_NOT_ALLOWED_MESSAGE,
  NOT_FOUND_MESSAGE,
  PAYLOAD_TOO_LARGE_MESSAGE,
  REQUEST_TIMEOUT_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
  UNAUTHORIZED_MESSAGE,
  VALIDATION_ERROR_MESSAGE,
  describeHttpError,
  errorEnvelope,
} from "./errors.js";
import { createSessionHandler } from "./handlers/session.js";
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
  /** Инъекция часов для тестов; по умолчанию `Date.now`. */
  now?: () => number;
}

export interface ApiRequestContext {
  request: IncomingMessage;
  url: URL;
  params: Readonly<Record<string, string>>;
  /** Автор из проверенной подписи; единственный источник владельца. */
  identity: AuthorProfile;
  /** JSON-тело с лимитом `TMA_JSON_MAX_BYTES`; бросает `BodyReadError`. */
  jsonBody(): Promise<unknown>;
  /** Сырое аудио с лимитом `TMA_AUDIO_MAX_BYTES`; бросает `BodyReadError`. */
  rawBody(): Promise<Buffer>;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

export type ApiHandler = (context: ApiRequestContext) => Promise<ApiResponse>;

interface ApiRoute {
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
 * Роуты API. Пока реализован только `/api/session` (T-001); книги, главы,
 * диктовка, правки и экспорт добавляются следующими задачами.
 */
function createRoutes(deps: ApiDependencies): ApiRoute[] {
  return [
    {
      method: "GET",
      pattern: "/api/session",
      handler: createSessionHandler({ session: deps.session, config: deps.config }),
    },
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

    const result = await match.route.handler({
      request,
      url,
      params: match.params,
      identity,
      jsonBody: () => readJsonBody(request, { maxBytes: deps.config.tmaJsonMaxBytes }),
      rawBody: () => readRawBody(request, { maxBytes: deps.config.tmaAudioMaxBytes }),
    });
    sendJson(response, result.status, result.body);
    return;
  } catch (error) {
    if (error instanceof InitDataError) {
      sendError(response, 401, "unauthorized", UNAUTHORIZED_MESSAGE);
      return;
    }
    if (error instanceof BodyReadError) {
      const mapped = mapBodyError(error);
      // Недочитанное тело закрываем: клиент не должен ждать ответа на нём.
      sendError(response, mapped.status, mapped.code, mapped.message, {
        ...(mapped.closeConnection ? { closeConnection: true } : {}),
      });
      return;
    }
    const mapped = describeHttpError(error);
    sendError(response, mapped.status, mapped.code, mapped.message);
    return;
  }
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
): { status: number; code: string; message: string; closeConnection: boolean } {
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
