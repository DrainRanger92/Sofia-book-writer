import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { ApiError, INIT_DATA_HEADER } from "../api/client";
import { MICROPHONE_DENIED_MESSAGE } from "../media/recorder";
import { renderDictation } from "../test/dictation-render";
import {
  createRecorderHarness,
  FakeDictationServer,
  FakeUploader,
  testBook,
  testChapter,
  type FakeDictationServerOptions,
  type RecorderHarness,
} from "../test/dictation-fakes";
import { deferred, fakeTelegram, TEST_INIT_DATA } from "../test/fakes";

/**
 * Компонентные тесты экрана «Диктовка» (T-014): голос.
 *
 * Сеть не используется: запросы идут в `FakeDictationServer`, аудио — в
 * `FakeUploader`, запись — через фейковый `MediaRecorder`. Проверяются
 * активация главы, таймер `мм:сс`, предупреждение и авто-стоп на 600 с,
 * отмена до и во время загрузки, прогресс, «Расшифровываю…», успех, ошибки
 * ASR/сети и `409 busy`, повтор с тем же ключом и недоступный микрофон.
 *
 * Часы подменяются только там, где проверяется таймер, и уже после загрузки
 * данных: `waitFor` и фейковые таймеры вместе не используются.
 */

const BOOK_ID = "11111111-1111-4111-8111-111111111111";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";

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
    botUsername: "sofia_bot",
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

function succeedWithText(
  uploader: FakeUploader,
  addedText: string,
  options: {
    text?: string;
    wordCount?: number;
    addedWords?: number;
    chapterTitle?: string;
    formatted?: boolean;
    notice?: string | null;
  } = {},
): void {
  uploader.succeed({
    status: "ok",
    addedWords: options.addedWords ?? 2,
    chapter: {
      id: CHAPTER_ID,
      title: options.chapterTitle ?? "Начало",
      position: 0,
      text: options.text ?? `Первая строка.\n\n${addedText}`,
      wordCount: options.wordCount ?? 4,
    },
    pending: null,
    formatted: options.formatted ?? true,
    notice: options.notice ?? null,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("экран «Диктовка»: открытие и запись", () => {
  it("читает главу, делает её активной и показывает таймер", async () => {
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

  it("показывает прогресс загрузки и «Расшифровываю…», затем текст и объём", async () => {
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
    succeedWithText(uploader, "Новый текст.", { wordCount: 4, addedWords: 2 });

    expect(await screen.findByText("Новый текст.")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
    expect(screen.getByText("Добавлено: 2 слова")).toBeInTheDocument();
    expect(screen.getByText("Текст в главе «Начало»")).toBeInTheDocument();
    expect(screen.getByText("Глава: Начало · 4 слова")).toBeInTheDocument();
    // Результат пришёл одним ответом: полной перезагрузки и второго `GET` нет.
    expect(server.calls.length).toBe(callsBefore);
  });

  it("квота LLM: показывает предупреждение, текст и объём и не считает ответ ошибкой", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    succeedWithText(uploader, "Сырая расшифровка.", {
      text: "Первая строка.\n\nСырая расшифровка.",
      wordCount: 4,
      addedWords: 2,
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
    });

    expect(await screen.findByText(DICTATION_QUOTA_NOTICE)).toBeInTheDocument();
    expect(screen.getByText("Сырая расшифровка.")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
    expect(screen.getByText("Текст в главе «Начало»")).toBeInTheDocument();
    expect(screen.queryByText("Не удалось отправить диктовку")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Повторить отправку" }),
    ).toBeNull();
    // Ответ не блокирует повтор: можно сразу начать новую запись.
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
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
    expect(screen.queryByText("Текст в главе «Начало»")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });

  it("блокирует повторную отправку во время обработки", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Голос" })).toBeDisabled();

    succeedWithText(uploader, "Готовый текст.");

    expect(await screen.findByText("Готовый текст.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeEnabled();
  });
});

describe("экран «Диктовка»: ошибки отправки", () => {
  it("ошибка ASR даёт русский текст и повтор с тем же Idempotency-Key", async () => {
    const user = userEvent.setup();
    const { uploader } = setup();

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
    // Повтор идёт с тем же ключом и тем же аудио: сервер не добавит текст дважды.
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.audio).toBe(first.audio);
    expect(second.durationSec).toBe(first.durationSec);

    succeedWithText(uploader, "Текст после повтора.");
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
  it("без MediaRecorder объясняет проблему и даёт ссылку на бота", async () => {
    const user = userEvent.setup();
    const opened: string[] = [];
    const telegram = {
      ...fakeTelegram(TEST_INIT_DATA),
      openBot: (username: string) => {
        opened.push(username);
      },
    };
    const harness = createRecorderHarness({ withoutRecorder: true });
    setup({ harness, telegram });

    expect(await screen.findByText("Запись голоса недоступна")).toBeInTheDocument();
    expect(screen.getByText(/не умеет записывать голос/u)).toBeInTheDocument();
    expect(
      screen.getByText(/Отправьте голосовое сообщение в чат бота/u),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Начать запись" })).toBeNull();

    // Имя бота приходит из `GET /api/session`: до ответа ссылка не показывается.
    await user.click(
      await screen.findByRole("button", { name: "Открыть бота в Telegram" }),
    );
    expect(opened).toEqual(["sofia_bot"]);
  });

  it("без имени бота ссылка скрыта", async () => {
    const harness = createRecorderHarness({ withoutRecorder: true });
    const { server } = { server: createServer({ botUsername: null, sessionFails: true }) };
    setup({ harness, server });

    expect(await screen.findByText("Запись голоса недоступна")).toBeInTheDocument();
    await waitFor(() => {
      expect(server.callsTo("/api/session")).toHaveLength(1);
    });
    expect(
      screen.queryByRole("button", { name: "Открыть бота в Telegram" }),
    ).toBeNull();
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
    // Текстовая диктовка остаётся доступной.
    await user.click(screen.getByRole("tab", { name: "Текст" }));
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

describe("экран «Диктовка»: отложенный текст после голоса", () => {
  it("ответ pending показывает сообщение и выбор главы", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    uploader.succeed({
      status: "pending",
      addedWords: 3,
      chapter: null,
      pending: { expiresAt: "2026-02-15T10:00:00.000Z", words: 3 },
      formatted: true,
      notice: null,
    });

    expect(
      await screen.findByText(/Текст сохранён и будет добавлен/u),
    ).toBeInTheDocument();
    expect(screen.getByText("Есть отложенный текст")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Глава" })).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(0);
  });

  it("pending при квоте показывает предупреждение и позволяет выбрать главу и применить", async () => {
    const user = userEvent.setup();
    const { server, uploader } = setup();

    await ready();
    await user.click(screen.getByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    await waitFor(() => {
      expect(uploader.calls).toHaveLength(1);
    });

    uploader.succeed({
      status: "pending",
      addedWords: 0,
      chapter: null,
      pending: { expiresAt: "2026-02-15T10:00:00.000Z", words: 2 },
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
    });

    expect(await screen.findByText(DICTATION_QUOTA_NOTICE)).toBeInTheDocument();
    expect(
      screen.getByText(/Текст сохранён и будет добавлен/u),
    ).toBeInTheDocument();
    expect(screen.getByText("Есть отложенный текст")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Глава" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Применить текст" }),
    ).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Применить текст" }));
    await waitFor(() => {
      expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(1);
    });
    expect(
      await screen.findByText("Текст добавлен в главу «Начало»."),
    ).toBeInTheDocument();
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
