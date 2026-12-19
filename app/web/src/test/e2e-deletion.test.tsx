/**
 * e2e TMA (T-011): удаление книг и глав из мини-приложения.
 *
 * Сценарии идут через настоящий HTTP API на `pg-mem`, боевые экраны
 * `web/src/routes.tsx` и фейковые ASR/LLM/Telegram/медиа. Проверяются
 * инлайн-подтверждение «Удалить?»/«Да»/«Отмена», `204` без тела, обновление
 * списка/структуры и кэшей, удаление активной книги/главы и пустые состояния,
 * повторное удаление и чужой id (`404` → «Не найдено.»), `503`/сетевая ошибка
 * без потери данных, а также диктовка и «Черновики» после удаления.
 *
 * `fetch` для сценариев — loopback этого процесса; обёртка записывает метод,
 * путь и статус, чтобы проверить `204` и отсутствие запросов к удалённому id.
 * Сети наружу, токенов и `.env` нет.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  BooksResponse,
  ChapterStructure,
} from "@contracts";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
} from "../../../test/helpers/init-data.js";
import { ApiClient } from "../api/client";
import { dictationTextsQueryKey } from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
  createChapterViaApi,
  listDictationTexts,
  seedBookWithChapter,
  PROMPT_LOG_MARKERS,
  uploadAudioViaApi,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  BOB_FIRST_NAME,
  BOB_TELEGRAM_ID,
  BOB_USERNAME,
  createAuthorClient,
  createLoopbackFetch,
  initDataFor,
  openTma,
  screenMain,
  useTmaFixture,
  type TmaE2EFixture,
} from "./e2e-harness";
import { fakeTelegram } from "./fakes";

const BOOK_TITLE = "Книга для удаления";
const OTHER_BOOK_TITLE = "Остающаяся книга";
const CHAPTER_TITLE = "Удаляемая глава";
const OTHER_CHAPTER_TITLE = "Остающаяся глава";
const VOICE_RAW = "Голосовая расшифровка для удаляемой главы.";
const DICTATION_TEXT = "Новая диктовка после удаления.";
const DICTATION_FORMATTED = "Отформатированная диктовка после удаления.";

const fixture = useTmaFixture();

interface ObservedRequest {
  method: string;
  path: string;
  status: number;
}

interface ObservedClientOptions {
  /** Ответ-заглушка вместо реального запроса; может бросить сетевую ошибку. */
  override?: (request: { method: string; path: string }) => Response | undefined;
  /** Подмена пути перед отправкой: имитирует устаревший/чужой id в клиенте. */
  rewritePath?: (request: { method: string; path: string }) => string;
}

function syntheticError(status: number, code: string, message: string): Response {
  const body = JSON.stringify({ error: { code, message } });
  return {
    ok: false,
    status,
    text: async () => body,
    json: async () => ({ error: { code, message } }),
  } as Response;
}

/**
 * Клиент TMA с записью запросов. `override` и `rewritePath` нужны только для
 * ошибок `503`/сети и чужого id: обычные сценарии идут в настоящий сервер.
 */
function createObservedClient(
  f: TmaE2EFixture,
  initData: string,
  options: ObservedClientOptions = {},
): { client: ApiClient; requests: ObservedRequest[] } {
  const loopback = createLoopbackFetch(TEST_PUBLIC_URL);
  const requests: ObservedRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new Error("e2e: ожидается строковый URL запроса");
    }
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const originalPath = `${url.pathname}${url.search}`;
    const entry: ObservedRequest = { method, path: originalPath, status: 0 };
    requests.push(entry);

    const overridden = options.override?.({ method, path: originalPath });
    if (overridden !== undefined) {
      entry.status = overridden.status;
      return overridden;
    }

    const path = options.rewritePath?.({ method, path: originalPath }) ?? originalPath;
    entry.path = path;
    const response = await loopback(`${f.server.baseUrl}${path}`, init);
    entry.status = response.status;
    return response;
  }) as typeof fetch;

  return {
    client: new ApiClient({
      baseUrl: f.server.baseUrl,
      getInitData: () => initData,
      fetchImpl,
    }),
    requests,
  };
}

