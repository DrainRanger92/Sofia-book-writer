import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { EDITS_AUDIO_PATH, EDITS_TEXT_PATH } from "../api/edits";
import { renderEdit } from "../test/edit-render";
import {
  createRecorderHarness,
  type RecorderHarnessOptions,
} from "../test/dictation-fakes";
import {
  EDIT_BOOK_ID,
  EDIT_CHAPTER_ID,
  EDIT_ID,
  FakeEditServer,
  FakeEditUploader,
  type FakeEditServerOptions,
} from "../test/edit-fakes";
import { apiError, deferred, jsonResponse } from "../test/fakes";
import type { EditPreviewResponse } from "@contracts";

/**
 * Компонентные тесты экрана «Правка главы» (T-015).
 *
 * Сеть не используется: `GET /api/chapters/:id`, активацию книги и главы,
 * `POST /api/edits/text` и `GET /api/edits/:editId` отвечает `FakeEditServer`,
 * а голосовая инструкция уходит в `FakeEditUploader`. Проверяются оба способа
 * инструкции, активация главы из URL, состояние обработки, ключ идемпотентности
 * на попытку, повтор после ошибки ASR/LLM и русские сообщения об отказах.
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const OTHER_CHAPTER_ID = "33333333-3333-4333-8333-333333333333";

async function openTextTab(): Promise<void> {
  await screen.findByRole("tab", { name: "Текстом" });
  await userEvent.setup().click(screen.getByRole("tab", { name: "Текстом" }));
}

function previewResponse(): EditPreviewResponse {
  return {
    editId: EDIT_ID,
    chapterTitle: "Начало",
    summary: "Сократить первый абзац главы.",
    fragment: {
      paragraphIndex: 0,
      before: "Первый абзац главы.\n\nВторой абзац главы.",
      after: "Первый абзац главы.",
    },
  };
}

function createServer(overrides: Partial<FakeEditServerOptions> = {}): FakeEditServer {
  return new FakeEditServer(overrides);
}

describe("экран «Правка главы»: текстовая инструкция", () => {
  it("активирует главу, отправляет текст и открывает предпросмотр", async () => {
    const user = userEvent.setup();
    const server = createServer({ activeChapterId: null });
    server.textGate = deferred<void>();
    renderEdit({ server });

    await openTextTab();

    // Глава из URL стала активной до отправки инструкции: план строится для неё.
    await waitFor(() => {
      expect(server.callsTo(`/api/chapters/${EDIT_CHAPTER_ID}/activate`)).toHaveLength(1);
    });

    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи первый абзац.",
    );
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));

    // Пока сервер не ответил, видно состояние обработки — не пустой экран.
    expect(screen.getByText("Готовлю правку…")).toBeInTheDocument();
    const [request] = server.callsTo(EDITS_TEXT_PATH);
    expect(request?.method).toBe("POST");
    expect(JSON.parse(request?.body ?? "")).toEqual({
      instruction: "Сократи первый абзац.",
    });
    const key = request?.headers.get("Idempotency-Key") ?? "";
    expect(key).toMatch(UUID_PATTERN);

    server.textGate.resolve();

    // После ответа экран открывает `/edits/:editId` и пересчитывает предпросмотр.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Сократить первый абзац главы."),
    ).toBeInTheDocument();
    expect(server.callsTo(`/api/edits/${EDIT_ID}`)).toHaveLength(1);
  });

  it("пустая инструкция не уходит на сервер и не теряет ввод", async () => {
    const user = userEvent.setup();
    const server = createServer();
    renderEdit({ server });

    await openTextTab();
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));

    expect(screen.getByText("Опишите, что изменить в главе.")).toBeInTheDocument();
    expect(server.callsTo(EDITS_TEXT_PATH)).toHaveLength(0);
    // Ошибка не блокирует форму: исправленная инструкция отправляется.
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи абзац.",
    );
    expect(
      screen.getByRole("button", { name: "Отправить инструкцию" }),
    ).toBeEnabled();
  });

  it("ошибка планирования сохраняет текст и повторяет отправку с тем же ключом", async () => {
    const user = userEvent.setup();
    const server = createServer();
    server.textResponse = () =>
      apiError(502, "planning_failed", "Не удалось построить правку. Попробуйте ещё раз.");
    renderEdit({ server });

    await openTextTab();
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи первый абзац.",
    );
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));

    expect(
      await screen.findByText("Не удалось построить правку. Попробуйте ещё раз."),
    ).toBeInTheDocument();
    // Ввод не потерян, и повтор возможен.
    const field = screen.getByRole("textbox", { name: "Что изменить в главе" });
    expect(field).toHaveValue("Сократи первый абзац.");

    server.textResponse = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    const requests = server.callsTo(EDITS_TEXT_PATH);
    expect(requests).toHaveLength(2);
    // Один ключ на попытку: повтор не создаёт вторую правку.
    expect(requests[0]?.headers.get("Idempotency-Key")).toBe(
      requests[1]?.headers.get("Idempotency-Key"),
    );
  });

  it("409 busy показывает «Дождитесь окончания обработки.»", async () => {
    const user = userEvent.setup();
    const server = createServer();
    server.textResponse = () => apiError(409, "busy", "Запрос уже выполняется.");
    renderEdit({ server });

    await openTextTab();
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи абзац.",
    );
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));

    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();
  });

  it("уход с экрана обрывает текстовую инструкцию и не открывает предпросмотр", async () => {
    const user = userEvent.setup();
    const server = createServer();
    server.textGate = deferred<void>();
    const { router } = renderEdit({ server });

    await openTextTab();
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи первый абзац.",
    );
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));

    const [request] = server.callsTo(EDITS_TEXT_PATH);
    expect(request).toBeDefined();

    await act(async () => {
      await router.navigate("/books");
    });
    // Запрос отменён сигналом, а не просто забыт: сервер тоже не создаёт правку.
    await waitFor(() => {
      expect(request?.signal?.aborted).toBe(true);
    });

    // Поздний ответ не уводит на предпросмотр уже закрытого экрана.
    await act(async () => {
      server.textGate?.resolve();
    });
    expect(router.state.location.pathname).toBe("/books");
    expect(
      screen.queryByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeNull();
  });

  it("переключение вкладки сбрасывает ошибку и «Повторить» прошлого способа", async () => {
    const user = userEvent.setup();
    const server = createServer();
    server.textResponse = () =>
      apiError(502, "planning_failed", "Не удалось построить правку. Попробуйте ещё раз.");
    renderEdit({ server });

    await openTextTab();
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      "Сократи первый абзац.",
    );
    await user.click(screen.getByRole("button", { name: "Отправить инструкцию" }));
    await screen.findByText("Не удалось построить правку. Попробуйте ещё раз.");
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Голосом" }));

    // «Повторить» не должен отправить инструкцию другого способа.
    expect(
      screen.queryByText("Не удалось построить правку. Попробуйте ещё раз."),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
  });
});

describe("экран «Правка главы»: голосовая инструкция", () => {
  it("записывает инструкцию, отправляет аудио на /api/edits/audio и открывает предпросмотр", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const harness = createRecorderHarness();
    const uploader = new FakeEditUploader();
    renderEdit({ server, recorder: harness.recorder, uploader });

    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(
      await screen.findByRole("button", { name: "Остановить и отправить" }),
    );

    expect(await screen.findByText("Готовлю правку…")).toBeInTheDocument();
    const request = uploader.last().request;
    expect(request.path).toBe(EDITS_AUDIO_PATH);
    expect(request.contentType).toMatch(/^audio\//u);
    expect(request.durationSec).toBeGreaterThanOrEqual(1);
    expect(request.idempotencyKey ?? "").toMatch(UUID_PATTERN);

    const preview = previewResponse();
    server.registerPreview(preview);
    uploader.succeed(preview);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Сократить первый абзац главы.")).toBeInTheDocument();
  });

  it("«Отменить запись» не отправляет аудио", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const harness = createRecorderHarness();
    const uploader = new FakeEditUploader();
    renderEdit({ server, recorder: harness.recorder, uploader });

    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Отменить запись" }));

    expect(screen.getByText("Запись отменена.")).toBeInTheDocument();
    expect(uploader.calls).toHaveLength(0);
    expect(server.callsTo(EDITS_AUDIO_PATH)).toHaveLength(0);
  });

  it("ошибка ASR позволяет повторить правку с тем же ключом", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const harness = createRecorderHarness();
    const uploader = new FakeEditUploader();
    renderEdit({ server, recorder: harness.recorder, uploader });

    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(screen.getByRole("button", { name: "Остановить и отправить" }));

    uploader.fail(new ApiError(502, "asr_failed", "Не удалось расшифровать аудио."));
    expect(
      await screen.findByText("Не удалось расшифровать аудио."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Повторить" }));
    const first = uploader.calls[0]?.request;
    const second = uploader.calls[1]?.request;
    expect(uploader.calls).toHaveLength(2);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);

    const preview = previewResponse();
    server.registerPreview(preview);
    uploader.succeed(preview);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
  });

  it("недоступная запись объясняется по-русски и предлагает текст", async () => {
    const server = createServer();
    const harness = createRecorderHarness({ withoutRecorder: true } satisfies RecorderHarnessOptions);
    renderEdit({ server, recorder: harness.recorder, uploader: new FakeEditUploader() });

    expect(
      await screen.findByText(
        "Запись голоса недоступна. Опишите правку текстом — так тоже работает.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeDisabled();
  });
});

describe("экран «Правка главы»: вкладки", () => {
  it("связывает вкладки с панелями и переключает их стрелками", async () => {
    const user = userEvent.setup();
    const server = createServer();
    renderEdit({ server });

    const voiceTab = await screen.findByRole("tab", { name: "Голосом" });
    const textTab = screen.getByRole("tab", { name: "Текстом" });
    expect(voiceTab).toHaveAttribute("aria-controls", "edit-voice-panel");
    expect(textTab).toHaveAttribute("aria-controls", "edit-text-panel");
    expect(screen.getByRole("tabpanel", { name: "Голосом" })).toHaveAttribute(
      "id",
      "edit-voice-panel",
    );
    expect(screen.queryByRole("tabpanel", { name: "Текстом" })).toBeNull();

    act(() => {
      voiceTab.focus();
    });
    await user.keyboard("{ArrowRight}");

    expect(textTab).toHaveFocus();
    expect(textTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Текстом" })).toHaveAttribute(
      "id",
      "edit-text-panel",
    );
    expect(screen.queryByRole("tabpanel", { name: "Голосом" })).toBeNull();

    // Стрелка по кругу возвращает на первую вкладку.
    await user.keyboard("{ArrowRight}");
    expect(voiceTab).toHaveFocus();
    expect(voiceTab).toHaveAttribute("aria-selected", "true");
  });

  it("оформляет вкладки правки, панели, таймер и состояние отправки", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const harness = createRecorderHarness();
    renderEdit({
      server,
      recorder: harness.recorder,
      uploader: new FakeEditUploader(),
    });

    const voiceTab = await screen.findByRole("tab", { name: "Голосом" });
    const textTab = screen.getByRole("tab", { name: "Текстом" });
    expect(voiceTab.closest(".edit__tabs")).not.toBeNull();
    expect(voiceTab).toHaveClass("edit__tab", "edit__tab--active");
    expect(textTab).toHaveClass("edit__tab");
    expect(textTab).not.toHaveClass("edit__tab--active");
    expect(screen.getByText(/Глава: Начало/u)).toHaveClass("edit__chapter");

    const voicePanel = document.getElementById("edit-voice-panel");
    const textPanel = document.getElementById("edit-text-panel");
    expect(voicePanel).toHaveClass("edit__panel");
    expect(voicePanel).not.toHaveAttribute("hidden");
    expect(textPanel).toHaveClass("edit__panel");
    expect(textPanel).toHaveAttribute("hidden");
    expect(
      screen.getByRole("heading", { level: 2, name: "Инструкция голосом" }),
    ).toHaveClass("edit__panel-title");

    const start = screen.getByRole("button", { name: "Начать запись" });
    expect(start).toHaveClass("button", "button--primary", "button--full");
    await user.click(start);
    const timer = await screen.findByRole("timer", {
      name: "Длительность записи",
    });
    expect(timer).toHaveClass("edit__timer");
    expect(
      screen.getByRole("button", { name: "Остановить и отправить" }),
    ).toHaveClass("button", "button--primary");
    await user.click(screen.getByRole("button", { name: "Отменить запись" }));

    await user.click(textTab);
    expect(textTab).toHaveClass("edit__tab", "edit__tab--active");
    expect(textTab).toHaveAttribute("aria-selected", "true");
    expect(voicePanel).toHaveAttribute("hidden");
    expect(textPanel).not.toHaveAttribute("hidden");
    expect(screen.getByText("Инструкция текстом")).toHaveClass(
      "edit__panel-title",
    );

    const field = screen.getByRole("textbox", {
      name: "Что изменить в главе",
    });
    expect(field).toHaveClass("field__control");
    await user.type(field, "Сократи первый абзац.");
    const gate = deferred<void>();
    server.textGate = gate;
    await user.click(
      screen.getByRole("button", { name: "Отправить инструкцию" }),
    );
    const sending = document.querySelector(".edit__sending");
    expect(sending).not.toBeNull();
    expect(within(sending as HTMLElement).getByRole("status")).toHaveTextContent(
      "Готовлю правку…",
    );
    gate.resolve();
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Предпросмотр правки",
      }),
    ).toBeInTheDocument();
  });
});

describe("экран «Правка главы»: активация и ошибки главы", () => {
  it("сначала активирует книгу, если глава в неактивной книге", async () => {
    const server = createServer({ activeChapterId: null });
    server.book.isActive = false;
    renderEdit({ server });

    await openTextTab();

    await waitFor(() => {
      expect(server.callsTo(`/api/books/${EDIT_BOOK_ID}/activate`)).toHaveLength(1);
      expect(server.callsTo(`/api/chapters/${EDIT_CHAPTER_ID}/activate`)).toHaveLength(1);
    });
    const bookCall = server.calls.findIndex(
      (call) => call.url === `/api/books/${EDIT_BOOK_ID}/activate`,
    );
    const chapterCall = server.calls.findIndex(
      (call) => call.url === `/api/chapters/${EDIT_CHAPTER_ID}/activate`,
    );
    expect(bookCall).toBeGreaterThanOrEqual(0);
    expect(bookCall).toBeLessThan(chapterCall);
    expect(server.activeChapterId).toBe(EDIT_CHAPTER_ID);
  });

  it("чужая глава показывает «Не найдено.» без активации", async () => {
    const server = createServer();
    renderEdit({ server, path: `/chapters/${OTHER_CHAPTER_ID}/edit` });

    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    expect(screen.queryByText("Повторить")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Текстом" })).toBeNull();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.url).toBe(`/api/chapters/${OTHER_CHAPTER_ID}`);
  });

  it("без главы в маршруте предлагает открыть книгу и не запрашивает данные", async () => {
    const server = createServer();
    renderEdit({ server, path: "/chapters" });

    expect(screen.getByText("Глава не выбрана")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Выбрать книгу" })).toHaveAttribute(
      "href",
      "/books",
    );
    expect(server.calls).toHaveLength(0);
  });

  it("ошибка активации показывает русский текст и повтор", async () => {
    const user = userEvent.setup();
    const server = createServer();
    // Активация отвечает ошибкой один раз: повтор делает главу активной.
    const original = server.fetch;
    let failed = false;
    server.fetch = async (input, init) => {
      if (String(input).endsWith("/activate") && !failed) {
        failed = true;
        return jsonResponse({ error: { code: "internal_error", message: "Внутренняя ошибка сервиса." } }, 500);
      }
      return original(input, init);
    };
    renderEdit({ server });

    expect(
      await screen.findByText("Внутренняя ошибка сервиса."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByRole("tab", { name: "Текстом" })).toBeInTheDocument();
  });
});

describe("экран «Правка главы»: загрузка", () => {
  it("показывает «Загрузка главы…», пока глава не прочитана", async () => {
    const server = createServer();
    const gate = deferred<void>();
    const fetchChapter = server.fetch;
    server.fetch = async (input, init) => {
      await gate.promise;
      return fetchChapter(input, init);
    };

    renderEdit({ server });

    expect(await screen.findByRole("status")).toHaveTextContent("Загрузка главы…");
    expect(screen.queryByRole("tab", { name: "Текстом" })).toBeNull();

    gate.resolve();
    expect(await screen.findByRole("tab", { name: "Текстом" })).toBeInTheDocument();
    expect(screen.queryByText("Загрузка главы…")).toBeNull();
  });
});
