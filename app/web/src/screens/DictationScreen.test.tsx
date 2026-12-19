import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, IDEMPOTENCY_HEADER } from "../api/client";
import { dictationTextsQueryKey, dictationTextsListQueryKey } from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import {
  MICROPHONE_DENIED_MESSAGE,
  RECORDING_FAILED_MESSAGE,
  RecordingError,
  type VoiceRecorder,
} from "../media/recorder";
import { renderDictation } from "../test/dictation-render";
import {
  RECOGNIZED_TEXT_ID,
  createRecorderHarness,
  FakeDictationServer,
  FakeUploader,
  recognizedAudioResponse,
  recognizedTextDetail,
  testBook,
  testChapter,
  type FakeDictationServerOptions,
  type RecorderHarness,
} from "../test/dictation-fakes";
import {
  apiError,
  deferred,
  fakeTelegram,
} from "../test/fakes";

/**
 * Компонентные тесты экрана «Диктовка» (T-014, 007/T-005, 009/T-014): голос.
 *
 * Сеть не используется: запросы идут в `FakeDictationServer`, аудио — в
 * `FakeUploader`, запись — через фейковый `MediaRecorder`. Проверяются загрузка
 * сессии и главы, вкладки `SegmentedTabs` и скрытие неактивной панели, таймер
 * и лимиты, поток «стоп записи → audio → draft → format → /drafts», отсутствие
 * промежуточной расшифровки и четырёх действий, ошибки и повтор с тем же
 * `Idempotency-Key`, независимость голоса от активной главы, русские ошибки
 * микрофона/записи и отсутствие `innerHTML`.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";
const LONG_TEXT = `${"Длинная распознанная фраза без обрезки. ".repeat(40)}\n\n${"Последний абзац. ".repeat(20)}`.trim();

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function createServer(
  overrides: Partial<FakeDictationServerOptions> = {},
): FakeDictationServer {
  return new FakeDictationServer({
    book: testBook(BOOK_ID, "Повесть"),
    chapters: [
      testChapter(CHAPTER_ID, "Начало", {
        position: 0,
        text: "Первая строка.",
        wordCount: 2,
      }),
      testChapter(OTHER_CHAPTER_ID, "Продолжение", {
        position: 1,
        text: "",
        wordCount: 0,
      }),
    ],
    ...overrides,
  });
}

interface RenderOptions {
  server?: FakeDictationServer;
  harness?: RecorderHarness;
  uploader?: FakeUploader;
  recorder?: VoiceRecorder;
  telegram?: ReturnType<typeof fakeTelegram>;
}

function setup(options: RenderOptions = {}) {
  const server = options.server ?? createServer();
  const harness = options.harness ?? createRecorderHarness();
  const uploader = options.uploader ?? new FakeUploader();
  const rendered = renderDictation({
    server,
    recorder: options.recorder ?? harness.recorder,
    uploader,
    ...(options.telegram ? { telegram: options.telegram } : {}),
  });
  return { server, harness, uploader, ...rendered };
}

/** Ожидание готового экрана: сессия и глава прочитаны. */
async function ready(): Promise<void> {
  await screen.findByRole("button", { name: "Начать запись" });
}