function rowOf(title: string): HTMLElement {
  const rows = screen
    .getAllByText(title)
    .map((node) => node.closest("li"))
    .filter((row): row is HTMLLIElement => row !== null);
  if (rows.length === 0) {
    throw new Error(`e2e: не найдена строка «${title}»`);
  }
  return rows[0]!;
}

function deleteRequests(requests: readonly ObservedRequest[]): ObservedRequest[] {
  return requests.filter((entry) => entry.method === "DELETE");
}

function expectCleanLogs(
  f: TmaE2EFixture,
  markers: readonly string[],
  initDataValues: readonly string[] = [f.aliceInitData],
): void {
  const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
  for (const marker of [
    ...markers,
    ...PROMPT_LOG_MARKERS,
    TEST_BOT_TOKEN,
    "ownerId",
    "initData",
    "telegram_id",
    "telegramId",
    ALICE_FIRST_NAME,
    ALICE_USERNAME,
    String(ALICE_TELEGRAM_ID),
    ...initDataValues,
  ]) {
    expect(logText, marker).not.toContain(marker);
  }
}

describe("e2e TMA: удаление книги", () => {
  it("инлайн-подтверждение, 204, обновление списка и кэшей, активная книга и пустое состояние", async () => {
    const f = fixture();
    const user = userEvent.setup();
    await createBookViaApi(f.aliceClient, OTHER_BOOK_TITLE);
    const target = await createBookViaApi(f.aliceClient, BOOK_TITLE);
    const { client, requests } = createObservedClient(f, f.aliceInitData);
    const view = openTma({ fixture: f, client, initialEntries: [PATHS.books] });

    expect(await screenMain().findByText(BOOK_TITLE)).toBeInTheDocument();
    expect(await screenMain().findByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    expect(within(rowOf(BOOK_TITLE)).getByText("Активная")).toBeInTheDocument();
    view.queryClient.setQueryData(queryKeys.structure(target.id), {
      book: { id: target.id, title: BOOK_TITLE, isActive: true },
      activeChapterId: null,
      chapters: [],
      totalWords: 0,
    });
    view.queryClient.setQueryData(dictationTextsQueryKey, { items: [] });

    // «Отмена» закрывает подтверждение и не отправляет DELETE.
    await user.click(
      within(rowOf(OTHER_BOOK_TITLE)).getByRole("button", {
        name: `Удалить книгу «${OTHER_BOOK_TITLE}»`,
      }),
    );
    const otherRow = rowOf(OTHER_BOOK_TITLE);
    expect(within(otherRow).getByText("Удалить?")).toBeInTheDocument();
    expect(within(otherRow).getByRole("button", { name: "Да" })).toBeInTheDocument();
    expect(
      within(otherRow).getByRole("button", { name: "Отмена" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(within(otherRow).getByRole("button", { name: "Отмена" }));
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(deleteRequests(requests)).toEqual([]);

    // Удаление активной книги по «Да»: 204 без тела, список перечитан.
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", {
        name: `Удалить книгу «${BOOK_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screenMain().queryByText(BOOK_TITLE)).toBeNull();
    });
    expect(deleteRequests(requests)).toEqual([
      { method: "DELETE", path: `/api/books/${target.id}`, status: 204 },
    ]);
    // Активной книги больше нет, остальные книги не потеряны.
    expect(screenMain().getByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    const remaining = rowOf(OTHER_BOOK_TITLE);
    expect(within(remaining).queryByText("Активная")).toBeNull();
    expect(
      within(remaining).getByRole("button", { name: /^Выбрать/u }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        view.queryClient.getQueryState(dictationTextsQueryKey)?.isInvalidated,
      ).toBe(true);
    });
    expect(view.queryClient.getQueryData(queryKeys.structure(target.id))).toBeUndefined();
    expect(
      requests.some(
        (entry) =>
          entry.method === "GET" && entry.path === "/api/books" && entry.status === 200,
      ),
    ).toBe(true);
    const deleteIndex = requests.findIndex((entry) => entry.method === "DELETE");
    expect(
      requests.slice(deleteIndex + 1).some((entry) => entry.path.includes(target.id)),
    ).toBe(false);

    // Удаление последней книги показывает пустое состояние.
    await user.click(
      within(rowOf(OTHER_BOOK_TITLE)).getByRole("button", {
        name: `Удалить книгу «${OTHER_BOOK_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(OTHER_BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(screenMain().queryByText(OTHER_BOOK_TITLE)).toBeNull();
    expect((await f.aliceClient.get<BooksResponse>("/api/books")).books).toEqual([]);

    expectCleanLogs(f, [BOOK_TITLE, OTHER_BOOK_TITLE]);
  });

  it("503 и сетевая ошибка оставляют книгу и остальные данные, повтор удаляет", async () => {
    const f = fixture();
    const user = userEvent.setup();
    await createBookViaApi(f.aliceClient, OTHER_BOOK_TITLE);
    const target = await createBookViaApi(f.aliceClient, BOOK_TITLE);
    let failure: "503" | "network" | null = "503";
    const { client, requests } = createObservedClient(f, f.aliceInitData, {
      override: ({ method }) => {
        if (method !== "DELETE") {
          return undefined;
        }
        if (failure === "503") {
          return syntheticError(
            503,
            "tma_unavailable",
            "Мини-приложение недоступно.",
          );
        }
        if (failure === "network") {
          throw new TypeError("Failed to fetch");
        }
        return undefined;
      },
    });
    openTma({ fixture: f, client, initialEntries: [PATHS.books] });
    expect(await screenMain().findByText(BOOK_TITLE)).toBeInTheDocument();
    expect(await screenMain().findByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", {
        name: `Удалить книгу «${BOOK_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Мини-приложение недоступно.")).toBeInTheDocument();
    expect(screenMain().getByText(BOOK_TITLE)).toBeInTheDocument();
    expect(screenMain().getByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    expect(within(rowOf(BOOK_TITLE)).getByText("Удалить?")).toBeInTheDocument();
    expect((await f.aliceClient.get<BooksResponse>("/api/books")).books).toHaveLength(2);

    failure = "network";
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screenMain().getByText(BOOK_TITLE)).toBeInTheDocument();
    expect(screenMain().getByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    expect(within(rowOf(BOOK_TITLE)).getByText("Удалить?")).toBeInTheDocument();

    failure = null;
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screenMain().queryByText(BOOK_TITLE)).toBeNull();
    });
    expect(screenMain().getByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    expect(deleteRequests(requests)).toEqual([
      { method: "DELETE", path: `/api/books/${target.id}`, status: 503 },
      { method: "DELETE", path: `/api/books/${target.id}`, status: 0 },
      { method: "DELETE", path: `/api/books/${target.id}`, status: 204 },
    ]);
    expectCleanLogs(f, [BOOK_TITLE, OTHER_BOOK_TITLE]);
  });

  it("повторное удаление книги и чужой id дают «Не найдено.» без потери данных", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const survivor = await createBookViaApi(f.aliceClient, OTHER_BOOK_TITLE);
    const stale = await createBookViaApi(f.aliceClient, BOOK_TITLE);
    const { client, requests } = createObservedClient(f, f.aliceInitData);
    const view = openTma({ fixture: f, client, initialEntries: [PATHS.books] });
    expect(await screenMain().findByText(BOOK_TITLE)).toBeInTheDocument();
    expect(await screenMain().findByText(OTHER_BOOK_TITLE)).toBeInTheDocument();

    // Книгу уже удалили в другой сессии: UI получает 404 и показывает «Не найдено.».
    await f.aliceClient.delete(`/api/books/${stale.id}`);
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", {
        name: `Удалить книгу «${BOOK_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(BOOK_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screenMain().queryByText(BOOK_TITLE)).toBeNull();
    });
    expect(screenMain().getByText(OTHER_BOOK_TITLE)).toBeInTheDocument();
    expect(screen.queryByText("Удалить?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(deleteRequests(requests)).toEqual([
      { method: "DELETE", path: `/api/books/${stale.id}`, status: 404 },
    ]);
    expect(
      requests.some(
        (entry) =>
          entry.method === "GET" && entry.path === "/api/books" && entry.status === 200,
      ),
    ).toBe(true);
    expect(
      (await f.aliceClient.get<BooksResponse>("/api/books")).books.map((book) => book.id),
    ).toEqual([survivor.id]);

    // Чужой id: сервер отвечает 404 и не удаляет книгу второго автора, а
    // список Бориса после обновления остаётся на месте.
    const aliceBook = await createBookViaApi(f.aliceClient, "Книга Анны");
    const bobInitData = initDataFor(BOB_TELEGRAM_ID, BOB_FIRST_NAME, BOB_USERNAME);
    const bobClient = createAuthorClient({ server: f.server }, bobInitData);
    const bobBook = await createBookViaApi(bobClient, "Книга Бориса");
    const bobObserved = createObservedClient(f, bobInitData, {
      rewritePath: ({ method, path }) =>
        method === "DELETE" && path === `/api/books/${bobBook.id}`
          ? `/api/books/${aliceBook.id}`
          : path,
    });
    view.unmount();
    openTma({
      fixture: f,
      client: bobObserved.client,
      telegram: fakeTelegram(bobInitData),
      initialEntries: [PATHS.books],
    });
    expect(await screenMain().findByText("Книга Бориса")).toBeInTheDocument();
    await user.click(
      within(rowOf("Книга Бориса")).getByRole("button", {
        name: "Удалить книгу «Книга Бориса»",
      }),
    );
    await user.click(
      within(rowOf("Книга Бориса")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Удалить?")).toBeNull();
    });
    await waitFor(() => {
      expect(screenMain().getByText("Книга Бориса")).toBeInTheDocument();
    });
    expect(deleteRequests(bobObserved.requests)).toEqual([
      { method: "DELETE", path: `/api/books/${aliceBook.id}`, status: 404 },
    ]);
    expect(
      (await f.aliceClient.get<BooksResponse>("/api/books")).books.some(
        (book) => book.id === aliceBook.id && book.title === "Книга Анны",
      ),
    ).toBe(true);
    expectCleanLogs(
      f,
      [BOOK_TITLE, OTHER_BOOK_TITLE, "Книга Анны", "Книга Бориса"],
      [f.aliceInitData, bobInitData],
    );
  });
});

describe("e2e TMA: удаление главы", () => {
  it("удаляет активную главу: 204, перенумерация, сброс активной, кэши и пустое состояние", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      BOOK_TITLE,
      CHAPTER_TITLE,
    );
    const structure = await createChapterViaApi(
      f.aliceClient,
      bookId,
      OTHER_CHAPTER_TITLE,
    );
    const remainingChapterId = structure.chapters[1]?.id ?? "";
    if (remainingChapterId === "") {
      throw new Error("e2e: вторая глава не создана");
    }
    // Активной снова делаем первую главу — удалим именно активную.
    await f.aliceClient.post(`/api/chapters/${chapterId}/activate`);
    const { client, requests } = createObservedClient(f, f.aliceInitData);
    const view = openTma({
      fixture: f,
      client,
      initialEntries: [PATHS.chapters(bookId)],
    });
    expect(await screen.findByText(CHAPTER_TITLE)).toBeInTheDocument();
    expect(await screen.findByText(OTHER_CHAPTER_TITLE)).toBeInTheDocument();
    expect(
      within(rowOf(CHAPTER_TITLE)).getByText("Активная"),
    ).toBeInTheDocument();
    view.queryClient.setQueryData(queryKeys.chapter(chapterId), { chapter: {} });
    view.queryClient.setQueryData(dictationTextsQueryKey, { items: [] });

    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", {
        name: `Удалить главу «${CHAPTER_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screen.queryByText(CHAPTER_TITLE)).toBeNull();
    });
    expect(deleteRequests(requests)).toEqual([
      { method: "DELETE", path: `/api/chapters/${chapterId}`, status: 204 },
    ]);
    const remaining = rowOf(OTHER_CHAPTER_TITLE);
    expect(within(remaining).getByText("Позиция 1 · 0 слов")).toBeInTheDocument();
    expect(within(remaining).queryByText("Активная")).toBeNull();
    expect(
      within(remaining).getByRole("button", { name: /Сделать активной/u }),
    ).toBeInTheDocument();
    expect(screen.getByText("Глав: 1 · Всего: 0 слов")).toBeInTheDocument();
    expect(view.queryClient.getQueryData(queryKeys.chapter(chapterId))).toBeUndefined();
    await waitFor(() => {
      expect(
        view.queryClient.getQueryState(queryKeys.structure(bookId))?.data,
      ).toMatchObject({
        activeChapterId: null,
        chapters: [
          expect.objectContaining({
            id: remainingChapterId,
            position: 0,
            title: OTHER_CHAPTER_TITLE,
          }),
        ],
      });
      expect(
        view.queryClient.getQueryState(dictationTextsQueryKey)?.isInvalidated,
      ).toBe(true);
    });
    const deleteIndex = requests.findIndex((entry) => entry.method === "DELETE");
    expect(
      requests.slice(deleteIndex + 1).some((entry) => entry.path.includes(chapterId)),
    ).toBe(false);
    expect(
      requests
        .slice(deleteIndex + 1)
        .some(
          (entry) =>
            entry.method === "GET" &&
            entry.path === "/api/books" &&
            entry.status === 200,
        ),
    ).toBe(true);

    // Удаление последней главы показывает пустое состояние книги.
    await user.click(
      within(rowOf(OTHER_CHAPTER_TITLE)).getByRole("button", {
        name: `Удалить главу «${OTHER_CHAPTER_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(OTHER_CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(
      (
        await f.aliceClient.get<ChapterStructure>(
          `/api/books/${bookId}/chapters`,
        )
      ).chapters,
    ).toEqual([]);
    expectCleanLogs(f, [BOOK_TITLE, CHAPTER_TITLE, OTHER_CHAPTER_TITLE]);
  });

  it("503 и сетевая ошибка при удалении главы оставляют структуру, повтор удаляет", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      BOOK_TITLE,
      CHAPTER_TITLE,
    );
    let failure: "503" | "network" | null = "503";
    const { client, requests } = createObservedClient(f, f.aliceInitData, {
      override: ({ method }) => {
        if (method !== "DELETE") {
          return undefined;
        }
        if (failure === "503") {
          return syntheticError(
            503,
            "tma_unavailable",
            "Мини-приложение недоступно.",
          );
        }
        if (failure === "network") {
          throw new TypeError("Failed to fetch");
        }
        return undefined;
      },
    });
    openTma({ fixture: f, client, initialEntries: [PATHS.chapters(bookId)] });
    expect(await screen.findByText(CHAPTER_TITLE)).toBeInTheDocument();
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", {
        name: `Удалить главу «${CHAPTER_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Мини-приложение недоступно.")).toBeInTheDocument();
    expect(screen.getByText(CHAPTER_TITLE)).toBeInTheDocument();
    expect(within(rowOf(CHAPTER_TITLE)).getByText("Удалить?")).toBeInTheDocument();
    expect(
      (await f.aliceClient.get<ChapterStructure>(`/api/books/${bookId}/chapters`))
        .chapters,
    ).toHaveLength(1);

    failure = "network";
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(
      await screen.findByText("Нет соединения с сервером. Проверьте сеть."),
    ).toBeInTheDocument();
    expect(screen.getByText(CHAPTER_TITLE)).toBeInTheDocument();
    expect(within(rowOf(CHAPTER_TITLE)).getByText("Удалить?")).toBeInTheDocument();

    failure = null;
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Добавьте первую главу")).toBeInTheDocument();
    expect(deleteRequests(requests)).toEqual([
      { method: "DELETE", path: `/api/chapters/${chapterId}`, status: 503 },
      { method: "DELETE", path: `/api/chapters/${chapterId}`, status: 0 },
      { method: "DELETE", path: `/api/chapters/${chapterId}`, status: 204 },
    ]);
    expectCleanLogs(f, [BOOK_TITLE, CHAPTER_TITLE]);
  });

  it("чужой id главы из UI даёт «Не найдено.» и не меняет данные второго автора", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const alice = await seedBookWithChapter(
      f.aliceClient,
      "Книга Анны",
      "Глава Анны",
    );
    const bobInitData = initDataFor(BOB_TELEGRAM_ID, BOB_FIRST_NAME, BOB_USERNAME);
    const bobClient = createAuthorClient({ server: f.server }, bobInitData);
    const bobBook = await createBookViaApi(bobClient, "Книга Бориса");
    const bobStructure = await createChapterViaApi(
      bobClient,
      bobBook.id,
      "Глава Бориса",
    );
    const bobChapterId = bobStructure.chapters[0]?.id ?? "";
    if (bobChapterId === "") {
      throw new Error("e2e: глава Бориса не создана");
    }
    const bobObserved = createObservedClient(f, bobInitData, {
      rewritePath: ({ method, path }) =>
        method === "DELETE" && path === `/api/chapters/${bobChapterId}`
          ? `/api/chapters/${alice.chapterId}`
          : path,
    });
    openTma({
      fixture: f,
      client: bobObserved.client,
      telegram: fakeTelegram(bobInitData),
      initialEntries: [PATHS.chapters(bobBook.id)],
    });
    expect(await screen.findByText("Глава Бориса")).toBeInTheDocument();
    await user.click(
      within(rowOf("Глава Бориса")).getByRole("button", {
        name: "Удалить главу «Глава Бориса»",
      }),
    );
    await user.click(
      within(rowOf("Глава Бориса")).getByRole("button", { name: "Да" }),
    );
    expect(await screen.findByText("Не найдено.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Удалить?")).toBeNull();
    });
    expect(screen.getByText("Глава Бориса")).toBeInTheDocument();
    expect(deleteRequests(bobObserved.requests)).toEqual([
      { method: "DELETE", path: `/api/chapters/${alice.chapterId}`, status: 404 },
    ]);
    expect((await chapterText(f.aliceClient, alice.chapterId)).chapter.title).toBe(
      "Глава Анны",
    );
    expect(
      (
        await bobClient.get<ChapterStructure>(
          `/api/books/${bobBook.id}/chapters`,
        )
      ).chapters.map((chapter) => chapter.title),
    ).toEqual(["Глава Бориса"]);
    expectCleanLogs(
      f,
      ["Книга Анны", "Глава Анны", "Книга Бориса", "Глава Бориса"],
      [f.aliceInitData, bobInitData],
    );
  });

  it("диктовка и «Черновики» работают после удаления главы, запросов к удалённому id нет", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      BOOK_TITLE,
      CHAPTER_TITLE,
    );
    const structure = await createChapterViaApi(
      f.aliceClient,
      bookId,
      OTHER_CHAPTER_TITLE,
    );
    const remainingChapterId = structure.chapters[1]?.id ?? "";
    if (remainingChapterId === "") {
      throw new Error("e2e: остающаяся глава не создана");
    }
    await f.aliceClient.post(`/api/chapters/${chapterId}/activate`);
    f.script.transcripts.push(VOICE_RAW);
    const uploaded = await uploadAudioViaApi(f.uploader);
    expect(uploaded.status).toBe("recognized");
    expect(uploaded.text.target?.chapterId).toBe(chapterId);

    const { client, requests } = createObservedClient(f, f.aliceInitData);
    const view = openTma({
      fixture: f,
      client,
      initialEntries: [PATHS.chapters(bookId)],
    });
    expect(await screen.findByText(CHAPTER_TITLE)).toBeInTheDocument();
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", {
        name: `Удалить главу «${CHAPTER_TITLE}»`,
      }),
    );
    await user.click(
      within(rowOf(CHAPTER_TITLE)).getByRole("button", { name: "Да" }),
    );
    await waitFor(() => {
      expect(screen.queryByText(CHAPTER_TITLE)).toBeNull();
    });
    const deleteIndex = requests.findIndex((entry) => entry.method === "DELETE");
    expect(requests[deleteIndex]).toMatchObject({
      method: "DELETE",
      path: `/api/chapters/${chapterId}`,
      status: 204,
    });
    const afterDelete = await listDictationTexts(f.aliceClient);
    expect(afterDelete.items.map((item) => item.id)).toEqual([uploaded.text.id]);
    expect(afterDelete.items[0]?.target).toBeNull();

    // «Черновики» после удаления: запись сохранилась, цель сброшена, запись
    // можно дописать в оставшуюся главу.
    await view.router.navigate(PATHS.drafts);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const preview = await screen.findByText(VOICE_RAW);
    const card = preview.closest("article") as HTMLElement;
    expect(within(card).getByText("Цель не выбрана")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Открыть" }));
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.selectOptions(
      await within(sheet).findByLabelText("Книга"),
      bookId,
    );
    await user.selectOptions(
      await within(sheet).findByLabelText("Глава"),
      remainingChapterId,
    );
    await user.click(
      within(sheet).getByRole("button", { name: "Записать в главу" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(VOICE_RAW)).toBeNull();
    });
    expect(await screen.findByText("Черновиков пока нет")).toBeInTheDocument();
    expect(
      (await chapterText(f.aliceClient, remainingChapterId)).chapter.text,
    ).toBe(VOICE_RAW);

    // Диктовка в оставшуюся главу после удаления тоже работает.
    f.script.formats.set(DICTATION_TEXT, DICTATION_FORMATTED);
    await f.aliceClient.post(`/api/books/${bookId}/activate`);
    await f.aliceClient.post(`/api/chapters/${remainingChapterId}/activate`);
    await view.queryClient.invalidateQueries({ queryKey: queryKeys.session });
    await view.queryClient.invalidateQueries({
      queryKey: queryKeys.structure(bookId),
    });
    await view.router.navigate(PATHS.dictation);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(new RegExp(`Глава: ${OTHER_CHAPTER_TITLE}`, "u")),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("tab", { name: "Текст" }));
    await user.type(screen.getByLabelText("Текст диктовки"), DICTATION_TEXT);
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await waitFor(() => {
      expect(screen.getAllByText(DICTATION_FORMATTED).length).toBeGreaterThan(0);
    });
    await waitFor(async () => {
      expect(
        (await chapterText(f.aliceClient, remainingChapterId)).chapter.text,
      ).toBe(`${VOICE_RAW}\n\n${DICTATION_FORMATTED}`);
    });

    // После удаления — ни одного запроса к удалённой главе.
    expect(requests[deleteIndex]?.path).toBe(`/api/chapters/${chapterId}`);
    expect(
      requests.slice(deleteIndex + 1).some((entry) => entry.path.includes(chapterId)),
    ).toBe(false);
    expectCleanLogs(f, [
      BOOK_TITLE,
      CHAPTER_TITLE,
      OTHER_CHAPTER_TITLE,
      VOICE_RAW,
      DICTATION_TEXT,
      DICTATION_FORMATTED,
    ]);
  });
});
