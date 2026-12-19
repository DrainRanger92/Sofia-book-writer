import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { renderDictation } from "../test/dictation-render";
import {
  createRecorderHarness,
  FakeDictationServer,
  FakeUploader,
  testBook,
  testChapter,
  type FakeDictationServerOptions,
} from "../test/dictation-fakes";
import { apiError, deferred, jsonResponse } from "../test/fakes";

/**
 * Компонентные тесты текстовой диктовки и отложенного текста (T-014,
 * 009/T-014).
 *
 * Сеть не используется: `GET /api/session`, `POST /api/dictation/text`,
 * `GET /api/dictation/pending` и `POST /api/dictation/pending/apply` отвечает
 * `FakeDictationServer`. Проверяются блокировка кнопки на время запроса,
 * сохранение текста при ошибке, повтор с тем же `Idempotency-Key`, выбор главы
 * для отложенного текста, сообщения `expired`/`none` и то, что текстовая
 * вкладка пишет в активную главу и не создаёт черновик.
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
    ...overrides,
  });
}

function setup(server: FakeDictationServer = createServer()): {
  server: FakeDictationServer;
  uploader: FakeUploader;
} {
  const harness = createRecorderHarness();
  const uploader = new FakeUploader();
  renderDictation({
    server,
    recorder: harness.recorder,
    uploader,
  });
  return { server, uploader };
}

async function openText(): Promise<void> {
  await screen.findByRole("button", { name: "Начать запись" });
  await userEvent.setup().click(screen.getByRole("tab", { name: "Текст" }));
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

async function typeText(value: string): Promise<void> {
  const user = userEvent.setup();
  const field = screen.getByRole("textbox", { name: "Текст диктовки" });
  await user.clear(field);
  await user.type(field, value);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("текстовая диктовка", () => {
  it("отправляет текст, блокирует кнопку и обновляет главу без черновика", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();
    await typeText("Новый абзац.");

    server.textGate = deferred<void>();
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    await waitFor(() => {
      expect(server.callsTo("/api/dictation/text")).toHaveLength(1);
    });
    expect(screen.getByRole("button", { name: "Отправить текст" })).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Голос" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeDisabled();
    expect(screen.getByText("Сохраняю текст…")).toBeInTheDocument();

    const request = server.callsTo("/api/dictation/text")[0];
    expect(JSON.parse(request?.body ?? "{}")).toEqual({ text: "Новый абзац." });
    expect(request?.headers.get("Idempotency-Key")).toMatch(UUID_PATTERN);

    server.textGate.resolve(undefined);
    server.textGate = null;

    expect(await screen.findByText("Новый абзац.")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
    expect(screen.getByText("Глава: Начало · 4 слова")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue("");
    expect(screen.getByRole("tab", { name: "Голос" })).toBeEnabled();
    expect(screen.getByRole("tab", { name: "Текст" })).toBeEnabled();
    // Активная глава прочитана один раз, а черновик из текста не создаётся.
    expect(server.callsTo(`/api/chapters/${CHAPTER_ID}`)).toHaveLength(1);
    expect(server.texts.size).toBe(0);
    expect(
      server.calls.filter((call) => call.url.includes("/draft") || call.url.includes("/format")),
    ).toHaveLength(0);
  });

  it("показывает только активную форму и сохраняет введённый текст при переключении", async () => {
    setup();
    const user = userEvent.setup();
    await openText();

    expect(panel("Голос")).not.toBeVisible();
    expect(panel("Голос")).toHaveAttribute("hidden");
    expect(panel("Текст")).toBeVisible();
    expect(panel("Текст")).not.toHaveAttribute("hidden");
    const textTab = screen.getByRole("tab", { name: "Текст" });
    expect(textTab).toHaveClass("tabs__tab");
    expect(textTab.closest(".tabs--segmented")).not.toBeNull();
    expect(textTab).toHaveAttribute("aria-selected", "true");
    expect(panel("Голос")).toHaveClass("tabs__panel", "dictation__panel");
    expect(panel("Текст")).toHaveClass("tabs__panel", "dictation__panel");
    expect(
      screen.queryByRole("button", { name: "Начать запись" }),
    ).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Текст диктовки" }),
    ).toHaveClass("field__control");

    await typeText("Черновик для переключения.");

    await user.click(screen.getByRole("tab", { name: "Голос" }));
    expect(panel("Голос")).toBeVisible();
    expect(panel("Текст")).not.toBeVisible();
    expect(panel("Текст")).toHaveAttribute("hidden");
    expect(screen.getByRole("tab", { name: "Голос" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Текст" })).toHaveAttribute(
      "aria-selected",
      "false",
    );

    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("Текст")).toBeVisible();
    expect(panel("Голос")).not.toBeVisible();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue(
      "Черновик для переключения.",
    );
  });

  it("сохраняет ошибку текстовой формы при переключении вкладок", async () => {
    const server = createServer();
    setup(server);
    const user = userEvent.setup();
    await openText();

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    expect(screen.getByText("Введите текст.")).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/text")).toHaveLength(0);

    await user.click(screen.getByRole("tab", { name: "Голос" }));
    expect(panel("Голос")).toBeVisible();
    expect(screen.getByText("Введите текст.")).not.toBeVisible();

    await user.click(screen.getByRole("tab", { name: "Текст" }));
    expect(panel("Текст")).toBeVisible();
    expect(screen.getByText("Введите текст.")).toBeVisible();
  });

  it("ошибка сохраняет текст, а повтор идёт с тем же ключом", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();
    await typeText("Черновик главы.");
    server.textResponse = apiError(
      502,
      "llm_failed",
      "Не удалось получить ответ модели.",
    );

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    expect(
      await screen.findByText("Не удалось получить ответ модели."),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue(
      "Черновик главы.",
    );
    const first = server.callsTo("/api/dictation/text")[0];
    expect(first?.headers.get("Idempotency-Key")).toMatch(UUID_PATTERN);

    server.textResponse = null;
    await user.click(screen.getByRole("button", { name: "Повторить отправку" }));

    expect(await screen.findByText("Черновик главы.")).toBeInTheDocument();
    const repeats = server.callsTo("/api/dictation/text");
    expect(repeats).toHaveLength(2);
    expect(repeats[1]?.headers.get("Idempotency-Key")).toBe(
      first?.headers.get("Idempotency-Key"),
    );
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
  });

  it("квота LLM: текст сохраняется с предупреждением и не блокирует повтор", async () => {
    const server = createServer();
    server.unformatted = true;
    setup(server);
    const user = userEvent.setup();
    await openText();
    await typeText("Сырой текст.");

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    expect(await screen.findByText(DICTATION_QUOTA_NOTICE)).toBeInTheDocument();
    expect(screen.getByText("Сырой текст.")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 4 слова")).toBeInTheDocument();
    expect(screen.getByText("Глава: Начало · 4 слова")).toBeInTheDocument();
    expect(screen.queryByText("Не удалось отправить диктовку")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue(
      "",
    );

    await typeText("Ещё текст.");
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await waitFor(() => {
      expect(server.callsTo("/api/dictation/text")).toHaveLength(2);
    });
    const [first, second] = server.callsTo("/api/dictation/text");
    expect(second?.headers.get("Idempotency-Key")).not.toBe(
      first?.headers.get("Idempotency-Key"),
    );
    expect(await screen.findByText("Ещё текст.")).toBeInTheDocument();
    expect(screen.getByText("Объём главы: 6 слов")).toBeInTheDocument();
  });

  it("новый текст после успеха идёт с новым ключом идемпотентности", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();
    await typeText("Первый абзац.");
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await screen.findByText("Первый абзац.");

    await typeText("Второй абзац.");
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    await waitFor(() => {
      expect(server.callsTo("/api/dictation/text")).toHaveLength(2);
    });
    const [first, second] = server.callsTo("/api/dictation/text");
    expect(second?.headers.get("Idempotency-Key")).not.toBe(
      first?.headers.get("Idempotency-Key"),
    );
    expect(await screen.findByText("Второй абзац.")).toBeInTheDocument();
  });

  it("пустой текст не отправляется и показывает русскую ошибку", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    expect(screen.getByText("Введите текст.")).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/text")).toHaveLength(0);
  });

  it("409 busy показывает «Дождитесь окончания» и сохраняет текст", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();
    await typeText("Текст под занятым сервером.");
    server.textResponse = apiError(
      409,
      "busy",
      "Запрос уже выполняется. Попробуйте ещё раз.",
    );

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Текст диктовки" })).toHaveValue(
      "Текст под занятым сервером.",
    );
  });

  it("ответ pending показывает отложенный текст и выбор главы", async () => {
    const { server } = setup();
    const user = userEvent.setup();
    await openText();
    await typeText("Текст без активной главы.");
    server.textResponse = jsonResponse({
      status: "pending",
      addedWords: 4,
      chapter: null,
      pending: { expiresAt: "2026-02-15T10:00:00.000Z", words: 4 },
      formatted: true,
      notice: null,
    });

    await user.click(screen.getByRole("button", { name: "Отправить текст" }));

    expect(
      await screen.findByText(/Текст сохранён и будет добавлен/u),
    ).toBeInTheDocument();
    expect(screen.getByText("Есть отложенный текст")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Глава" })).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(0);
  });
});

describe("отложенный текст при открытии экрана", () => {
  it("показывает сообщение, выбор главы и применяет текст", async () => {
    const server = createServer({
      pending: { kind: "active", expiresAt: "2026-02-15T10:00:00.000Z" },
    });
    setup(server);
    const user = userEvent.setup();

    expect(await screen.findByText("Есть отложенный текст")).toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: "Глава" });
    expect(select).toHaveValue(CHAPTER_ID);
    await screen.findByRole("option", { name: "Продолжение" });
    await user.selectOptions(select, OTHER_CHAPTER_ID);
    await user.click(screen.getByRole("button", { name: "Применить текст" }));

    await waitFor(() => {
      expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(1);
    });
    const request = server.callsTo("/api/dictation/pending/apply")[0];
    expect(JSON.parse(request?.body ?? "{}")).toEqual({
      chapterId: OTHER_CHAPTER_ID,
    });
    expect(
      await screen.findByText("Текст добавлен в главу «Продолжение»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Есть отложенный текст")).toBeNull();
  });

  it("просроченный отложенный текст не применяется", async () => {
    const server = createServer({
      pending: { kind: "expired", expiresAt: "2026-02-01T10:00:00.000Z" },
    });
    setup(server);

    expect(
      await screen.findByText("Отложенный текст устарел и не был добавлен."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Применить текст" })).toBeNull();
    expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(0);
  });

  it("ошибка применения показывает русский текст и позволяет повторить", async () => {
    const server = createServer({
      pending: { kind: "active", expiresAt: "2026-02-15T10:00:00.000Z" },
    });
    setup(server);
    const user = userEvent.setup();
    await screen.findByText("Есть отложенный текст");
    server.pendingApplyError = apiError(
      409,
      "no_active_chapter",
      "Нет активной главы.",
    );

    await user.click(screen.getByRole("button", { name: "Применить текст" }));

    expect(await screen.findByText("Нет активной главы.")).toBeInTheDocument();
    server.pendingApplyError = null;
    await user.click(screen.getByRole("button", { name: "Применить текст" }));

    expect(
      await screen.findByText("Текст добавлен в главу «Начало»."),
    ).toBeInTheDocument();
    expect(server.callsTo("/api/dictation/pending/apply")).toHaveLength(2);
  });

  it("«применять нечего» показывает сообщение и закрывает панель", async () => {
    const server = createServer({
      pending: { kind: "active", expiresAt: "2026-02-15T10:00:00.000Z" },
    });
    server.pendingApplyResponse = {
      kind: "none",
      chapter: null,
      addedWords: 0,
      expiresAt: null,
    };
    setup(server);
    const user = userEvent.setup();
    await screen.findByText("Есть отложенный текст");

    await user.click(screen.getByRole("button", { name: "Применить текст" }));

    expect(
      await screen.findByText("Отложенный текст уже применён."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Есть отложенный текст")).toBeNull();
  });
});
