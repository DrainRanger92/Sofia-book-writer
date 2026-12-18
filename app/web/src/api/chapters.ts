/**
 * API глав мини-приложения (specs/003-tma/plan.md §4.2, §5.2).
 *
 * Тонкая обёртка над `ApiClient`: пути и обязательный `Idempotency-Key`
 * создания живут здесь, а экран «Главы» не собирает URL и заголовки вручную.
 * Типы запросов и ответов берутся из общих контрактов (`import type`, без
 * серверного кода), поэтому UI и API не расходятся в форме структуры.
 *
 * Каждая изменяющая операция возвращает актуальную структуру книги с
 * пересчитанным объёмом и непрерывными позициями `0…N-1`, поэтому экран
 * обновляет кэш одним ответом без дополнительного запроса. Чтение текста —
 * отдельный `GET` одной главы (`text`): рукопись целиком не загружается.
 */
import type {
  ChapterActivatedResponse,
  ChapterCreatedResponse,
  ChapterStructure,
  ChapterStructureResponse,
  ChapterTextResponse,
  MoveChapterRequest,
} from "@contracts";
import { BOOKS_PATH } from "./books";
import {
  IDEMPOTENCY_HEADER,
  type ApiClient,
  type RequestOptions,
} from "./client";

export const CHAPTERS_PATH = "/api/chapters";

/** Направление перестановки главы — как в контракте `moveChapterRequestSchema`. */
export type MoveDirection = MoveChapterRequest["direction"];

/** `GET|POST /api/books/:bookId/chapters`; id кодируется, а не склеивается. */
export function bookChaptersPath(bookId: string): string {
  return `${BOOKS_PATH}/${encodeURIComponent(bookId)}/chapters`;
}

/** `GET|PATCH /api/chapters/:chapterId`: текст главы и переименование. */
export function chapterPath(chapterId: string): string {
  return `${CHAPTERS_PATH}/${encodeURIComponent(chapterId)}`;
}

/** `POST /api/chapters/:chapterId/move`: «выше» или «ниже». */
export function chapterMovePath(chapterId: string): string {
  return `${chapterPath(chapterId)}/move`;
}

/** `POST /api/chapters/:chapterId/activate`: выбор активной главы книги. */
export function chapterActivatePath(chapterId: string): string {
  return `${chapterPath(chapterId)}/activate`;
}

export interface ChaptersApi {
  /** `GET /api/books/:bookId/chapters`: структура книги владельца. */
  structure(bookId: string, options?: RequestOptions): Promise<ChapterStructure>;
  /**
   * `GET /api/chapters/:chapterId`: книга главы, глава с полным текстом и
   * активная глава книги. Владелец не передаётся: сервер берёт его из
   * проверенного `initData`, а чужой/несуществующий id даёт `404`.
   */
  text(chapterId: string, options?: RequestOptions): Promise<ChapterTextResponse>;
  /** `POST /api/books/:bookId/chapters`: глава в конец книги, ключ обязателен. */
  create(
    bookId: string,
    title: string,
    idempotencyKey: string,
    options?: RequestOptions,
  ): Promise<ChapterCreatedResponse>;
  /** `PATCH /api/chapters/:chapterId`: переименование без смены позиции. */
  rename(
    chapterId: string,
    title: string,
    options?: RequestOptions,
  ): Promise<ChapterStructureResponse>;
  /** `POST /api/chapters/:chapterId/move`: «выше»/«ниже» с нормализацией позиций. */
  move(
    chapterId: string,
    direction: MoveDirection,
    options?: RequestOptions,
  ): Promise<ChapterStructureResponse>;
  /** `POST /api/chapters/:chapterId/activate`: активная глава этой книги. */
  activate(
    chapterId: string,
    options?: RequestOptions,
  ): Promise<ChapterActivatedResponse>;
  /**
   * `DELETE /api/chapters/:chapterId`: удаляет главу владельца (`204` без тела).
   * `Idempotency-Key` не нужен: перенумерация и сброс активной — на сервере.
   */
  remove(chapterId: string, options?: RequestOptions): Promise<void>;
}

export function createChaptersApi(client: ApiClient): ChaptersApi {
  return {
    structure: (bookId, options = {}) =>
      client.get<ChapterStructure>(bookChaptersPath(bookId), options),
    text: (chapterId, options = {}) =>
      client.get<ChapterTextResponse>(chapterPath(chapterId), options),
    create: (bookId, title, idempotencyKey, options = {}) =>
      client.post<ChapterCreatedResponse>(
        bookChaptersPath(bookId),
        { title },
        {
          ...options,
          headers: { [IDEMPOTENCY_HEADER]: idempotencyKey },
        },
      ),
    rename: (chapterId, title, options = {}) =>
      client.patch<ChapterStructureResponse>(chapterPath(chapterId), { title }, options),
    move: (chapterId, direction, options = {}) =>
      client.post<ChapterStructureResponse>(
        chapterMovePath(chapterId),
        { direction },
        options,
      ),
    activate: (chapterId, options = {}) =>
      client.post<ChapterActivatedResponse>(chapterActivatePath(chapterId), undefined, options),
    remove: (chapterId, options = {}) =>
      client.delete<void>(chapterPath(chapterId), options),
  };
}
