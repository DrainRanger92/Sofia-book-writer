/**
 * Компонентные тесты экрана «Черновики» (specs/007-dictation-drafts §7.3,
 * 007/T-006; specs/009-tma-prototype-redesign §7.4, 009/T-013).
 *
 * Сеть не используется: `ApiClient` получает `fetchImpl` `DraftsFakeServer`.
 * Проверяются счётчик, `SearchField` с серверным поиском `?q=` (debounce,
 * устаревшие ответы, пустой запрос, отсутствие клиентской фильтрации, ошибка
 * с повтором, пустой результат), карточки с `StatusBadge`, названием/«Без
 * названия», целью/«Цель не выбрана», временем, превью и действиями
 * «Записать»/«Открыть», опрос статусов, счётчик в меню, подтверждение с
 * карточки и все прежние сценарии 007.
 */
import {
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChapterStructure, ChapterTextResponse } from "@contracts";
import { IDEMPOTENCY_HEADER, INIT_DATA_HEADER } from "../api/client";
import {
  dictationTextQueryKey,
  dictationTextsListQueryKey,
  dictationTextsQueryKey,
} from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import { DRAFTS_POLL_INTERVAL_MS, DRAFTS_SEARCH_DEBOUNCE_MS } from "./DraftsScreen";
import { PATHS } from "../paths";
import { apiError, deferred, fakeTelegram, TEST_INIT_DATA } from "../test/fakes";
import {
  DRAFT_BOOK_ID_1,
  DRAFT_CHAPTER_ID_1,
  DRAFT_CHAPTER_ID_2,
  DRAFT_SAVED_MESSAGE,
  DRAFT_TEXT_ID_1,
  DRAFT_TEXT_ID_2,
  DRAFT_TEXT_ID_3,
  DraftsFakeServer,
  countWords,
} from "../test/drafts-fakes";
import {
  renderDraftsRoutes,
  renderDraftsScreen,
} from "../test/drafts-render";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const NOT_FOUND_MESSAGE = "Не найдено.";

function cardOf(target: string | HTMLElement): HTMLElement {
  const node = typeof target === "string" ? screen.getByText(target) : target;
  const card = node.closest("article");
  if (!card) {
    throw new Error("Не найдена карточка черновика");
  }
  return card;
}

