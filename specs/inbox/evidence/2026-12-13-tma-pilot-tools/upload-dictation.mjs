#!/usr/bin/env node
/**
 * Один живой прогон диктовки через API: (опционально) активирует книгу и главу,
 * отправляет аудиофайл, печатает только статус, длительность, объём и
 * `error.code` — без текста расшифровки и рукописи.
 *
 * На любой не-2xx печатает одну JSON-строку (`stage`, `http`, `error`, `json`)
 * и завершается кодом 1 без необработанного исключения и трассировки: по такому
 * выводу в отчёте цитируется `502 export_failed`/`502 asr_failed`.
 *
 * env:
 *   INIT_DATA        — подписанная строка из `sign-init-data.mjs` (обязательна);
 *   AUDIO            — путь к аудиофайлу (обязателен);
 *   DURATION_SEC     — длительность 1…600 (обязательна);
 *   BASE             — адрес запросов (по умолчанию http://127.0.0.1:3010);
 *   ORIGIN           — Origin, совпадающий с `TMA_PUBLIC_URL`;
 *   MIME             — по умолчанию audio/webm;
 *   BOOK_ID          — если задан, сначала активировать книгу;
 *   CHAPTER_ID       — если задан, затем активировать главу;
 *   IDEMPOTENCY_KEY  — UUID (по умолчанию новый).
 */
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

for (const name of ["INIT_DATA", "AUDIO", "DURATION_SEC"]) {
  if (!process.env[name]) {
    console.error(`${name} не задан`);
    process.exit(1);
  }
}
const durationSec = Number(process.env.DURATION_SEC);
if (!Number.isInteger(durationSec) || durationSec < 1 || durationSec > 600) {
  console.error("DURATION_SEC должен быть целым 1…600");
  process.exit(1);
}

const base = (process.env.BASE ?? "http://127.0.0.1:3010").replace(/\/$/u, "");
const headers = {
  Origin: process.env.ORIGIN ?? base,
  "X-Telegram-Init-Data": process.env.INIT_DATA,
};

/** Один запрос: тело читается как JSON, но HTML-ответ прокси не роняет клиент. */
async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, { ...options, headers: { ...headers, ...options.headers } });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

/** Единый вывод ошибки: код приложения, HTTP-статус и признак не-JSON тела. */
function printFailure(stage, http, payload) {
  console.log(JSON.stringify({
    stage,
    http,
    error: payload?.error?.code ?? null,
    json: payload !== null,
  }));
  process.exitCode = 1;
}

async function main() {
  if (process.env.BOOK_ID) {
    const result = await request(`/api/books/${process.env.BOOK_ID}/activate`, {
      method: "POST",
    });
    if (!result.response.ok) {
      printFailure("activate-book", result.response.status, result.payload);
      return;
    }
  }
  if (process.env.CHAPTER_ID) {
    const result = await request(`/api/chapters/${process.env.CHAPTER_ID}/activate`, {
      method: "POST",
    });
    if (!result.response.ok) {
      printFailure("activate-chapter", result.response.status, result.payload);
      return;
    }
  }

  const audio = await readFile(process.env.AUDIO);
  const startedAt = Date.now();
  const { response, payload } = await request("/api/dictation/audio", {
    method: "POST",
    headers: {
      "Content-Type": process.env.MIME ?? "audio/webm",
      "X-Audio-Duration-Sec": String(durationSec),
      "Idempotency-Key": process.env.IDEMPOTENCY_KEY ?? randomUUID(),
    },
    body: audio,
  });
  const ms = Date.now() - startedAt;
  console.log(JSON.stringify({
    stage: "dictation",
    http: response.status,
    ms,
    outcome: payload?.status ?? null,
    addedWords: payload?.addedWords ?? null,
    wordCount: payload?.chapter?.wordCount ?? null,
    error: payload?.error?.code ?? null,
    json: payload !== null,
  }));
  if (!response.ok) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.log(JSON.stringify({
    stage: "error",
    message: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}
