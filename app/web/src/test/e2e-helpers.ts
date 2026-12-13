/**
 * Общие шаги e2e-сценариев TMA (T-020): создание данных через настоящий HTTP
 * API, чтение главы, проверка русской ошибки `404` и доступ к тексту на экране.
 *
 * Все функции работают с `ApiClient` автора, поэтому владелец берётся из его
 * `initData`, а `Origin` и `Idempotency-Key` ставятся так же, как в TMA.
 */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type {
  BookResponse,
  ChapterCreatedResponse,
  ChapterStructure,
  ChapterTextResponse,
  DictationResponse,
  EditApplyResponse,
  EditPreviewResponse,
} from "@contracts";
import { ApiError, type ApiClient } from "../api/client";

export function idempotencyHeaders(): Record<string, string> {
  return { "Idempotency-Key": randomUUID() };
}

/** `POST /api/books`: активной становится новая книга. */
export async function createBookViaApi(
  client: ApiClient,
  title: string,
): Promise<BookResponse["book"]> {
  const response = await client.post<BookResponse>(
    "/api/books",
    { title },
    { headers: idempotencyHeaders() },
  );
  return response.book;
}

/** `POST /api/books/:bookId/chapters`: новая глава сразу активна. */
export async function createChapterViaApi(
  client: ApiClient,
  bookId: string,
  title: string,
): Promise<ChapterStructure> {
  const response = await client.post<ChapterCreatedResponse>(
    `/api/books/${bookId}/chapters`,
    { title },
    { headers: idempotencyHeaders() },
  );
  return response.structure;
}

/** `POST /api/dictation/text` под новым ключом идемпотентности. */
export async function dictateTextViaApi(
  client: ApiClient,
  text: string,
  key: string = randomUUID(),
): Promise<DictationResponse> {
  return client.post<DictationResponse>(
    "/api/dictation/text",
    { text },
    { headers: { "Idempotency-Key": key } },
  );
}

export async function chapterText(
  client: ApiClient,
  chapterId: string,
): Promise<ChapterTextResponse> {
  return client.get<ChapterTextResponse>(`/api/chapters/${chapterId}`);
}

/** `POST /api/edits/text`: предложение правки под новым ключом. */
export async function proposeEditViaApi(
  client: ApiClient,
  instruction: string,
): Promise<EditPreviewResponse> {
  return client.post<EditPreviewResponse>(
    "/api/edits/text",
    { instruction },
    { headers: idempotencyHeaders() },
  );
}

/** `POST /api/edits/:editId/apply`: решение принимает сервер, не UI. */
export async function applyEditViaApi(
  client: ApiClient,
  editId: string,
): Promise<EditApplyResponse> {
  return client.post<EditApplyResponse>(`/api/edits/${editId}/apply`);
}

/** Книга с одной активной главой: минимальная заготовка сценария. */
export async function seedBookWithChapter(
  client: ApiClient,
  bookTitle: string,
  chapterTitle: string,
): Promise<{ bookId: string; chapterId: string }> {
  const book = await createBookViaApi(client, bookTitle);
  const structure = await createChapterViaApi(client, book.id, chapterTitle);
  const chapter = structure.chapters[0];
  if (chapter === undefined) {
    throw new Error("e2e: глава не создана");
  }
  return { bookId: book.id, chapterId: chapter.id };
}

/** Проверяет русский конверт ошибки API и возвращает её для уточнений. */
export async function expectApiFailure(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(ApiError);
  const apiError = error as ApiError;
  expect({ status: apiError.status, code: apiError.code }).toEqual({ status, code });
  if (status === 404 && code === "not_found") {
    // Один и тот же русский текст для чужого, несуществующего и не-UUID id:
    // ответ не раскрывает, существует ли объект у другого автора.
    expect(apiError.message).toBe("Не найдено.");
  }
  return apiError;
}

/** Текст главы на экране «Глава»: блок только для чтения без обрезки. */
export function chapterTextBlock(): HTMLElement {
  const block = document.querySelector<HTMLElement>(".chapter-view__text");
  if (block === null) {
    throw new Error("e2e: текст главы не отрисован");
  }
  return block;
}

/** Сколько раз подстрока встретилась в тексте: проверка «не задвоилось». */
export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