function lastCall(
  server: DraftsFakeServer,
  path: string,
  method: string,
) {
  const call = server.callsTo(path, method).at(-1);
  if (!call) {
    throw new Error(`Нет запроса ${method} ${path}`);
  }
  return call;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function seedChapterCaches(
  queryClient: import("@tanstack/react-query").QueryClient,
): void {
  queryClient.setQueryData<ChapterStructure>(
    queryKeys.structure(DRAFT_BOOK_ID_1),
    {
      book: {
        id: DRAFT_BOOK_ID_1,
        title: "Повесть",
        isActive: true,
        createdAt: "2026-02-14T10:00:00.000Z",
      },
      activeChapterId: DRAFT_CHAPTER_ID_1,
      chapters: [
        { id: DRAFT_CHAPTER_ID_1, title: "Начало", position: 0, wordCount: 2 },
        { id: DRAFT_CHAPTER_ID_2, title: "Продолжение", position: 1, wordCount: 0 },
      ],
      totalWords: 2,
    },
  );
  queryClient.setQueryData<ChapterTextResponse>(
    queryKeys.chapter(DRAFT_CHAPTER_ID_1),
    {
      book: {
        id: DRAFT_BOOK_ID_1,
        title: "Повесть",
        isActive: true,
        createdAt: "2026-02-14T10:00:00.000Z",
      },
      chapter: {
        id: DRAFT_CHAPTER_ID_1,
        title: "Начало",
        position: 0,
        text: "Первая строка.",
        wordCount: 2,
      },
      activeChapterId: DRAFT_CHAPTER_ID_1,
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("экран «Черновики»: список, статусы и поиск", () => {
  it("загружает список и статусы, названия, цели, время и превью", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      title: null,
      formatStatus: "idle",
      rawText: "Первый черновик.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      title: "  ",
      formatStatus: "queued",
      rawText: "Текст в очереди.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_3,
      title: "Рабочее название",
      formatStatus: "running",
      rawText: "Текст форматируется.",
    });
    server.addText({
      id: "44444444-4444-4444-8444-444444444444",
      formatStatus: "ready",
      rawText: "Готовый текст.",
      formattedText: "Отформатированный готовый текст.",
    });
    server.addText({
      id: "55555555-5555-4555-8555-555555555555",
      formatStatus: "failed",
      rawText: "Текст с ошибкой.",
    });
    server.addText({
      id: "66666666-6666-4666-8666-666666666666",
      state: "draft",
      formatStatus: "ready",
      rawText: "Черновик без цели.",
      formattedText: "Готовый черновик.",
      target: null,
    });

    renderDraftsScreen({ server });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад к книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
    expect(await screen.findByText("Первый черновик.")).toBeInTheDocument();

    const count = document.querySelector(".drafts__count");
    expect(count?.textContent).toBe("6 черновиков");
    expect(count).toHaveAttribute("data-count", "6");
    expect(screen.getByLabelText("Поиск по черновикам")).toHaveAttribute(
      "type",
      "search",
    );
    expect(screen.getByPlaceholderText(/Поиск по названию или тексту/u)).toBe(
      screen.getByLabelText("Поиск по черновикам"),
    );

    const first = cardOf("Первый черновик.");
    expect(within(first).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Без названия",
    );
    expect(within(first).getByText("Не подтверждено")).toBeInTheDocument();
    expect(within(first).getByText("Не подтверждено")).toHaveClass(
      "status-badge",
    );
    expect(within(first).getByText("Целевая глава: Начало")).toBeInTheDocument();
    expect(first.querySelector("time")).not.toBeNull();
    expect(first.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-02-14T10:00:00.000Z",
    );
    expect(within(first).getByRole("button", { name: "Записать" })).toBeInTheDocument();
    expect(within(first).getByRole("button", { name: "Открыть" })).toBeInTheDocument();

    const queued = cardOf("Текст в очереди.");
    expect(within(queued).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Без названия",
    );
    expect(
      within(queued).getByText("В очереди на форматирование"),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Текст форматируется.")).getByRole("heading", {
        level: 2,
      }),
    ).toHaveTextContent("Рабочее название");
    expect(
      within(cardOf("Текст форматируется.")).getByText("Форматируется…"),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Готовый текст.")).getByText("Готово: выберите вариант"),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Текст с ошибкой.")).getByText("Ошибка форматирования"),
    ).toBeInTheDocument();

    const draftCard = cardOf("Черновик без цели.");
    expect(within(draftCard).getByText("Черновик")).toBeInTheDocument();
    expect(
      within(draftCard).getByText("Готово: выберите вариант"),
    ).toBeInTheDocument();
    expect(within(draftCard).getByText("Цель не выбрана")).toBeInTheDocument();

    const calls = server.callsTo("/api/dictation/texts", "GET");
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.headers.get(INIT_DATA_HEADER)).toBe(TEST_INIT_DATA);
    expect(server.queryOf(calls[0]!)).toBeNull();
  });

  it("оформляет карточки черновиков: статусы, название, цель и действия", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      formatStatus: "idle",
      rawText: "Первый текст для вёрстки.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      state: "draft",
      formatStatus: "failed",
      rawText: "Черновик с ошибкой.",
      target: null,
    });

    renderDraftsScreen({ server });

    const card = cardOf(await screen.findByText("Первый текст для вёрстки."));
    expect(card).toHaveClass("drafts__card");
    expect(card.querySelector(".drafts__head")).not.toBeNull();
    const title = within(card).getByRole("heading", { level: 2 });
    expect(title).toHaveClass("drafts__title");
    expect(title).toHaveTextContent("Без названия");
    const status = within(card).getByText("Не подтверждено");
    expect(status).toHaveClass(
      "badge",
      "status-badge",
      "drafts__status",
      "drafts__status--unconfirmed",
    );
    expect(within(card).getByText("Целевая глава: Начало")).toHaveClass(
      "drafts__target",
    );
    expect(within(card).getByText("Первый текст для вёрстки.")).toHaveClass(
      "drafts__preview",
    );
    expect(card.querySelector(".drafts__time")).not.toBeNull();
    const actions = card.querySelector(".drafts__actions");
    expect(actions).not.toBeNull();
    expect(within(card).getByRole("button", { name: "Записать" })).toHaveClass(
      "button",
      "button--primary",
    );
    expect(within(card).getByRole("button", { name: "Открыть" })).toHaveClass(
      "button",
      "button--secondary",
    );

    const draftCard = cardOf("Черновик с ошибкой.");
    expect(within(draftCard).getByText("Черновик")).toHaveClass(
      "drafts__status--draft",
    );
    expect(
      within(draftCard).getByText("Ошибка форматирования"),
    ).toHaveClass("drafts__stage", "drafts__stage--failed");
    expect(within(draftCard).getByText("Цель не выбрана")).toBeInTheDocument();
  });

  it("серверный поиск с debounce, кодированием q и без клиентской фильтрации", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      title: "Морская история",
      rawText: "Про море и берег.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      title: "Лесная история",
      rawText: "Про лес и тропу.",
    });
    renderDraftsScreen({ server });
    expect(await screen.findByText("Про море и берег.")).toBeInTheDocument();
    expect(screen.getByText("Про лес и тропу.")).toBeInTheDocument();

    const input = screen.getByLabelText("Поиск по черновикам");
    fireEvent.change(input, { target: { value: "лес" } });
    // До истечения debounce запрос с новым q не уходит.
    expect(server.listCalls().filter((call) => server.queryOf(call) !== null)).toHaveLength(0);

    await waitFor(
      () => {
        expect(
          server.listCalls().some((call) => server.queryOf(call) === "лес"),
        ).toBe(true);
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    expect(await screen.findByText("Про лес и тропу.")).toBeInTheDocument();
    expect(screen.queryByText("Про море и берег.")).toBeNull();
    expect(
      server.listCalls().filter((call) => server.queryOf(call) !== null),
    ).toHaveLength(1);

    // Сервер вернул запись, не содержащую q: клиент не фильтрует сам.
    server.ignoreSearch = true;
    fireEvent.change(input, { target: { value: "море" } });
    await waitFor(
      () => {
        expect(
          server.listCalls().some((call) => server.queryOf(call) === "море"),
        ).toBe(true);
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    expect(await screen.findByText("Про лес и тропу.")).toBeInTheDocument();
    expect(screen.getByText("Про море и берег.")).toBeInTheDocument();

    // Пробельный запрос возвращает весь список и не уходит с пустым q.
    server.ignoreSearch = false;
    const listCallsBeforeBlank = server.listCalls().length;
    fireEvent.change(input, { target: { value: "   " } });
    await waitFor(
      () => {
        expect(server.listCalls().length).toBeGreaterThan(listCallsBeforeBlank);
        expect(
          server.queryOf(server.listCalls().at(-1)!),
        ).toBeNull();
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    expect(await screen.findByText("Про море и берег.")).toBeInTheDocument();
    expect(screen.getByText("Про лес и тропу.")).toBeInTheDocument();
  });

  it("игнорирует устаревший ответ поиска и отменяет предыдущий запрос", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      title: "Первый",
      rawText: "Первый текст.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      title: "Второй",
      rawText: "Второй текст.",
    });
    const firstGate = deferred<void>();
    server.listGates.set("перв", firstGate);
    renderDraftsScreen({ server });
    expect(await screen.findByText("Первый текст.")).toBeInTheDocument();

    const input = screen.getByLabelText("Поиск по черновикам");
    fireEvent.change(input, { target: { value: "перв" } });
    await waitFor(
      () => {
        expect(
          server.listCalls().some((call) => server.queryOf(call) === "перв"),
        ).toBe(true);
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );

    fireEvent.change(input, { target: { value: "втор" } });
    await waitFor(
      () => {
        expect(
          server.listCalls().some((call) => server.queryOf(call) === "втор"),
        ).toBe(true);
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    expect(await screen.findByText("Второй текст.")).toBeInTheDocument();
    expect(screen.queryByText("Первый текст.")).toBeNull();

    // Запоздавший ответ на старый q не перетирает список текущего поиска.
    firstGate.resolve();
    await wait(30);
    expect(screen.getByText("Второй текст.")).toBeInTheDocument();
    expect(screen.queryByText("Первый текст.")).toBeNull();
  });

  it("ошибка поиска показывает русский текст и повтор без блокировки списка", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      title: "Море",
      rawText: "Морской текст.",
    });
    renderDraftsScreen({ server });
    expect(await screen.findByText("Морской текст.")).toBeInTheDocument();

    server.searchError = apiError(
      503,
      "tma_unavailable",
      "Мини-приложение недоступно.",
    );
    const input = screen.getByLabelText("Поиск по черновикам");
    fireEvent.change(input, { target: { value: "море" } });
    expect(
      await screen.findByText("Мини-приложение недоступно."),
    ).toBeInTheDocument();
    expect(input).toHaveValue("море");
    // Список не пропадает и не блокируется полной перезагрузкой.
    expect(screen.getByText("Морской текст.")).toBeInTheDocument();

    server.searchError = null;
    await user.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => {
      expect(
        server.listCalls().filter((call) => server.queryOf(call) === "море")
          .length,
      ).toBe(2);
    });
    expect(await screen.findByText("Морской текст.")).toBeInTheDocument();
    expect(
      screen.queryByText("Мини-приложение недоступно."),
    ).toBeNull();
  });

  it("пустой результат поиска показывает «Ничего не найдено» и подсказку очистить поиск", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Морской текст." });
    renderDraftsScreen({ server });
    expect(await screen.findByText("Морской текст.")).toBeInTheDocument();

    const input = screen.getByLabelText("Поиск по черновикам");
    fireEvent.change(input, { target: { value: "несуществующее" } });
    expect(
      await screen.findByText("Ничего не найдено", undefined, {
        timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 2_000,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText(/очистите поиск/u)).toBeInTheDocument();
    expect(screen.queryByText("Морской текст.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Очистить" }));
    expect(input).toHaveValue("");
    expect(
      await screen.findByText("Морской текст.", undefined, {
        timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 2_000,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Ничего не найдено")).toBeNull();
  });

  it("показывает «Загрузка черновиков…», пока список не пришёл", async () => {
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Текст после загрузки." });
    const gate = deferred<void>();
    server.listGates.set("", gate);

    renderDraftsScreen({ server });

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Загрузка черновиков…",
    );

    gate.resolve();
    expect(await screen.findByText("Текст после загрузки.")).toBeInTheDocument();
    expect(screen.queryByText("Загрузка черновиков…")).toBeNull();
  });

  it("показывает пустое состояние «Черновиков пока нет»", async () => {
    const server = new DraftsFakeServer();
    renderDraftsScreen({ server });

    expect(await screen.findByText("Черновиков пока нет")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(screen.getByRole("link", { name: "К книгам" })).toHaveAttribute(
      "href",
      PATHS.books,
    );
    expect(document.querySelector(".drafts__count")).toHaveTextContent(
      "0 черновиков",
    );
  });

  it("ошибка сети показывает русский текст и повтор", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Текст после повтора." });
    server.listFailOnce = true;

    renderDraftsScreen({ server });

    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("network_error");
    await user.click(screen.getByRole("button", { name: "Повторить" }));

    expect(await screen.findByText("Текст после повтора.")).toBeInTheDocument();
    expect(server.listCalls()).toHaveLength(2);
  });

  it("404 списка показывает «Не найдено.» без названий, текста и id и без повтора", async () => {
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Секретный текст чужого черновика.",
    });
    server.listError = apiError(404, "not_found", NOT_FOUND_MESSAGE);

    renderDraftsScreen({ server });

    expect(await screen.findByText(NOT_FOUND_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain(DRAFT_TEXT_ID_1);
    expect(text).not.toContain("Секретный текст чужого черновика.");
    expect(text).not.toContain("Начало");
    expect(text).not.toContain("not_found");
  });

  it("не выводит initData в DOM и консоль", async () => {
    const marker = "drafts-init-data-marker-7f3a-do-not-leak";
    const consoleSpies = (["log", "info", "warn", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Текст для проверки." });

    renderDraftsScreen({
      server,
      telegram: fakeTelegram(marker),
    });
    expect(await screen.findByText("Текст для проверки.")).toBeInTheDocument();

    expect(document.body.textContent ?? "").not.toContain(marker);
    expect(document.documentElement.outerHTML).not.toContain(marker);
    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        expect(call.map(String).join(" ")).not.toContain(marker);
      }
    }
    const listCall = server.listCalls()[0];
    expect(listCall?.path).toBe("/api/dictation/texts");
    expect(listCall?.headers.get(INIT_DATA_HEADER)).toBe(marker);
  });
});

