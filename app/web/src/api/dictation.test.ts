import { describe, expect, it, vi } from "vitest";
import {
  dictationAudioResponseSchema,
  type DictationTextConfirmResponse,
} from "../../../src/api/contracts.js";
import { ApiClient, ApiError, IDEMPOTENCY_HEADER } from "./client";
import {
  DICTATION_AUDIO_PATH,
  createDictationApi,
  dictationTextConfirmPath,
  dictationTextDetailPath,
  dictationTextDraftPath,
  dictationTextFormatPath,
  dictationTextPath,
  pendingApplyPath,
  pendingDictationPath,
} from "./dictation";
import {
  RECOGNIZED_TEXT_ID,
  recognizedAudioResponse,
  recognizedTextDetail,
} from "../test/dictation-fakes";

const TEXT_ID = RECOGNIZED_TEXT_ID;
const KEY = "11111111-1111-4111-8111-111111111111";

const fakeResponse = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  }) as Response;

function clientWith(response: Response): {
  api: ReturnType<typeof createDictationApi>;
  fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
} {
  const fetchMock = vi.fn<typeof fetch>(async () => response);
  const client = new ApiClient({
    getInitData: () => "init-data-value",
    fetchImpl: fetchMock,
  });
  return { api: createDictationApi(client), fetchMock };
}

function requestOf(
  mock: ReturnType<typeof vi.fn<typeof fetch>>,
  index = 0,
): { url: string; init: RequestInit; headers: Headers } {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error("запрос не выполнен");
  }
  const init = (call[1] ?? {}) as RequestInit;
  return { url: String(call[0]), init, headers: new Headers(init.headers) };
}

