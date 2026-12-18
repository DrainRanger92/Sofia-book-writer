import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, IDEMPOTENCY_HEADER, INIT_DATA_HEADER } from "../api/client";
import { MICROPHONE_DENIED_MESSAGE } from "../media/recorder";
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
import { deferred, fakeTelegram, TEST_INIT_DATA } from "../test/fakes";

/**
 * Компонентные тесты экрана «Диктовка» (T-014, 007/T-005): голос.
 *
 * Сеть не используется: запросы идут в `FakeDictationServer`, аудио — в
 * `FakeUploader`, запись — через фейковый `MediaRecorder`. Проверяются
 * активация главы, таймер `мм:сс`, предупреждение и авто-стоп на 600 с,
 * отмена до и во время загрузки, прогресс, «Расшифровываю…», полный ASR-текст
 * без обрезки, действия «Записать в главу», «Отформатировать», «Сохранить в
 * черновик», «Удалить/отклонить», статусы фонового форматирования, выбор
 * варианта, ошибки ASR/сети и `409 busy`, повтор с тем же ключом, недоступный
 * микрофон без ссылки на бота и отсутствие запроса `GET /api/session`.
 *
 * Часы подменяются только там, где проверяется таймер, и уже после загрузки
 * данных: `waitFor` и фейковые таймеры вместе не используются.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";
const LONG_TEXT = `${"Длинная распознанная фраза без обрезки. ".repeat(80)}\n\n${"Последний абзац. ".repeat(40)}`.trim();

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
  chapterId?: string;
  telegram?: ReturnType<typeof fakeTelegram>;
}

function setup(options: RenderOptions = {}): {
  server: FakeDictationServer;
  harness: RecorderHarness;
  uploader: FakeUploader;
} {
  const server = options.server ?? createServer();
  const harness = options.harness ?? createRecorderHarness();
  const uploader = options.uploader ?? new FakeUploader();
  renderDictation({
    server,
    chapterId: options.chapterId ?? CHAPTER_ID,
    recorder: harness.recorder,
    uploader,
    ...(options.telegram ? { telegram: options.telegram } : {}),
  });
  return { server, harness, uploader };
}

/** Ожидание готового экрана: глава прочитана, активация завершена. */
async function ready(): Promise<void> {
  await screen.findByRole("button", { name: "Начать запись" });
}