/** Панель вкладки по `aria-controls` активной вкладки `SegmentedTabs`. */
function panel(name: "Голос" | "Текст"): HTMLElement {
  const tab = screen.getByRole("tab", { name });
  const id = tab.getAttribute("aria-controls");
  if (!id) {
    throw new Error(`У вкладки ${name} нет aria-controls`);
  }
  const element = document.getElementById(id);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Панель вкладки ${name} не найдена`);
  }
  return element;
}

/** Продвинуть фейковые часы и дать React применить состояние. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

/** Дождаться микрозадач (ответ загрузчика) без фейковых таймеров. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Останавливает запись и ждёт первый запрос загрузчика. */
async function stopAndWaitUpload(
  user: ReturnType<typeof userEvent.setup>,
  uploader: FakeUploader,
): Promise<void> {
  await user.click(screen.getByRole("button", { name: "Остановить и сохранить" }));
  await waitFor(() => {
    expect(uploader.calls).toHaveLength(1);
  });
}

/** Завершает загрузку ответом `recognized` и сохраняет детали на сервере. */
function succeedWithRecognized(
  uploader: FakeUploader,
  server: FakeDictationServer,
  overrides: Parameters<typeof recognizedTextDetail>[0] = {},
) {
  const detail = recognizedTextDetail(overrides);
  server.storeText(detail);
  uploader.succeed(recognizedAudioResponse(detail));
  return detail;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("экран «Диктовка»: открытие, загрузка и вкладки", () => {
  it("показывает «Загрузка главы…», пока сессия не прочитана", async () => {
    const server = createServer();
    const gate = deferred<void>();
    server.sessionGate = gate;
    setup({ server });

    expect(await screen.findByRole("status")).toHaveTextContent("Загрузка главы…");

    gate.resolve(undefined);
    await ready();
    expect(screen.queryByText("Загрузка главы…")).toBeNull();
  });

  it("ошибка загрузки сессии показывает русский текст и повтор", async () => {
    const user = userEvent.setup();
    const server = createServer();
    server.sessionResponse = apiError(
      503,
      "tma_unavailable",
      "Мини-приложение недоступно.",
    );
    setup({ server });

    expect(
      await screen.findByText("Мини-приложение недоступно."),
    ).toBeInTheDocument();
    server.sessionResponse = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));
    await ready();
    expect(screen.getByText("Глава: Начало · 2 слова")).toBeInTheDocument();
  });

  it("показывает SegmentedTabs, только активную панель и сохраняет введённый текст", async () => {
    const user = userEvent.setup();
    setup();
    await ready();

    const tablist = screen.getByRole("tablist", { name: "Способ диктовки" });
    expect(tablist.closest(".tabs--segmented")).not.toBeNull();
    const voiceTab = screen.getByRole("tab", { name: "Голос" });
    const textTab = screen.getByRole("tab", { name: "Текст" });
    expect(voiceTab).toHaveClass("tabs__tab");
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
    expect(textTab).toHaveAttribute("aria-selected", "false");

    const voicePanel = panel("Голос");
    const textPanel = panel("Текст");
    expect(voicePanel).toHaveAttribute("role", "tabpanel");
    expect(voicePanel).toHaveClass("tabs__panel", "dictation__panel");
    expect(textPanel).toHaveClass("tabs__panel", "dictation__panel");
    expect(voicePanel).toBeVisible();
    expect(textPanel).toHaveAttribute("hidden");
    expect(textPanel).not.toBeVisible();
    expect(screen.getByRole("timer")).toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "Текст диктовки" }),
    ).toBeNull();

    await user.click(textTab);
    expect(voicePanel).toHaveAttribute("hidden");
    expect(textPanel).toBeVisible();
    expect(textTab).toHaveAttribute("aria-selected", "true");
    const field = screen.getByRole("textbox", { name: "Текст диктовки" });
    await user.type(field, "Текст для переключения.");

    await user.click(voiceTab);
    expect(voicePanel).toBeVisible();
    expect(textPanel).not.toBeVisible();
    expect(screen.getByRole("timer")).toHaveTextContent("00:00");

    await user.click(textTab);
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue(
      "Текст для переключения.",
    );
  });

  it("оформляет вкладки и панели диктовки в новой визуальной системе", async () => {
    const user = userEvent.setup();
    setup();
    await ready();

    expect(screen.getByText("Глава: Начало · 2 слова")).toHaveClass(
      "dictation__chapter",
    );
    expect(screen.getByText("Повесть")).toBeInTheDocument();
    const timer = screen.getByRole("timer");
    expect(timer).toHaveClass("dictation__timer");
    expect(timer).toHaveTextContent("00:00");
    expect(screen.getByText("Готово к записи")).toHaveClass("dictation__status");
    expect(
      screen.getByText("До 10 минут · сначала попадёт в черновик"),
    ).toHaveClass("dictation__hint");
    const waveform = document.querySelector(".dictation__waveform");
    expect(waveform).toHaveClass("waveform", "waveform--static");
    expect(waveform).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("button", { name: "Начать запись" })).toHaveClass(
      "button",
      "button--primary",
    );
    expect(screen.getByRole("link", { name: "Черновики" })).toHaveAttribute(
      "href",
      "/drafts",
    );
    expect(screen.getByRole("link", { name: "Назад к главе" })).toHaveAttribute(
      "href",
      "/",
    );

    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toHaveClass("field__control");
    expect(
      screen.getByRole("button", { name: "Отправить текст" }),
    ).toHaveClass("button", "button--primary");
  });

  it("берёт название активной главы из сессии", async () => {
    const server = createServer();
    server.sessionOverride = {
      activeChapter: {
        id: OTHER_CHAPTER_ID,
        title: "Глава из сессии",
        position: 1,
      },
    };
    setup({ server });

    await ready();
    expect(
      await screen.findByText("Глава: Глава из сессии · 0 слов"),
    ).toBeInTheDocument();
  });

  it("блокирует переключение вкладок во время записи и сохраняет таймер", async () => {
    const user = userEvent.setup();
    setup();
    await ready();

    const voiceTab = screen.getByRole("tab", { name: "Голос" });
    const textTab = screen.getByRole("tab", { name: "Текст" });
    await user.click(screen.getByRole("button", { name: "Начать запись" }));

    expect(voiceTab).toBeDisabled();
    expect(textTab).toBeDisabled();
    expect(panel("Голос")).toBeVisible();
    expect(panel("Текст")).not.toBeVisible();
    expect(screen.getByRole("timer")).toBeVisible();

    await user.click(textTab);
    expect(panel("Голос")).toBeVisible();
    expect(panel("Текст")).not.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Отменить" }));
    expect(voiceTab).toBeEnabled();
    expect(textTab).toBeEnabled();
  });
});

describe("экран «Диктовка»: запись, таймер и лимиты", () => {
  it("пишет голос с MIME по поддержке, битрейтом 32 кбит/с и моно", async () => {
    const { harness, uploader } = setup();
    await ready();

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await flush();

    expect(harness.constraints).toEqual([{ audio: { channelCount: 1 } }]);
    const [recorder] = harness.instances();
    expect(recorder?.options.mimeType).toBe("audio/webm;codecs=opus");
    expect(recorder?.options.audioBitsPerSecond).toBe(32_000);
    expect(screen.getByText("Идёт запись…")).toBeInTheDocument();
    expect(document.querySelector(".dictation__waveform")).not.toHaveClass(
      "waveform--static",
    );

    await advance(5_000);
    expect(screen.getByRole("timer")).toHaveTextContent("00:05");

    fireEvent.click(
      screen.getByRole("button", { name: "Остановить и сохранить" }),
    );
    await flush();

    expect(uploader.calls).toHaveLength(1);
    const request = uploader.last().request;
    expect(request.contentType).toBe("audio/webm;codecs=opus");
    expect(request.durationSec).toBe(5);
    expect(request.idempotencyKey).toMatch(UUID_PATTERN);
    expect(request.audio.size).toBeGreaterThan(0);
  });

  it("предупреждает за 30 секунд до лимита", async () => {
    setup();
    await ready();

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await flush();

    await advance(569_000);
    expect(screen.queryByText(/До лимита 10 минут/u)).toBeNull();

    await advance(1_000);
    expect(
      screen.getByText("До лимита 10 минут осталось 30 секунд."),
    ).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("09:30");

    fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await flush();
  });

  it("останавливает запись на 600 с и отправляет её с сообщением о лимите", async () => {
    const { uploader } = setup();
    await ready();

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await flush();

    await advance(600_000);
    await flush();

    expect(uploader.calls).toHaveLength(1);
    expect(uploader.last().request.durationSec).toBe(600);
    expect(
      screen.getByText("Достигнут лимит записи — 10 минут. Запись остановлена."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Остановить и сохранить" }),
    ).toBeNull();
  });

  it("«Отменить» до отправки очищает запись и не вызывает API", async () => {
    const user = userEvent.setup();
    const { harness, server, uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    const callsBefore = server.calls.length;

    await user.click(screen.getByRole("button", { name: "Отменить" }));

    expect(screen.getByText("Запись отменена.")).toBeInTheDocument();
    expect(uploader.calls).toHaveLength(0);
    expect(harness.streams[0]?.tracks[0]?.stopped).toBe(true);
    expect(screen.getByRole("timer")).toHaveTextContent("00:00");
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(server.calls.length).toBe(callsBefore);

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    expect(
      screen.getByRole("button", { name: "Остановить и сохранить" }),
    ).toBeInTheDocument();
  });
});

describe("экран «Диктовка»: поток «стоп записи → Черновики»", () => {
  it("выполняет audio → draft → format, переходит на /drafts и инвалидирует кэши", async () => {
    const user = userEvent.setup();
    const { server, uploader, router, queryClient } = setup();
    await ready();
    queryClient.setQueryData(dictationTextsListQueryKey(""), { items: [] });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);

    expect(screen.getByText("Расшифровываю…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    act(() => {
      uploader.progress(40);
    });
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("Загрузка записи… 40%")).toBeInTheDocument();

    server.draftGate = deferred<void>();
    const draftGate = server.draftGate;
    const detail = recognizedTextDetail({ rawText: LONG_TEXT });
    server.storeText(detail);
    // До успешного ответа ASR ни черновик, ни форматирование не запрашиваются.
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/draft`)).toHaveLength(0);
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/format`)).toHaveLength(0);
    uploader.succeed(recognizedAudioResponse(detail));

    await waitFor(() => {
      expect(
        server.callsTo(`/api/dictation/texts/${detail.id}/draft`),
      ).toHaveLength(1);
    });
    // Форматирование ставится только после сохранения черновика.
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/format`)).toHaveLength(0);

    // Пока идёт перевод в черновик, на экране нет расшифровки и четырёх действий.
    expect(screen.getByText("Сохраняю в черновики…")).toBeInTheDocument();
    expect(screen.queryByText(LONG_TEXT)).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Распознанный текст" }),
    ).toBeNull();
    for (const label of [
      "Записать в главу",
      "Отформатировать",
      "Сохранить в черновик",
      "Удалить/отклонить",
    ]) {
      expect(screen.queryByRole("button", { name: label }), label).toBeNull();
    }
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Голос" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeDisabled();

    draftGate.resolve(undefined);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/drafts");
    });
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/format`)).toHaveLength(1);

    const draftCall = server.callsTo(
      `/api/dictation/texts/${detail.id}/draft`,
    )[0];
    const formatCall = server.callsTo(
      `/api/dictation/texts/${detail.id}/format`,
    )[0];
    expect(draftCall?.method).toBe("POST");
    expect(formatCall?.method).toBe("POST");
    expect(draftCall?.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(formatCall?.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(server.calls.indexOf(draftCall!)).toBeLessThan(
      server.calls.indexOf(formatCall!),
    );
    expect(uploader.calls).toHaveLength(1);
    expect(server.texts.get(detail.id)?.state).toBe("draft");
    expect(server.texts.get(detail.id)?.formatStatus).toBe("queued");
    // В главу без явного подтверждения в «Черновиках» ничего не пишется.
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(
      server.callsTo(`/api/dictation/texts/${detail.id}/confirm`),
    ).toHaveLength(0);

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: dictationTextsQueryKey });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.session });
    expect(
      queryClient.getQueryState(dictationTextsListQueryKey(""))?.isInvalidated,
    ).toBe(true);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    invalidateSpy.mockRestore();
  });

  it("не показывает промежуточную расшифровку и четыре действия", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    await ready();
    expect(
      screen.queryByRole("heading", { name: "Распознанный текст" }),
    ).toBeNull();
    for (const label of [
      "Записать в главу",
      "Отформатировать",
      "Сохранить в черновик",
      "Удалить/отклонить",
    ]) {
      expect(screen.queryByRole("button", { name: label }), label).toBeNull();
    }

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const detail = recognizedTextDetail({ rawText: "Скрытая расшифровка." });
    server.storeText(detail);
    server.draftGate = deferred<void>();
    const draftGate = server.draftGate;
    uploader.succeed(recognizedAudioResponse(detail));
    await waitFor(() => {
      expect(
        server.callsTo(`/api/dictation/texts/${detail.id}/draft`),
      ).toHaveLength(1);
    });
    expect(screen.queryByText("Скрытая расшифровка.")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Распознанный текст" }),
    ).toBeNull();
    draftGate.resolve(undefined);
    await waitFor(() => {
      expect(
        server.callsTo(`/api/dictation/texts/${detail.id}/format`),
      ).toHaveLength(1);
    });
  });

  it("сбой перевода в черновик показывает русскую ошибку с повтором и не теряет текст", async () => {
    const user = userEvent.setup();
    const { server, uploader, router } = setup();
    await ready();
    server.draftError = apiError(
      503,
      "tma_unavailable",
      "Сервис временно недоступен.",
    );

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const detail = recognizedTextDetail({
      rawText: "Текст, который нельзя потерять.",
    });
    server.storeText(detail);
    uploader.succeed(recognizedAudioResponse(detail));

    expect(
      await screen.findByText("Сервис временно недоступен."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/dictation");
    expect(
      server.callsTo(`/api/dictation/texts/${detail.id}/format`),
    ).toHaveLength(0);
    expect(
      server.callsTo(`/api/dictation/texts/${detail.id}/draft`),
    ).toHaveLength(1);

    server.draftError = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/drafts");
    });
    const draftCalls = server.callsTo(
      `/api/dictation/texts/${detail.id}/draft`,
    );
    expect(draftCalls).toHaveLength(2);
    expect(draftCalls[1]?.headers.get(IDEMPOTENCY_HEADER)).toBe(
      draftCalls[0]?.headers.get(IDEMPOTENCY_HEADER),
    );
    expect(uploader.calls).toHaveLength(1);
    expect(server.texts.get(detail.id)?.rawText).toBe(
      "Текст, который нельзя потерять.",
    );
  });

  it("сбой постановки форматирования не теряет черновик и всё равно ведёт на /drafts", async () => {
    const user = userEvent.setup();
    const { server, uploader, router } = setup();
    await ready();
    server.formatError = apiError(
      503,
      "tma_unavailable",
      "Сервис временно недоступен.",
    );

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const detail = recognizedTextDetail({ rawText: "Черновик при сбое формата." });
    server.storeText(detail);
    uploader.succeed(recognizedAudioResponse(detail));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/drafts");
    });
    expect(
      server.callsTo(`/api/dictation/texts/${detail.id}/format`),
    ).toHaveLength(1);
    const saved = server.texts.get(detail.id);
    expect(saved?.state).toBe("draft");
    // Черновик остался в `idle`: в шторке доступно «Отформатировать».
    expect(saved?.formatStatus).toBe("idle");
    expect(server.chapters[0]?.text).toBe("Первая строка.");
  });

  it("блокирует повторные нажатия во время отправки", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);

    const startButton = screen.getByRole("button", { name: "Начать запись" });
    expect(startButton).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Голос" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeDisabled();
    await user.click(startButton);
    expect(uploader.calls).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Отменить" }));
    await waitFor(() => {
      expect(screen.getByText("Отправка отменена.")).toBeInTheDocument();
    });
    expect(uploader.last().aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});

describe("экран «Диктовка»: ошибки и повторы голоса", () => {
  it("ошибка ASR даёт русский текст и повтор с тем же Idempotency-Key", async () => {
    const user = userEvent.setup();
    const { server, uploader, router } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const first = uploader.last().request;

    uploader.fail(
      new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."),
    );

    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();
    expect(screen.getByText("Запись не отправлена")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(2);
    });
    const second = uploader.last().request;
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.audio).toBe(first.audio);
    expect(second.durationSec).toBe(first.durationSec);

    const detail = recognizedTextDetail({ rawText: "Текст после повтора." });
    server.storeText(detail);
    uploader.succeed(recognizedAudioResponse(detail));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/drafts");
    });
    expect(
      server.callsTo(`/api/dictation/texts/${detail.id}/draft`),
    ).toHaveLength(1);
    expect(uploader.calls).toHaveLength(2);
  });

  it("ошибка сети даёт русское сообщение и повтор", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);

    uploader.fail(
      new ApiError(
        0,
        "network_error",
        "Нет соединения с сервером. Проверьте сеть.",
      ),
    );

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();
  });

  it("409 busy показывает «Дождитесь окончания»", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);

    uploader.fail(
      new ApiError(409, "busy", "Запрос уже выполняется. Попробуйте ещё раз."),
    );

    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeVisible();
  });

  it("401, 404 и 503 показываются понятным русским текстом", async () => {
    const failures = [
      new ApiError(401, "unauthorized", "Откройте мини-приложение из бота."),
      new ApiError(404, "not_found", "Не найдено."),
      new ApiError(503, "tma_unavailable", "Сервис временно недоступен."),
    ] as const;
    const messages = [
      "Откройте мини-приложение из бота.",
      "Не найдено.",
      "Сервис временно недоступен.",
    ] as const;

    for (let index = 0; index < failures.length; index += 1) {
      const user = userEvent.setup();
      const { uploader } = setup();
      await ready();
      await user.click(screen.getByRole("button", { name: "Начать запись" }));
      await stopAndWaitUpload(user, uploader);
      uploader.fail(failures[index]);
      expect(
        await screen.findByText(messages[index] ?? ""),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Повторить" })).toBeVisible();
      cleanup();
    }
  });

  it("ошибка отправки сохраняется при переключении вкладок и возврате", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const first = uploader.last().request;
    uploader.fail(
      new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."),
    );
    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("Голос")).not.toBeVisible();
    expect(panel("Текст")).toBeVisible();
    expect(screen.getByText("Не удалось расшифровать аудио.")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Голос" }));
    expect(panel("Голос")).toBeVisible();
    expect(panel("Текст")).not.toBeVisible();
    expect(screen.getByText("Не удалось расшифровать аудио.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeVisible();

    // Запись и ключ сохранились: повтор после возврата на вкладку идёт с тем же ключом.
    await user.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(2);
    });
    expect(uploader.last().request.idempotencyKey).toBe(first.idempotencyKey);
    expect(uploader.last().request.audio).toBe(first.audio);
  });

  it("«Отменить» после ошибки очищает запись и прячет повтор", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    uploader.fail(
      new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."),
    );

    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Отменить" }));

    expect(screen.queryByText("Не удалось расшифровать аудио.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });

  it("«Отменить» во время загрузки обрывает запрос и не показывает результат", async () => {
    const user = userEvent.setup();
    const { server, uploader, router } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    act(() => {
      uploader.progress(30);
    });

    await user.click(screen.getByRole("button", { name: "Отменить" }));

    expect(await screen.findByText("Отправка отменена.")).toBeInTheDocument();
    expect(uploader.last().aborted).toBe(true);
    expect(router.state.location.pathname).toBe("/dictation");
    expect(
      screen.queryByRole("heading", { name: "Распознанный текст" }),
    ).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(server.callsTo(`/api/dictation/texts/${RECOGNIZED_TEXT_ID}/draft`)).toHaveLength(
      0,
    );
  });
});

describe("экран «Диктовка»: микрофон, недоступная запись и отсутствие активной главы", () => {
  it("без MediaRecorder объясняет проблему по-русски без ссылки на бота", async () => {
    const user = userEvent.setup();
    const harness = createRecorderHarness({ withoutRecorder: true });
    const { server } = setup({ harness });

    expect(await screen.findByText("Запись голоса недоступна")).toBeInTheDocument();
    expect(screen.getByText(/не умеет записывать голос/u)).toBeInTheDocument();
    expect(screen.getByText(/Проверьте разрешение на микрофон/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Начать запись" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Открыть бота в Telegram" }),
    ).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("чат бота");
    expect(panel("Голос")).toBeVisible();
    expect(panel("Текст")).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("Голос")).not.toBeVisible();
    expect(panel("Текст")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toBeVisible();
    expect(server.callsTo("/api/session")).toHaveLength(1);
  });

  it("запрещённый микрофон объясняется по-русски и не блокирует текст", async () => {
    const user = userEvent.setup();
    const harness = createRecorderHarness({ denyMicrophone: true });
    setup({ harness });
    await ready();

    await user.click(screen.getByRole("button", { name: "Начать запись" }));

    expect(await screen.findByText(MICROPHONE_DENIED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText("Запись голоса недоступна")).toBeInTheDocument();
    expect(harness.instances()).toHaveLength(0);
    expect(
      screen.queryByRole("button", { name: "Открыть бота в Telegram" }),
    ).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("Текст")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toBeEnabled();
  });

  it("ошибка записи показывает русский текст и не отправляет пустое аудио", async () => {
    const user = userEvent.setup();
    const uploader = new FakeUploader();
    const recorder: VoiceRecorder = {
      supported: true,
      start: async () => undefined,
      stop: async () => {
        throw new RecordingError(RECORDING_FAILED_MESSAGE);
      },
      cancel: () => undefined,
    };
    setup({ recorder, uploader });
    await ready();

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить и сохранить" }));

    expect(
      await screen.findByText(RECORDING_FAILED_MESSAGE),
    ).toBeInTheDocument();
    expect(uploader.calls).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Отменить" })).toBeInTheDocument();
  });

  it("голос доступен без активной главы: имя «Глава не выбрана» и цель null", async () => {
    const user = userEvent.setup();
    const server = createServer({ activeChapterId: null });
    const { uploader, router } = setup({ server });
    await ready();

    expect(screen.getByText("Глава не выбрана")).toBeInTheDocument();
    expect(
      server.calls.filter((call) => call.url.startsWith("/api/chapters/")),
    ).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await stopAndWaitUpload(user, uploader);
    const detail = recognizedTextDetail({
      rawText: "Голос без активной главы.",
      target: null,
    });
    server.storeText(detail);
    uploader.succeed(recognizedAudioResponse(detail));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/drafts");
    });
    expect(server.texts.get(detail.id)?.target).toBeNull();
    expect(server.texts.get(detail.id)?.state).toBe("draft");
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/draft`)).toHaveLength(1);
    expect(server.callsTo(`/api/dictation/texts/${detail.id}/format`)).toHaveLength(1);
  });
});

describe("экран «Диктовка»: исходники", () => {
  it("не использует innerHTML и dangerouslySetInnerHTML", () => {
    const source = readFileSync(
      join(import.meta.dirname, "DictationScreen.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/u);
    expect(document.querySelector("[innerHTML]")).toBeNull();
  });
});