describe("экран «Черновики»: действия карточек и подтверждение", () => {
  it("«Записать» пишет в целевую главу с вариантом raw и обновляет кэши", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Текст в целевую главу.",
    });

    const view = renderDraftsScreen({
      server,
      setupQueryClient: seedChapterCaches,
    });
    const card = cardOf(await screen.findByText("Текст в целевую главу."));
    await user.click(within(card).getByRole("button", { name: "Записать" }));

    const confirmPath = `/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`;
    await waitFor(() => {
      expect(server.callsTo(confirmPath, "POST")).toHaveLength(1);
    });
    const call = lastCall(server, confirmPath, "POST");
    expect(JSON.parse(call.body ?? "{}")).toEqual({ variant: "raw" });
    expect(call.headers.get(IDEMPOTENCY_HEADER)).toMatch(UUID_PATTERN);
    expect(
      await screen.findByText("Текст записан в главу «Начало»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Текст в целевую главу.")).toBeNull();
    expect(server.chaptersByBook.get(DRAFT_BOOK_ID_1)?.[0]?.text).toBe(
      "Первая строка.\n\nТекст в целевую главу.",
    );

    const chapter = view.queryClient.getQueryData<ChapterTextResponse>(
      queryKeys.chapter(DRAFT_CHAPTER_ID_1),
    );
    expect(chapter?.chapter.text).toBe(
      "Первая строка.\n\nТекст в целевую главу.",
    );
    expect(chapter?.chapter.wordCount).toBe(
      countWords("Первая строка.\n\nТекст в целевую главу."),
    );
    const structure = view.queryClient.getQueryData<ChapterStructure>(
      queryKeys.structure(DRAFT_BOOK_ID_1),
    );
    expect(structure?.chapters[0]?.wordCount).toBe(chapter?.chapter.wordCount);
    expect(structure?.totalWords).toBe(chapter?.chapter.wordCount);
    expect(
      view.queryClient.getQueryData(dictationTextsListQueryKey("")),
    ).toEqual({ items: [] });
  });

  it("«Записать» на готовом черновике выбирает вариант formatted", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      formatStatus: "ready",
      rawText: "Исходный готовый.",
      formattedText: "Отформатированный готовый.",
    });

    renderDraftsScreen({ server });
    const card = cardOf(await screen.findByText("Исходный готовый."));
    await user.click(within(card).getByRole("button", { name: "Записать" }));

    const confirmPath = `/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`;
    await waitFor(() => {
      expect(server.callsTo(confirmPath, "POST")).toHaveLength(1);
    });
    expect(
      JSON.parse(lastCall(server, confirmPath, "POST").body ?? "{}"),
    ).toEqual({ variant: "formatted" });
    expect(server.chaptersByBook.get(DRAFT_BOOK_ID_1)?.[0]?.text).toBe(
      "Первая строка.\n\nОтформатированный готовый.",
    );
  });

  it("«Записать» без цели открывает шторку с выбором главы и не отправляет confirm", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Текст без цели.",
      target: null,
    });

    renderDraftsScreen({ server });
    const card = cardOf(await screen.findByText("Текст без цели."));
    expect(within(card).getByText("Цель не выбрана")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Записать" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    expect(within(dialog).getByText("Цель не выбрана")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Книга")).toBeInTheDocument();
    expect(
      server.callsTo(`/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`, "POST"),
    ).toHaveLength(0);
  });

  it("подтверждение с удалённой целью даёт draft_saved и оставляет черновик", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Текст с исчезнувшей целью.",
    });
    // Цель ещё в снимке карточки, но глава на сервере уже удалена.
    server.chaptersByBook.set(DRAFT_BOOK_ID_1, []);

    renderDraftsScreen({ server });
    const card = cardOf(await screen.findByText("Текст с исчезнувшей целью."));
    await user.click(within(card).getByRole("button", { name: "Записать" }));

    expect(await screen.findByText(DRAFT_SAVED_MESSAGE)).toBeInTheDocument();
    const updated = cardOf("Текст с исчезнувшей целью.");
    expect(within(updated).getByText("Черновик")).toBeInTheDocument();
    expect(within(updated).getByText("Цель не выбрана")).toBeInTheDocument();
    expect(server.chaptersByBook.get(DRAFT_BOOK_ID_1)).toEqual([]);
  });

  it("ошибки подтверждения 409/503/сеть показывают русский текст, сохраняют превью и повторяют с тем же ключом", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Текст для повторов.",
    });

    renderDraftsScreen({ server });
    const card = cardOf(await screen.findByText("Текст для повторов."));
    const button = within(card).getByRole("button", { name: "Записать" });
    const confirmPath = `/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`;

    server.confirmError = apiError(
      409,
      "chapter_busy",
      "Дождитесь окончания обработки.",
    );
    await user.click(button);
    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();
    const firstKey = lastCall(server, confirmPath, "POST").headers.get(
      IDEMPOTENCY_HEADER,
    );
    expect(firstKey).toMatch(UUID_PATTERN);
    expect(screen.getByText("Текст для повторов.")).toBeInTheDocument();

    server.confirmError = apiError(
      503,
      "tma_unavailable",
      "Мини-приложение недоступно.",
    );
    await user.click(button);
    expect(
      await screen.findByText("Мини-приложение недоступно."),
    ).toBeInTheDocument();
    expect(lastCall(server, confirmPath, "POST").headers.get(IDEMPOTENCY_HEADER)).toBe(
      firstKey,
    );
    expect(screen.getByText("Текст для повторов.")).toBeInTheDocument();

    server.confirmError = null;
    server.confirmFailOnce = true;
    await user.click(button);
    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(lastCall(server, confirmPath, "POST").headers.get(IDEMPOTENCY_HEADER)).toBe(
      firstKey,
    );
    expect(screen.getByText("Текст для повторов.")).toBeInTheDocument();

    await user.click(button);
    await waitFor(() => {
      expect(server.callsTo(confirmPath, "POST")).toHaveLength(4);
    });
    expect(lastCall(server, confirmPath, "POST").headers.get(IDEMPOTENCY_HEADER)).toBe(
      firstKey,
    );
    expect(
      await screen.findByText("Текст записан в главу «Начало»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Текст для повторов.")).toBeNull();
  });

  it("блокирует кнопки элемента на время запроса и не блокирует соседние", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Первый запрос." });
    server.addText({ id: DRAFT_TEXT_ID_2, rawText: "Соседний элемент." });
    const gate = deferred<void>();
    server.confirmGate = gate;

    renderDraftsScreen({ server });
    const firstCard = cardOf(await screen.findByText("Первый запрос."));
    const secondCard = cardOf("Соседний элемент.");
    const firstButton = within(firstCard).getByRole("button", {
      name: "Записать",
    });
    fireEvent.click(firstButton);
    await waitFor(() => {
      expect(
        server.callsTo(
          `/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`,
          "POST",
        ),
      ).toHaveLength(1);
    });
    // Повторное нажатие не создаёт второй запрос.
    fireEvent.click(firstButton);
    expect(
      server.callsTo(`/api/dictation/texts/${DRAFT_TEXT_ID_1}/confirm`, "POST"),
    ).toHaveLength(1);
    expect(firstButton).toBeDisabled();
    expect(
      within(firstCard).getByRole("button", { name: "Открыть" }),
    ).toBeDisabled();
    expect(
      within(secondCard).getByRole("button", { name: "Записать" }),
    ).toBeEnabled();
    expect(
      within(secondCard).getByRole("button", { name: "Открыть" }),
    ).toBeEnabled();

    gate.resolve();
    expect(
      await screen.findByText("Текст записан в главу «Начало»."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Первый запрос.")).toBeNull();
    expect(
      within(secondCard).getByRole("button", { name: "Записать" }),
    ).toBeEnabled();
  });

  it("404 чужой записи при подтверждении показывает «Не найдено.» и сохраняет остальные", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      rawText: "Первый текст.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      rawText: "Второй текст.",
    });
    server.confirmError = apiError(404, "not_found", NOT_FOUND_MESSAGE);

    renderDraftsScreen({ server });
    const firstCard = cardOf(await screen.findByText("Первый текст."));
    await user.click(
      within(firstCard).getByRole("button", { name: "Записать" }),
    );

    expect(await screen.findByText(NOT_FOUND_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText("Второй текст.")).toBeInTheDocument();
    const text = firstCard.textContent ?? "";
    expect(text).not.toContain(DRAFT_TEXT_ID_1);
    expect(text).not.toContain("Первый текст.");
  });
});

