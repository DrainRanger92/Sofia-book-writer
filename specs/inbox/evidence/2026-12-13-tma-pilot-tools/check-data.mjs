#!/usr/bin/env node
/**
 * Сверка данных пилота через живой API (без прямого SQL): количество книг,
 * глав, объём книги и fingerprint структуры. До и после перезапуска
 * fingerprint должен совпасть.
 *
 * Неожиданное тело ответа (HTML прокси, другая форма JSON) даёт одну строку
 * `{"error": …}` и код 1, а не `TypeError`: по выводу видно, какой запрос и
 * какие ключи пришли, без значений и данных автора.
 *
 * env:
 *   INIT_DATA — подписанная строка из `sign-init-data.mjs` (обязательна);
 *   BASE      — адрес запросов (по умолчанию http://127.0.0.1:3010);
 *   ORIGIN    — Origin, совпадающий с `TMA_PUBLIC_URL` (по умолчанию BASE).
 */
import { createHash } from "node:crypto";

const initData = process.env.INIT_DATA;
if (!initData) {
  console.error("INIT_DATA не задан");
  process.exit(1);
}

const base = (process.env.BASE ?? "http://127.0.0.1:3010").replace(/\/$/u, "");
const origin = process.env.ORIGIN ?? base;
const headers = { Origin: origin, "X-Telegram-Init-Data": initData };

/** Ключи тела — без значений: этого достаточно, чтобы описать неожиданный ответ. */
function describeBody(body) {
  if (body === null) {
    return "null";
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    return Array.isArray(body) ? "array" : typeof body;
  }
  const keys = Object.keys(body);
  return keys.length === 0 ? "объект без ключей" : `ключи: ${keys.join(", ")}`;
}

async function getJson(path) {
  const response = await fetch(`${base}${path}`, { headers });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!response.ok) {
    throw new Error(
      `${path}: HTTP ${response.status} ${body?.error?.code ?? "тело не JSON"}`,
    );
  }
  if (body === null) {
    throw new Error(`${path}: HTTP ${response.status}, тело не JSON`);
  }
  return body;
}

async function main() {
  const books = await getJson("/api/books");
  if (typeof books !== "object" || books === null || !Array.isArray(books.books)) {
    throw new Error(`/api/books: неожиданное тело (${describeBody(books)})`);
  }
  const activeBookId = books.activeBookId ?? books.books[0]?.id ?? null;
  if (activeBookId !== null && typeof activeBookId !== "string") {
    throw new Error(`/api/books: activeBookId не строка (${typeof activeBookId})`);
  }

  let structure = null;
  if (activeBookId !== null) {
    structure = await getJson(`/api/books/${activeBookId}/chapters`);
    if (
      typeof structure !== "object" ||
      structure === null ||
      !Array.isArray(structure.chapters)
    ) {
      throw new Error(
        `/api/books/<book>/chapters: неожиданное тело (${describeBody(structure)})`,
      );
    }
  }

  const snapshot = {
    books: books.books.length,
    activeBook: books.books.find((book) => book.id === activeBookId)?.title ?? null,
    chapters: structure?.chapters.length ?? 0,
    activeChapterId: structure?.activeChapterId ?? null,
    totalWords: structure?.totalWords ?? 0,
  };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({
      books: books.books.map((book) => [book.id, book.title, book.isActive]),
      chapters: structure?.chapters.map((chapter) => [
        chapter.id,
        chapter.title,
        chapter.position,
        chapter.wordCount,
      ]) ?? [],
      totalWords: structure?.totalWords ?? 0,
    }))
    .digest("hex")
    .slice(0, 16);

  console.log(JSON.stringify({ ...snapshot, fingerprint }));
}

try {
  await main();
} catch (error) {
  console.log(JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}