describe("API диктовки: голос, текст и новые маршруты", () => {
  it("текстовая диктовка не изменилась: путь, тело и Idempotency-Key", async () => {
    const body = {
      status: "ok",
      addedWords: 2,
      chapter: null,
      pending: null,
      formatted: true,
      notice: null,
    };
    const { api, fetchMock } = clientWith(fakeResponse(body));

    await expect(api.text("Новый абзац.", KEY)).resolves.toEqual(body);

    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextPath());
    expect(request.url).toBe("/api/dictation/text");
    expect(request.init.method).toBe("POST");
    expect(request.init.body).toBe(JSON.stringify({ text: "Новый абзац." }));
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
  });

  it("отложенный текст и его применение идут прежними путями", async () => {
    const { api, fetchMock } = clientWith(
      fakeResponse({ kind: "none", expiresAt: null }),
    );
    await api.pending();
    await api.applyPending("22222222-2222-4222-8222-222222222222");

    const pending = requestOf(fetchMock, 0);
    expect(pending.url).toBe(pendingDictationPath());
    expect(pending.init.method).toBe("GET");
    const apply = requestOf(fetchMock, 1);
    expect(apply.url).toBe(pendingApplyPath());
    expect(apply.init.method).toBe("POST");
    expect(apply.init.body).toBe(
      JSON.stringify({ chapterId: "22222222-2222-4222-8222-222222222222" }),
    );
    // Применение pending исторически без обязательного ключа.
    expect(apply.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
  });

  it("детали распознанного текста читаются по новому маршруту", async () => {
    const detail = recognizedTextDetail();
    const { api, fetchMock } = clientWith(fakeResponse({ text: detail }));

    const response = await api.textDetail(TEXT_ID);

    expect(response.text).toEqual(detail);
    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextDetailPath(TEXT_ID));
    expect(request.url).toBe(`/api/dictation/texts/${TEXT_ID}`);
    expect(request.init.method).toBe("GET");
  });

  it("форматирование ставится под Idempotency-Key и возвращает запись", async () => {
    const detail = recognizedTextDetail({ formatStatus: "queued" });
    const { api, fetchMock } = clientWith(fakeResponse({ text: detail }, 202));

    await expect(api.formatText(TEXT_ID, KEY)).resolves.toEqual({ text: detail });

    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextFormatPath(TEXT_ID));
    expect(request.url).toBe(`/api/dictation/texts/${TEXT_ID}/format`);
    expect(request.init.method).toBe("POST");
    expect(request.init.body).toBe("{}");
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
  });

  it("черновик переводит запись новым маршрутом под Idempotency-Key", async () => {
    const detail = recognizedTextDetail({ state: "draft" });
    const { api, fetchMock } = clientWith(fakeResponse({ text: detail }));

    await expect(api.saveDraft(TEXT_ID, KEY)).resolves.toEqual({ text: detail });

    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextDraftPath(TEXT_ID));
    expect(request.url).toBe(`/api/dictation/texts/${TEXT_ID}/draft`);
    expect(request.init.method).toBe("POST");
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
  });

  it("подтверждение передаёт вариант и главу под Idempotency-Key", async () => {
    const responseBody: DictationTextConfirmResponse = {
      kind: "appended",
      textId: TEXT_ID,
      chapter: {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Начало",
        position: 0,
        text: "Первый абзац.\n\nНовый текст.",
        wordCount: 4,
      },
      addedWords: 2,
    };
    const { api, fetchMock } = clientWith(fakeResponse(responseBody));

    await expect(
      api.confirmText(
        TEXT_ID,
        { variant: "raw", chapterId: "22222222-2222-4222-8222-222222222222" },
        KEY,
      ),
    ).resolves.toEqual(responseBody);

    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextConfirmPath(TEXT_ID));
    expect(request.url).toBe(`/api/dictation/texts/${TEXT_ID}/confirm`);
    expect(request.init.method).toBe("POST");
    expect(request.init.body).toBe(
      JSON.stringify({
        variant: "raw",
        chapterId: "22222222-2222-4222-8222-222222222222",
      }),
    );
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBe(KEY);
  });

  it("подтверждение без главы не отправляет лишнее поле chapterId", async () => {
    const { api, fetchMock } = clientWith(
      fakeResponse({
        kind: "draft_saved",
        textId: TEXT_ID,
        text: recognizedTextDetail({ state: "draft" }),
        message: "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      }),
    );

    await api.confirmText(TEXT_ID, { variant: "formatted" }, KEY);

    const request = requestOf(fetchMock);
    expect(JSON.parse(request.init.body as string)).toEqual({
      variant: "formatted",
    });
  });

  it("удаление идёт DELETE без тела и без Idempotency-Key", async () => {
    const { api, fetchMock } = clientWith(fakeResponse(undefined, 204));

    await expect(api.deleteText(TEXT_ID)).resolves.toBeUndefined();

    const request = requestOf(fetchMock);
    expect(request.url).toBe(dictationTextDetailPath(TEXT_ID));
    expect(request.init.method).toBe("DELETE");
    expect(request.init.body).toBeUndefined();
    expect(request.headers.get(IDEMPOTENCY_HEADER)).toBeNull();
  });

  it("ошибка 409 format_not_ready приходит как ApiError без потери кода", async () => {
    const { api } = clientWith(
      fakeResponse(
        {
          error: {
            code: "format_not_ready",
            message: "Отформатированный текст ещё не готов.",
          },
        },
        409,
      ),
    );

    const error = (await api
      .confirmText(TEXT_ID, { variant: "formatted" }, KEY)
      .catch((caught: unknown) => caught)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(409);
    expect(error.code).toBe("format_not_ready");
    expect(error.message).toBe("Отформатированный текст ещё не готов.");
  });

  it("ответ голоса TMA — recognized с деталями, путь аудио прежний", () => {
    const detail = recognizedTextDetail();
    const parsed = dictationAudioResponseSchema.parse(
      recognizedAudioResponse(detail),
    );
    expect(parsed.status).toBe("recognized");
    expect(parsed.text.rawText).toBe(detail.rawText);
    expect(DICTATION_AUDIO_PATH).toBe("/api/dictation/audio");
  });
});
