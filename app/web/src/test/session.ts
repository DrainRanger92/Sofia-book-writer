/**
 * Общий тестовый ответ `GET /api/session` (T-009).
 *
 * Экранные тесты подменяют сеть фейковым `fetchImpl`, но оболочка `AppLayout`
 * запрашивает сессию на каждом экране. Чтобы фикстуры не дублировали ответ и
 * не зависели от порядка запросов, общий ответ живёт здесь, а `withTestSession`
 * подставляет его только для `GET /api/session`, пропуская остальные запросы в
 * фейковый сервер без изменений. Значения — публичные поля без `ownerId` и
 * `initData`; id совпадают с общими id экранных фикстур.
 */
import type { SessionInfo } from "../api/session";
import { jsonResponse } from "./fakes";

export const TEST_SESSION_BOOK_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_SESSION_CHAPTER_ID = "22222222-2222-4222-8222-222222222222";

/** Поля сессии в форме клиента (`SessionInfo`). */
export const TEST_SESSION_INFO: SessionInfo = {
  activeBook: { id: TEST_SESSION_BOOK_ID, title: "Тихая книга" },
  activeChapter: {
    id: TEST_SESSION_CHAPTER_ID,
    title: "Первая глава",
    position: 0,
  },
  botUsername: "sofia_test_bot",
};

/** Полный ответ сервера `GET /api/session` для фикстур. */
export const TEST_SESSION_RESPONSE = {
  author: { firstName: "Анна", username: "anna_test" },
  ...TEST_SESSION_INFO,
  publicUrl: "https://example.test",
  limits: {
    maxAudioSec: 600,
    maxAudioBytes: 20 * 1024 * 1024,
    maxJsonBytes: 1024 * 1024,
  },
} as const;

export function testSessionResponse(
  overrides: Partial<SessionInfo> = {},
): Response {
  return jsonResponse({ ...TEST_SESSION_RESPONSE, ...overrides });
}

export function sessionInfoBody(
  overrides: Partial<SessionInfo> = {},
): string {
  return JSON.stringify({ ...TEST_SESSION_RESPONSE, ...overrides });
}

function isSessionRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = raw.split("?")[0] ?? raw;
  const method = (init?.method ?? "GET").toUpperCase();
  return (
    method === "GET" &&
    (path === "/api/session" || path.endsWith("/api/session"))
  );
}

/**
 * Оборачивает `fetchImpl` фейкового сервера: `GET /api/session` отвечает общим
 * ответом сессии, остальные запросы уходят в исходный фейк и записываются им.
 */
export function withTestSession(
  fetchImpl: typeof fetch,
  overrides: Partial<SessionInfo> = {},
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (isSessionRequest(input, init)) {
      return testSessionResponse(overrides);
    }
    return fetchImpl(input, init);
  }) as typeof fetch;
}
