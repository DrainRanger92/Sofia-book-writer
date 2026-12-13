/**
 * API экспорта мини-приложения (specs/003-tma/plan.md §4.2, T-016).
 *
 * `POST /api/export` отправляет файл книги или главы в личный чат автора:
 * мини-приложение выбирает только цель (`scope` + `targetId`) и формат, а
 * владельца и чат сервер берёт из проверенного `initData` (ADR-025). Содержимое
 * файла в TMA не приходит: успешный ответ — `{ kind: "sent", filename, format }`,
 * пустая книга — `{ kind: "empty-book", message }` без файла.
 *
 * `Idempotency-Key` обязателен на маршруте (`IDEMPOTENT_ROUTES`): повтор после
 * обрыва возвращает сохранённый ответ и не отправляет второй файл. Как и в
 * других модулях UI, из `@contracts` берутся только типы — `zod` и серверный
 * код в клиентский бандл не попадают.
 */
import type { ExportRequest, ExportResponse } from "@contracts";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";

export const EXPORT_PATH = "/api/export";

/** Формат файла: значения совпадают с доменным `EXPORT_FORMATS`. */
export type ExportFormat = ExportRequest["format"];

/** Цель экспорта: вся книга или одна глава. */
export type ExportScope = ExportRequest["scope"];

/** Варианты формата на экране; подписи совпадают с меню бота и документацией. */
export const EXPORT_FORMAT_OPTIONS: ReadonlyArray<{
  readonly value: ExportFormat;
  readonly label: string;
}> = [
  { value: "markdown", label: "Markdown" },
  { value: "docx", label: "DOCX" },
];

/**
 * Ошибка, если формат не выбран. Текст повторяет `EXPORT_FORMAT_MESSAGE` из
 * `src/api/contracts.ts`: UI импортирует оттуда только типы, поэтому строка
 * продублирована осознанно (как тексты названий в `lib/validation.ts`).
 */
export const EXPORT_FORMAT_REQUIRED_MESSAGE =
  "Выберите формат: Markdown или DOCX.";

export interface ExportApi {
  /**
   * `POST /api/export`: файл уходит в чат автора; ключ обязателен и должен
   * сохраняться на всю попытку, чтобы повтор не отправил второй файл.
   */
  send(
    request: ExportRequest,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<ExportResponse>;
}

export function createExportApi(client: ApiClient): ExportApi {
  return {
    send: (request, idempotencyKey, options = {}) =>
      client.post<ExportResponse>(EXPORT_PATH, request, {
        ...options,
        headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
      }),
  };
}
