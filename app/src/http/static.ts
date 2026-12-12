/**
 * Статика мини-приложения: `TMA_STATIC_DIR` и SPA-fallback
 * (specs/003-tma/plan.md §4.5).
 *
 * Один сервер раздаёт и API, и собранный UI. Хэшированные ассеты кэшируются
 * навсегда (`immutable`), `index.html` — `no-store`, чтобы после обновления
 * клиент получил новую сборку. Неизвестный путь без расширения отдаёт
 * `index.html` (SPA), а если сборки нет — `/` отвечает 503, но `/health` и API
 * продолжают работать.
 */
import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { sendText } from "./respond.js";

export const BUILD_MISSING_MESSAGE = "Сборка мини-приложения не найдена.";
export const STATIC_NOT_FOUND_MESSAGE = "Не найдено.";
export const STATIC_METHOD_NOT_ALLOWED_MESSAGE = "Метод не поддерживается.";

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
    sendText(response, 405, STATIC_METHOD_NOT_ALLOWED_MESSAGE, {
      allow: "GET, HEAD",
    });
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendText(response, 400, STATIC_NOT_FOUND_MESSAGE);
    return;
  }
  if (pathname.includes("\0")) {
    sendText(response, 404, STATIC_NOT_FOUND_MESSAGE);
    return;
  }

  const root = resolve(options.rootDir);
  const candidate = resolve(root, `.${pathname}`);
  if (!isInside(root, candidate)) {
    sendText(response, 404, STATIC_NOT_FOUND_MESSAGE);
    return;
  }

  const requested = await findFile(candidate);
  if (requested !== null) {
    await serveFile(request, response, requested.path, requested.info);
    return;
  }

  // Каталог без index.html и путь без расширения — SPA-маршрут.
  if (extname(pathname) === "" || pathname.endsWith("/")) {
    const index = await findFile(resolve(root, "index.html"));
    if (index !== null) {
      await serveFile(request, response, index.path, index.info);
      return;
    }
    // Сборки нет: страницу отдать нечем, но /health и API работают.
    sendText(response, 503, BUILD_MISSING_MESSAGE);
    return;
  }

  sendText(response, 404, STATIC_NOT_FOUND_MESSAGE);
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

async function findFile(
  path: string,
): Promise<{ path: string; info: Stats } | null> {
  const info = await statOrNull(path);
  if (info === null) {
    return null;
  }
  if (info.isFile()) {
    return { path, info };
  }
  if (info.isDirectory()) {
    const index = resolve(path, "index.html");
    const indexInfo = await statOrNull(index);
    return indexInfo !== null && indexInfo.isFile()
      ? { path: index, info: indexInfo }
      : null;
  }
  return null;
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
