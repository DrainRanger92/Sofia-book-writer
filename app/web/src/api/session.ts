/**
 * Сессия мини-приложения (specs/003-tma/plan.md §4.2, specs/009-tma-prototype-redesign
 * plan §4, T-009).
 *
 * `GET /api/session` отдаёт публичные данные автора, активные книгу и главу,
 * `botUsername` и `publicUrl`. Шапке нужны название активной книги и id
 * активной главы, а прежний метод `botUsername()` сохранён для совместимости.
 *
 * Контракта сессии в `src/api/contracts.ts` нет: сервер собирает этот ответ
 * из конфига и `SessionService`, а клиент разбирает только нужные поля и
 * никогда не переносит `ownerId`/`initData` и прочие служебные данные.
 */
import type { ApiClient, RequestOptions } from "./client";

export const SESSION_PATH = "/api/session";

export interface SessionActiveBook {
  id: string;
  title: string;
}

export interface SessionActiveChapter {
  id: string;
  title: string;
  position: number;
}

export interface SessionInfo {
  activeBook: SessionActiveBook | null;
  activeChapter: SessionActiveChapter | null;
  botUsername: string | null;
}

export interface SessionApi {
  /** `GET /api/session`: имя бота для ссылки «голосовое в чат бота». */
  botUsername: (options?: RequestOptions) => Promise<string | null>;
  /** `GET /api/session`: активные книга/глава и имя бота для шапки и меню. */
  info: (options?: RequestOptions) => Promise<SessionInfo>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function parseActiveBook(value: unknown): SessionActiveBook | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const id = readNonEmptyString(record["id"]);
  const title = readNonEmptyString(record["title"]);
  return id && title ? { id, title } : null;
}

function parseActiveChapter(value: unknown): SessionActiveChapter | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const id = readNonEmptyString(record["id"]);
  const title = readNonEmptyString(record["title"]);
  const position = record["position"];
  if (
    !id ||
    !title ||
    typeof position !== "number" ||
    !Number.isFinite(position)
  ) {
    return null;
  }
  return { id, title, position };
}

/**
 * Разбирает ответ `GET /api/session`. Берутся только публичные поля
 * `activeBook`, `activeChapter` и `botUsername`; `ownerId`, `initData`,
 * `author` и прочие детали наружу не попадают. Некорректные/отсутствующие
 * поля дают `null`, чтобы шапка показала фолбэк «София», а не сломала экран.
 */
export function parseSessionInfo(body: unknown): SessionInfo {
  const record = asRecord(body);
  return {
    activeBook: parseActiveBook(record?.["activeBook"]),
    activeChapter: parseActiveChapter(record?.["activeChapter"]),
    botUsername: readNonEmptyString(record?.["botUsername"]),
  };
}

export function createSessionApi(client: ApiClient): SessionApi {
  const load = async (options: RequestOptions = {}): Promise<SessionInfo> =>
    parseSessionInfo(await client.get<unknown>(SESSION_PATH, options));

  return {
    botUsername: async (options = {}) => (await load(options)).botUsername,
    info: (options = {}) => load(options),
  };
}