describe("экран «Черновики»: опрос статусов и счётчик в меню", () => {
  it("опрос статусов обновляет карточки и открытую шторку без перезагрузки", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({
      id: DRAFT_TEXT_ID_1,
      formatStatus: "queued",
      rawText: "Ожидает форматирования.",
    });
    server.addText({
      id: DRAFT_TEXT_ID_2,
      formatStatus: "running",
      rawText: "Форматируется сейчас.",
    });

    renderDraftsScreen({ server });
    expect(
      await screen.findByText("В очереди на форматирование"),
    ).toBeInTheDocument();
    expect(screen.getByText("Форматируется…")).toBeInTheDocument();

    const firstItem = server.items.find((item) => item.id === DRAFT_TEXT_ID_1);
    const secondItem = server.items.find((item) => item.id === DRAFT_TEXT_ID_2);
    const firstDetail = server.details.get(DRAFT_TEXT_ID_1);
    const secondDetail = server.details.get(DRAFT_TEXT_ID_2);
    if (!firstItem || !secondItem || !firstDetail || !secondDetail) {
      throw new Error("Фейковые тексты не созданы");
    }

    // Открываем шторку до обновления статусов: она должна обновиться опросом.
    await user.click(
      within(cardOf("Ожидает форматирования.")).getByRole("button", {
        name: "Открыть",
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    expect(
      within(dialog).getByText("В очереди на форматирование"),
    ).toBeInTheDocument();

    firstItem.formatStatus = "ready";
    firstItem.hasFormatted = true;
    firstDetail.formatStatus = "ready";
    firstDetail.formattedText = "Отформатированный текст.";
    secondItem.formatStatus = "failed";
    secondDetail.formatStatus = "failed";

    expect(
      await within(dialog).findByText("Готово: выберите вариант", undefined, {
        timeout: DRAFTS_POLL_INTERVAL_MS + 2_000,
      }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Ошибка форматирования", undefined, {
        timeout: DRAFTS_POLL_INTERVAL_MS + 2_000,
      }),
    ).toBeInTheDocument();
    const formattedTab = within(dialog).getByRole("tab", {
      name: "Отформатированный",
    });
    expect(formattedTab).toBeEnabled();
    await user.click(formattedTab);
    await waitFor(() => {
      expect(
        dialog.querySelector(".drafts__full-text")?.textContent,
      ).toBe("Отформатированный текст.");
    });

    const callsAfterReady = server.listCalls().length;
    expect(callsAfterReady).toBeGreaterThanOrEqual(2);
    await wait(DRAFTS_POLL_INTERVAL_MS + 200);
    expect(server.listCalls().length).toBe(callsAfterReady);
  }, 15_000);

  it("счётчик в меню обновляется после удаления черновика", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, rawText: "Первый на удаление." });
    server.addText({ id: DRAFT_TEXT_ID_2, rawText: "Второй остаётся." });

    renderDraftsRoutes({ server });
    expect(await screen.findByText("Первый на удаление.")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    let menu = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    expect(await within(menu).findByText("2")).toHaveClass(
      "binding-drawer__count",
    );
    await user.click(
      within(menu).getByRole("button", { name: "Закрыть меню" }),
    );

    await user.click(
      within(cardOf("Первый на удаление.")).getByRole("button", {
        name: "Открыть",
      }),
    );
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.click(within(sheet).getByRole("button", { name: "Удалить" }));
    await user.click(within(sheet).getByRole("button", { name: "Да" }));
    await waitFor(() => {
      expect(screen.queryByText("Первый на удаление.")).toBeNull();
    });
    expect(
      await screen.findByText("Текст удалён."),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    menu = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    await waitFor(() => {
      expect(within(menu).getByText("1")).toHaveClass(
        "binding-drawer__count",
      );
    });
    expect(
      within(menu).getByRole("link", { name: "Черновики" }),
    ).toHaveAttribute("aria-describedby");
    expect(server.callsTo(`/api/dictation/texts/${DRAFT_TEXT_ID_1}`, "DELETE")).toHaveLength(1);
  });

  it("ключ списка в кэше учитывает поиск и инвалидируется по префиксу", async () => {
    const user = userEvent.setup();
    const server = new DraftsFakeServer();
    server.addText({ id: DRAFT_TEXT_ID_1, title: "Море", rawText: "Про море." });
    const view = renderDraftsScreen({ server });
    expect(await screen.findByText("Про море.")).toBeInTheDocument();
    const input = screen.getByLabelText("Поиск по черновикам");
    fireEvent.change(input, { target: { value: "море" } });
    await waitFor(
      () => {
        expect(
          view.queryClient.getQueryData(dictationTextsListQueryKey("море")),
        ).toBeDefined();
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    expect(
      view.queryClient.getQueryData(dictationTextsListQueryKey("")),
    ).toBeDefined();

    // Удаление обновляет/инвалидирует списки по общему префиксу.
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(
      () => {
        expect(
          server.listCalls().some((call) => server.queryOf(call) === null),
        ).toBe(true);
      },
      { timeout: DRAFTS_SEARCH_DEBOUNCE_MS + 1_000 },
    );
    await user.click(
      within(cardOf("Про море.")).getByRole("button", { name: "Открыть" }),
    );
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.click(within(sheet).getByRole("button", { name: "Удалить" }));
    await user.click(within(sheet).getByRole("button", { name: "Да" }));
    await waitFor(() => {
      expect(
        view.queryClient.getQueryData<{ items: unknown[] }>(
          dictationTextsListQueryKey("море"),
        )?.items,
      ).toEqual([]);
    });
    expect(
      view.queryClient.getQueryData(dictationTextQueryKey(DRAFT_TEXT_ID_1)),
    ).toBeUndefined();
    expect(dictationTextsQueryKey).toEqual(["dictation-texts"]);
  });
});
