/**
 * Статика мини-приложения: `TMA_STATIC_DIR` и SPA-fallback
 * (specs/003-tma/plan.md §4.5).
 *
 * Один сервер раздаёт и API, и собранный UI. Хэшированные ассеты кэшируются
 * навсегда (`immutable`), `index.html` — `no-store`, чтобы после обновления
 * клиент получил новую сборку. Неизвестный путь без расширения отдаёт
 * `index.html` (SPA), а если сборки нет — `/` отвечает 503, но `/health` и API
 * продолжают работать.
 *
 * Каталог сборки — граница доверия: путь разрешается `realpath`, поэтому
 * symlink внутри `TMA_STATIC_DIR`, ведущий за его пределы, не отдаётся (404).
 * Лексическая проверка `..` остаётся первой, чтобы не ходить в файловую
 * систему на заведомо чужой путь.
 */
import { createReadStream, type Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { METHOD_NOT_ALLOWED_MESSAGE, NOT_FOUND_MESSAGE } from "./api/errors.js";
import { sendText } from "./respond.js";

export const BUILD_MISSING_MESSAGE = "Сборка мини-приложения не найдена.";

export interface StaticOptions {
  /** Каталог собранного UI (`TMA_STATIC_DIR`, по умолчанию `./web/dist`). */
  rootDir: string;
}

const CACHE_IMMUTABLE = "public, max-age=31536000, immutable";
const CACHE_NO_STORE = "no-store";
const CACHE_REVALIDATE = "no-cache";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

/** Имя файла с хэшем содержимого: `index-abc12345.js`, `app.9f8e7d6c.css`. */
export function isHashedAssetName(name: string): boolean {
  return /[.-][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i.test(name);
}

/** Content-Type по расширению; неизвестное — безопасный `octet-stream`. */
export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Cache-Control: `index.html` не кэшируется, хэшированные ассеты — навсегда. */
export function cacheControlFor(path: string): string {
  if (basename(path).toLowerCase() === "index.html") {
    return CACHE_NO_STORE;
  }
  if (isHashedAssetName(basename(path))) {
    return CACHE_IMMUTABLE;
  }
  return CACHE_REVALIDATE;
}

/**
 * Результат поиска файла. `escaped` — путь существует, но `realpath` вывел его
 * за пределы каталога сборки (symlink): это 404, а не SPA-fallback.
 */
type FileLookup =
  | { kind: "file"; path: string; info: Stats }
  | { kind: "missing" }
  | { kind: "escaped" };

/**
 * Отдаёт статику или SPA-fallback. Возвращает только после записи ответа.
 * Все заголовки безопасности уже выставлены сервером.
 */
export async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: StaticOptions,
): Promise<void> {
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    sendText(response, 405, METHOD_NOT_ALLOWED_MESSAGE, {
      allow: "GET, HEAD",
    });
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendText(response, 400, NOT_FOUND_MESSAGE);
    return;
  }
  if (pathname.includes("\0")) {
    sendText(response, 404, NOT_FOUND_MESSAGE);
    return;
  }

  const root = await realRoot(options.rootDir);
  const candidate = resolve(root, `.${pathname}`);
  // Лексическая проверка ловит `..`-traversal ещё до файловой системы.
  if (!isInside(root, candidate)) {
    sendText(response, 404, NOT_FOUND_MESSAGE);
    return;
  }

  const requested = await findFile(root, candidate);
  if (requested.kind === "escaped") {
    sendText(response, 404, NOT_FOUND_MESSAGE);
    return;
  }
  if (requested.kind === "file") {
    await serveFile(request, response, requested.path, requested.info);
    return;
  }

  // Каталог без index.html и путь без расширения — SPA-маршрут.
  if (extname(pathname) === "" || pathname.endsWith("/")) {
    const index = await findFile(root, resolve(root, "index.html"));
    if (index.kind === "escaped") {
      sendText(response, 404, NOT_FOUND_MESSAGE);
      return;
    }
    if (index.kind === "file") {
      await serveFile(request, response, index.path, index.info);
      return;
    }
    // Сборки нет: страницу отдать нечем, но /health и API работают.
    sendText(response, 503, BUILD_MISSING_MESSAGE);
    return;
  }

  sendText(response, 404, NOT_FOUND_MESSAGE);
}

/**
 * `realpath` каталога сборки: если сам `TMA_STATIC_DIR` — symlink, границей
 * считается его цель. Несуществующий каталог остаётся лексическим путём —
 * тогда любой запрос закончится 404/503, как и раньше.
 */
async function realRoot(dir: string): Promise<string> {
  return (await realpathOrNull(dir)) ?? resolve(dir);
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

/**
 * Ищет файл по уже проверенному пути и разрешает symlink через `realpath`:
 * цель обязана остаться внутри каталога сборки. Каталог отдаёт свой
 * `index.html`, а путь, ведущий наружу, помечается `escaped`.
 */
async function findFile(root: string, path: string): Promise<FileLookup> {
  const resolved = await realpathOrNull(path);
  if (resolved === null) {
    return { kind: "missing" };
  }
  if (!isInside(root, resolved)) {
    return { kind: "escaped" };
  }
  const info = await statOrNull(resolved);
  if (info === null) {
    return { kind: "missing" };
  }
  if (info.isFile()) {
    return { kind: "file", path: resolved, info };
  }
  if (info.isDirectory()) {
    return findFile(root, resolve(resolved, "index.html"));
  }
  return { kind: "missing" };
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

async function serveFile(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  info: Stats,
): Promise<void> {
  const headers = {
    "content-type": contentTypeFor(path),
    "content-length": String(info.size),
    "cache-control": cacheControlFor(path),
    "last-modified": info.mtime.toUTCString(),
  };
  if ((request.method ?? "GET").toUpperCase() === "HEAD") {
    response.writeHead(200, headers);
    response.end();
    return;
  }

  response.writeHead(200, headers);
  try {
    await pipeline(createReadStream(path), response);
  } catch {
    // Клиент оборвал соединение или файл исчез после stat: ответ уже начат,
    // поэтому просто закрываем поток, не превращая это в 500.
    if (!response.destroyed) {
      response.destroy();
    }
  }
}