/** Панель вкладки диктовки по id: проверяем `hidden` и видимость. */
function panel(id: "voice" | "text"): HTMLElement {
  const element = document.getElementById(`dictation-panel-${id}`);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Панель диктовки ${id} не найдена`);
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
  });
}

/**
 * Завершает загрузку ответом `recognized`: детали сохраняются в фейковом
 * сервере, чтобы действия экрана шли по новым маршрутам.
 */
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

/** Открывает готовый экран и доводит голос до распознанного текста. */
async function recognize(
  user: ReturnType<typeof userEvent.setup>,
  server: FakeDictationServer,
  uploader: FakeUploader,
  overrides: Parameters<typeof recognizedTextDetail>[0] = {},
): Promise<ReturnType<typeof recognizedTextDetail>> {
  await ready();
  await user.click(screen.getByRole("button", { name: "Начать запись" }));
  await user.click(screen.getByRole("button", { name: "Остановить" }));
  await waitFor(() => {
    expect(uploader.calls).toHaveLength(1);
  });
  const detail = succeedWithRecognized(uploader, server, overrides);
  await screen.findByRole("heading", { name: "Распознанный текст" });
  return detail;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("экран «Диктовка»: открытие и запись", () => {
  it("читает главу, делает её активной и показывает таймер без запроса сессии", async () => {
    const server = createServer();
    setup({ server });

    await ready();

    expect(screen.getByText("Глава: Начало · 2 слова")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("00:00");
    expect(screen.getByRole("tab", { name: "Голос" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const activate = server.callsTo(`/api/chapters/${CHAPTER_ID}/activate`);
    expect(activate).toHaveLength(1);
    expect(activate[0]?.method).toBe("POST");
    expect(
      server.callsTo(`/api/chapters/${CHAPTER_ID}`)[0]?.headers.get(INIT_DATA_HEADER),
    ).toBe(TEST_INIT_DATA);
    // До нажатия «Начать запись» ни аудио, ни текста в API не уходит.
    expect(server.callsTo("/api/dictation/text")).toHaveLength(0);
    // Ссылки на бота нет: экран не запрашивает `GET /api/session`.
    expect(server.callsTo("/api/session")).toHaveLength(0);
    // `initData` не попадает в DOM.
    expect(document.body.textContent ?? "").not.toContain(TEST_INIT_DATA);
  });

  it("показывает только активную форму и переключает вкладки с ARIA-связями", async () => {
    const user = userEvent.setup();
    setup();
    await ready();

    const voiceTab = screen.getByRole("tab", { name: "Голос" });
    const textTab = screen.getByRole("tab", { name: "Текст" });
    expect(
      screen.getByRole("tablist", { name: "Способ диктовки" }),
    ).toBeInTheDocument();
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
    expect(textTab).toHaveAttribute("aria-selected", "false");
    expect(voiceTab).toHaveAttribute("aria-controls", "dictation-panel-voice");
    expect(textTab).toHaveAttribute("aria-controls", "dictation-panel-text");

    const voicePanel = panel("voice");
    const textPanel = panel("text");
    expect(voicePanel).toHaveAttribute("role", "tabpanel");
    expect(textPanel).toHaveAttribute("role", "tabpanel");
    expect(voicePanel).toHaveAttribute(
      "aria-labelledby",
      "dictation-tab-voice",
    );
    expect(textPanel).toHaveAttribute("aria-labelledby", "dictation-tab-text");
    expect(voicePanel).toBeVisible();
    expect(voicePanel).not.toHaveAttribute("hidden");
    expect(textPanel).toHaveAttribute("hidden");
    expect(textPanel).not.toBeVisible();
    expect(screen.getByRole("timer")).toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "Текст диктовки" }),
    ).toBeNull();

    await user.click(textTab);
    expect(voiceTab).toHaveAttribute("aria-selected", "false");
    expect(textTab).toHaveAttribute("aria-selected", "true");
    expect(voicePanel).toHaveAttribute("hidden");
    expect(voicePanel).not.toBeVisible();
    expect(textPanel).not.toHaveAttribute("hidden");
    expect(textPanel).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Начать запись" }),
    ).toBeNull();

    await user.click(voiceTab);
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
    expect(textTab).toHaveAttribute("aria-selected", "false");
    expect(voicePanel).toBeVisible();
    expect(textPanel).not.toBeVisible();
    expect(screen.getByRole("timer")).toHaveTextContent("00:00");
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
    expect(panel("voice")).toBeVisible();
    expect(panel("text")).not.toBeVisible();
    expect(screen.getByRole("timer")).toBeVisible();

    // Клик по заблокированной вкладке не скрывает идущую запись.
    await user.click(textTab);
    expect(panel("voice")).toBeVisible();
    expect(panel("text")).not.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Отменить" }));
    expect(voiceTab).toBeEnabled();
    expect(textTab).toBeEnabled();
  });

  it("оформляет вкладки и панели диктовки классами и явным активным состоянием", async () => {
    const user = userEvent.setup();
    setup();
    await ready();

    const voiceTab = screen.getByRole("tab", { name: "Голос" });
    const textTab = screen.getByRole("tab", { name: "Текст" });
    expect(voiceTab).toHaveClass("dictation__tab");
    expect(textTab).toHaveClass("dictation__tab");
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
    expect(panel("voice")).toHaveClass("dictation__panel");
    expect(panel("text")).toHaveClass("dictation__panel");
    expect(panel("voice")).not.toHaveAttribute("hidden");
    expect(panel("text")).toHaveAttribute("hidden");
    expect(screen.getByRole("timer")).toHaveClass("dictation__timer");
    expect(
      screen.getByRole("button", { name: "Начать запись" }),
    ).toHaveClass("button", "button--primary");

    await user.click(textTab);
    expect(textTab).toHaveAttribute("aria-selected", "true");
    expect(panel("text")).not.toHaveAttribute("hidden");
    expect(panel("voice")).toHaveAttribute("hidden");
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toHaveClass("field__control");
    expect(
      screen.getByRole("button", { name: "Отправить текст" }),
    ).toHaveClass("button", "button--primary");
  });

  it("пишет голос с MIME по поддержке, битрейтом 32 кбит/с и моно", async () => {
    const { harness, uploader } = setup();
    await ready();

    vi.useFakeTimers();
    // С фейковыми часами клики отправляются синхронно: userEvent ждёт таймеры,
    // а проверяется здесь именно таймер записи, а не задержки нажатий.
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await flush();

    expect(harness.constraints).toEqual([{ audio: { channelCount: 1 } }]);
    const [recorder] = harness.instances();
    expect(recorder?.options.mimeType).toBe("audio/webm;codecs=opus");
    expect(recorder?.options.audioBitsPerSecond).toBe(32_000);

    await advance(5_000);
    expect(screen.getByRole("timer")).toHaveTextContent("00:05");

    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    await flush();

    expect(uploader.calls).toHaveLength(1);
    const request = uploader.last().request;
    expect(request.contentType).toBe("audio/webm;codecs=opus");
    expect(request.durationSec).toBe(5);
    expect(request.idempotencyKey).toMatch(UUID_PATTERN);
    expect(request.audio.size).toBeGreaterThan(0);
  });

  it("показывает прогресс загрузки и «Расшифровываю…», затем полный ASR-текст без обрезки", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    expect(screen.getByText("Расшифровываю…")).toBeInTheDocument();
    act(() => {
      uploader.progress(40);
    });
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("Загрузка записи… 40%")).toBeInTheDocument();

    const callsBefore = server.calls.length;
    succeedWithRecognized(uploader, server, { rawText: LONG_TEXT });

    await waitFor(() => {
      const recognizedBlock = document.querySelector(
        '[aria-label="Распознанный текст"]',
      );
      // Длинный ASR-текст выводится целиком: класс прокрутки без обрезки.
      expect(recognizedBlock?.textContent).toBe(LONG_TEXT);
      expect(recognizedBlock?.className).toContain("edit-preview__fragment-text");
    });
    expect(screen.getByRole("heading", { name: "Распознанный текст" })).toBeInTheDocument();
    expect(screen.getByText("Не подтверждено")).toBeInTheDocument();
    // Глава не изменилась: голос только распознан.
    expect(screen.getByText("Глава: Начало · 2 слова")).toBeInTheDocument();
    expect(screen.queryByText(/Текст в главе/u)).toBeNull();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(server.calls.length).toBe(callsBefore);
  });

  it("«Записать в главу» подтверждает вариант raw и обновляет главу и структуру", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Новый текст.",
    });

    await user.click(screen.getByRole("button", { name: "Записать в главу" }));

    const calls = server.callsTo(
      `/api/dictation/texts/${detail.id}/confirm`,
    );
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ variant: "raw" });
    expect(calls[0]?.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText("Текст в главе «Начало»"),
    ).toBeInTheDocument();
    expect(screen.getByText("Новый текст.")).toBeInTheDocument();
    expect(screen.getByText("Добавлено: 2 слова")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
    expect(screen.getByText("Глава: Начало · 4 слова")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Распознанный текст" })).toBeNull();
    expect(server.chapters[0]?.text).toBe("Первая строка.\n\nНовый текст.");
    // Результат пришёл одним ответом: второго `GET` главы нет.
    expect(server.callsTo(`/api/chapters/${CHAPTER_ID}`)).toHaveLength(1);
  });

  it("«Отформатировать» показывает «В очереди на форматирование» и не блокирует экран", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Черновой текст.",
    });
    server.formatOutcome = "queued";

    await user.click(screen.getByRole("button", { name: "Отформатировать" }));

    const calls = server.callsTo(`/api/dictation/texts/${detail.id}/format`);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]?.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText(/В очереди на форматирование/u),
    ).toBeInTheDocument();
    // Новая диктовка не заблокирована ожиданием: запись доступна.
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
  });

  it("показывает этап «Форматируется…» при статусе running", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    await recognize(user, server, uploader, { rawText: "Текст для формата." });
    server.formatOutcome = "running";

    await user.click(screen.getByRole("button", { name: "Отформатировать" }));

    expect(await screen.findByText(/Форматируется…/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Отформатировать" })).toBeNull();
  });

  it("при ready даёт выбрать отформатированный или исходный вариант и подтверждает запись", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Исходный ASR-текст.",
    });
    server.formatOutcome = "ready";
    server.formattedText = "Отформатированный текст.";

    await user.click(screen.getByRole("button", { name: "Отформатировать" }));

    expect(
      await screen.findByText(/Готово: выберите вариант/u),
    ).toBeInTheDocument();
    expect(screen.getByText("Отформатированный текст.")).toBeInTheDocument();
    expect(screen.getByText("Исходный ASR-текст.")).toBeInTheDocument();
    const formattedRadio = screen.getByRole("radio", {
      name: "Отформатированный",
    });
    expect(formattedRadio.closest("label")).toHaveClass("dictation__variant");
    expect(formattedRadio.closest("fieldset")).toHaveClass("dictation__variants");
    await user.click(formattedRadio);
    await user.click(screen.getByRole("button", { name: "Записать в главу" }));

    const confirmCalls = server.callsTo(
      `/api/dictation/texts/${detail.id}/confirm`,
    );
    await waitFor(() => {
      expect(confirmCalls).toHaveLength(1);
    });
    expect(JSON.parse(confirmCalls[0]?.body ?? "{}")).toEqual({
      variant: "formatted",
    });
    expect(
      await screen.findByText("Текст в главе «Начало»"),
    ).toBeInTheDocument();
    expect(server.chapters[0]?.text).toBe(
      "Первая строка.\n\nОтформатированный текст.",
    );
  });

  it("при failed показывает русское сообщение, повтор, запись сырого, черновик и удаление", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Текст после ошибки.",
    });
    server.formatOutcome = "failed";

    await user.click(screen.getByRole("button", { name: "Отформатировать" }));

    expect(
      await screen.findByText("Ошибка форматирования", { exact: false }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Не удалось отформатировать текст. Попробуйте ещё раз."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Повторить форматирование" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Записать в главу" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Сохранить в черновик" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Удалить/отклонить" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Текст после ошибки.")).toBeInTheDocument();
    expect(server.chapters[0]?.text).toBe("Первая строка.");

    // Повтор форматирования снова ставит задачу.
    await user.click(
      screen.getByRole("button", { name: "Повторить форматирование" }),
    );
    await waitFor(() => {
      expect(
        server.callsTo(`/api/dictation/texts/${detail.id}/format`),
      ).toHaveLength(2);
    });
  });

  it("«Сохранить в черновик» вызывает новый маршрут и не меняет главу", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Текст в черновик.",
    });

    await user.click(screen.getByRole("button", { name: "Сохранить в черновик" }));

    const calls = server.callsTo(`/api/dictation/texts/${detail.id}/draft`);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]?.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(await screen.findByText("Текст сохранён в черновик.")).toBeInTheDocument();
    expect(screen.getByText("Черновик")).toBeInTheDocument();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(screen.getByText("Глава: Начало · 2 слова")).toBeInTheDocument();
  });

  it("«Удалить/отклонить» удаляет запись и не меняет главу", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    const detail = await recognize(user, server, uploader, {
      rawText: "Текст на удаление.",
    });

    await user.click(screen.getByRole("button", { name: "Удалить/отклонить" }));

    const calls = server.callsTo(`/api/dictation/texts/${detail.id}`);
    await waitFor(() => {
      expect(calls.some((call) => call.method === "DELETE")).toBe(true);
    });
    expect(await screen.findByText("Текст удалён.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Распознанный текст" })).toBeNull();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(server.texts.has(RECOGNIZED_TEXT_ID)).toBe(false);
  });

  it("подтверждение без целевой главы сохраняет черновик и не меняет главу", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    await recognize(user, server, uploader, {
      rawText: "Текст без цели.",
      target: null,
    });

    await user.click(screen.getByRole("button", { name: "Записать в главу" }));

    expect(
      await screen.findByText(
        "Целевая глава не выбрана или удалена. Текст сохранён как черновик.",
      ),
    ).toBeInTheDocument();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(screen.getByText("Черновик")).toBeInTheDocument();
  });

  it("новая диктовка не блокируется не подтверждённым текстом и форматированием", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();
    await recognize(user, server, uploader, { rawText: "Первый текст." });
    server.formatOutcome = "queued";
    await user.click(screen.getByRole("button", { name: "Отформатировать" }));
    await screen.findByText(/В очереди на форматирование/u);

    // Вторая запись доступна, пока первый текст ждёт форматирования.
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(2);
    });
    const second = recognizedTextDetail({
      id: "66666666-6666-4666-8666-666666666666",
      rawText: "Второй текст.",
      createdAt: "2026-02-14T10:05:00.000Z",
      updatedAt: "2026-02-14T10:05:00.000Z",
    });
    server.storeText(second);
    uploader.succeed(recognizedAudioResponse(second));

    expect(await screen.findByText("Второй текст.")).toBeInTheDocument();
    expect(server.chapters[0]?.text).toBe("Первая строка.");
    expect(server.texts.size).toBe(2);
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

    // Останавливаем запись до конца теста: иначе остаётся активный setInterval.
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
    expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();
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
    // Запись можно начать заново: Blob и ключ не «залипли».
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    expect(screen.getByRole("button", { name: "Остановить" })).toBeInTheDocument();
  });

  it("«Отменить» во время загрузки обрывает запрос и не показывает результат", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });
    act(() => {
      uploader.progress(30);
    });

    await user.click(screen.getByRole("button", { name: "Отменить" }));

    await waitFor(() => {
      expect(screen.getByText("Отправка отменена.")).toBeInTheDocument();
    });
    expect(uploader.last().aborted).toBe(true);
    expect(screen.queryByRole("heading", { name: "Распознанный текст" })).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });

  it("блокирует повторную отправку во время обработки", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Голос" })).toBeDisabled();

    succeedWithRecognized(uploader, server, { rawText: "Готовый текст." });

    expect(await screen.findByText("Готовый текст.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeEnabled();
  });
});

describe("экран «Диктовка»: ошибки отправки", () => {
  it("ошибка ASR даёт русский текст и повтор с тем же Idempotency-Key", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });
    const first = uploader.last().request;

    uploader.fail(new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."));

    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить отправку" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Повторить отправку" }));

    await waitFor(() => {
      expect(uploader.calls).toHaveLength(2);
    });
    const second = uploader.last().request;
    // Повтор идёт с тем же ключом и тем же аудио: сервер не создаст текст дважды.
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.audio).toBe(first.audio);
    expect(second.durationSec).toBe(first.durationSec);

    succeedWithRecognized(uploader, server, { rawText: "Текст после повтора." });
    expect(await screen.findByText("Текст после повтора.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить отправку" })).toBeNull();
  });

  it("ошибка сети даёт русское сообщение и повтор", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    uploader.fail(
      new ApiError(0, "network_error", "Нет соединения с сервером. Проверьте сеть."),
    );

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить отправку" })).toBeInTheDocument();
  });

  it("409 busy показывает «Дождитесь окончания»", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    uploader.fail(
      new ApiError(409, "busy", "Запрос уже выполняется. Попробуйте ещё раз."),
    );

    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();
  });

  it("ошибка отправки сохраняется при переключении вкладок и возврате", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });
    uploader.fail(new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."));
    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("voice")).not.toBeVisible();
    expect(panel("text")).toBeVisible();
    expect(screen.getByText("Не удалось расшифровать аудио.")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Голос" }));
    expect(panel("voice")).toBeVisible();
    expect(panel("text")).not.toBeVisible();
    expect(screen.getByText("Не удалось расшифровать аудио.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Повторить отправку" }),
    ).toBeVisible();
  });

  it("«Отменить» после ошибки очищает запись и прячет повтор", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });
    uploader.fail(new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."));

    await screen.findByText("Не удалось расшифровать аудио.");
    await user.click(screen.getByRole("button", { name: "Отменить" }));

    expect(screen.queryByText("Не удалось расшифровать аудио.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить отправку" })).toBeNull();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });
});

describe("экран «Диктовка»: недоступная запись", () => {
  it("без MediaRecorder объясняет проблему по-русски без ссылки на бота", async () => {
    const user = userEvent.setup();
    const harness = createRecorderHarness({ withoutRecorder: true });
    const { server } = setup({ harness });

    expect(await screen.findByText("Запись голоса недоступна")).toBeInTheDocument();
    expect(screen.getByText(/не умеет записывать голос/u)).toBeInTheDocument();
    expect(
      screen.getByText(/Проверьте разрешение на микрофон/u),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Начать запись" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Открыть бота в Telegram" }),
    ).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("чат бота");
    // Вкладка «Голос» активна: сообщение о недоступности видно, текст скрыт.
    expect(panel("voice")).toBeVisible();
    expect(panel("text")).not.toBeVisible();
    expect(screen.getByText("Запись голоса недоступна")).toBeVisible();
    // При переходе на «Текст» остаётся только текстовая форма.
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("voice")).not.toBeVisible();
    expect(panel("text")).toBeVisible();
    expect(screen.getByText("Запись голоса недоступна")).not.toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toBeVisible();
    // Глава прочитана, но `GET /api/session` не запрашивался.
    expect(await screen.findByText(/Глава: Начало/u)).toBeInTheDocument();
    expect(server.callsTo("/api/session")).toHaveLength(0);
  });

  it("ссылки на бота нет и запрос сессии не выполняется", async () => {
    const user = userEvent.setup();
    const harness = createRecorderHarness({ denyMicrophone: true });
    const { server } = setup({ harness });

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));

    expect(await screen.findByText(MICROPHONE_DENIED_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Открыть бота в Telegram" })).toBeNull();
    expect(server.callsTo("/api/session")).toHaveLength(0);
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
    expect(panel("voice")).toBeVisible();
    expect(panel("text")).not.toBeVisible();
    expect(screen.getByText("Запись голоса недоступна")).toBeVisible();
    // Текстовая диктовка остаётся доступной, а форма голоса скрывается.
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("voice")).not.toBeVisible();
    expect(panel("text")).toBeVisible();
    expect(screen.getByText("Запись голоса недоступна")).not.toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Попробовать снова" }),
    ).toBeNull();
    expect(screen.getByRole("textbox")).toBeEnabled();
  });
});

describe("экран «Диктовка»: маршрут", () => {
  it("чужая или несуществующая глава показывает «Не найдено.» без активации", async () => {
    const server = createServer();
    const harness = createRecorderHarness();
    renderDictation({
      server,
      chapterId: "44444444-4444-4444-8444-444444444444",
      recorder: harness.recorder,
      uploader: new FakeUploader(),
    });

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(
      server.callsTo("/api/chapters/44444444-4444-4444-8444-444444444444/activate"),
    ).toHaveLength(0);
    expect(document.body.textContent ?? "").not.toContain(
      "44444444-4444-4444-8444-444444444444",
    );
  });

  it("делает книгу главы активной, если она не активна", async () => {
    const server = createServer();
    server.book.isActive = false;
    setup({ server });

    await ready();

    expect(server.callsTo(`/api/books/${BOOK_ID}/activate`)).toHaveLength(1);
    expect(server.callsTo(`/api/chapters/${CHAPTER_ID}/activate`)).toHaveLength(1);
    // Сначала активная книга, потом глава: иначе диктовка уйдёт в другую книгу.
    const bookIndex = server.calls.findIndex(
      (call) => call.url === `/api/books/${BOOK_ID}/activate`,
    );
    const chapterIndex = server.calls.findIndex(
      (call) => call.url === `/api/chapters/${CHAPTER_ID}/activate`,
    );
    expect(bookIndex).toBeLessThan(chapterIndex);
  });

  it("показывает заголовок, книгу и возврат к главе", async () => {
    setup();

    await ready();
    expect(
      screen.getByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Повесть")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к главе" })).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}`,
    );
  });
});

describe("экран «Диктовка»: загрузка", () => {
  it("показывает «Загрузка главы…», пока глава не прочитана", async () => {
    const server = createServer();
    const gate = deferred<void>();
    const fetchServer = server.fetch;
    server.fetch = async (input, init) => {
      await gate.promise;
      return fetchServer(input, init);
    };
    setup({ server });

    expect(await screen.findByRole("status")).toHaveTextContent("Загрузка главы…");

    gate.resolve();
    await ready();
    expect(screen.queryByText("Загрузка главы…")).toBeNull();
  });
});
