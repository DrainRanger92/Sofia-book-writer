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
  DictationAudioResponse,
  DictationResponse,
  DictationTextConfirmRequest,
  DictationTextConfirmResponse,
  DictationTextDetailResponse,
  DictationTextDraftResponse,
  DictationTextFormatResponse,
  DictationTextsListResponse,
  EditApplyResponse,
  EditPreviewResponse,
} from "@contracts";
import { ApiError, type ApiClient } from "../api/client";
import type { AudioUploader } from "../api/upload";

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

/**
 * Голосовая загрузка через тот же `AudioUploader`, что у экрана: сырое аудио
 * уходит в настоящий `POST /api/dictation/audio`, ответ — только ASR-текст.
 */
export async function uploadAudioViaApi(
  uploader: AudioUploader,
  options: {
    durationSec?: number;
    contentType?: string;
    idempotencyKey?: string;
    bytes?: string;
  } = {},
): Promise<DictationAudioResponse> {
  const contentType = options.contentType ?? "audio/webm";
  const handle = uploader.upload<DictationAudioResponse>({
    audio: new Blob([options.bytes ?? "OggS e2e"], { type: contentType }),
    contentType,
    durationSec: options.durationSec ?? 3,
    idempotencyKey: options.idempotencyKey ?? randomUUID(),
  });
  return handle.promise;
}

/** `GET /api/dictation/texts`: активные записи владельца, новые первыми. */
export async function listDictationTexts(
  client: ApiClient,
): Promise<DictationTextsListResponse> {
  return client.get<DictationTextsListResponse>("/api/dictation/texts");
}

/** `GET /api/dictation/texts/:textId`: детали записи владельца. */
export async function dictationTextDetail(
  client: ApiClient,
  textId: string,
): Promise<DictationTextDetailResponse> {
  return client.get<DictationTextDetailResponse>(
    `/api/dictation/texts/${textId}`,
  );
}

/** `POST /api/dictation/texts/:textId/format`: постановка форматирования. */
export async function formatDictationTextViaApi(
  client: ApiClient,
  textId: string,
  key: string = randomUUID(),
): Promise<DictationTextFormatResponse> {
  return client.post<DictationTextFormatResponse>(
    `/api/dictation/texts/${textId}/format`,
    {},
    { headers: { "Idempotency-Key": key } },
  );
}

/** `POST /api/dictation/texts/:textId/draft`: перевод в черновик. */
export async function saveDictationDraftViaApi(
  client: ApiClient,
  textId: string,
  key: string = randomUUID(),
): Promise<DictationTextDraftResponse> {
  return client.post<DictationTextDraftResponse>(
    `/api/dictation/texts/${textId}/draft`,
    {},
    { headers: { "Idempotency-Key": key } },
  );
}

/** `POST /api/dictation/texts/:textId/confirm`: запись выбранного варианта. */
export async function confirmDictationTextViaApi(
  client: ApiClient,
  textId: string,
  input: DictationTextConfirmRequest,
  key: string = randomUUID(),
): Promise<DictationTextConfirmResponse> {
  return client.post<DictationTextConfirmResponse>(
    `/api/dictation/texts/${textId}/confirm`,
    {
      variant: input.variant,
      ...(input.chapterId === undefined ? {} : { chapterId: input.chapterId }),
    },
    { headers: { "Idempotency-Key": key } },
  );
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
