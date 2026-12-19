/**
 * e2e TMA (T-020): изоляция второго автора.
 *
 * Первый автор проходит путь TMA (книга, глава, текст, предложенная правка,
 * отложенный текст, экспорт в чат). Второй автор открывает ту же TMA на том же
 * сервере: он видит только свои книги, а любые поддельные id первого дают
 * одинаковый `404 not_found` («Не найдено.») на API и в интерфейсе. Данные,
 * активные выборы, правка, pending и экспорт первого не меняются.
 */
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  BooksResponse,
  ChapterStructure,
  ExportResponse,
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import { buildEditPlan } from "../../../src/domain/edit-plan.js";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
  dictateTextViaApi,
  expectApiFailure,
  expectCleanLogs,
  idempotencyHeaders,
  listDictationTexts,
  proposeEditViaApi,
  seedBookWithChapter,
  uploadAudioViaApi,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  authorProfile,
  BOB_FIRST_NAME,
  BOB_TELEGRAM_ID,
  BOB_USERNAME,
  createAuthorClient,
  initDataFor,
  openTma,
  screenMain,
  useTmaFixture,
} from "./e2e-harness";
import { fakeTelegram } from "./fakes";

const ALICE_PROFILE = authorProfile(
  ALICE_TELEGRAM_ID,
  ALICE_FIRST_NAME,
  ALICE_USERNAME,
);
const BOB_PROFILE = authorProfile(BOB_TELEGRAM_ID, BOB_FIRST_NAME, BOB_USERNAME);

const ALICE_TEXT = "Текст Анны.";
const ALICE_SHORTENED = "Текст Анны сокращён.";
const ALICE_VOICE_RAW = "голосовая расшифровка Анны";
const PENDING_RAW = "расшифровка для Анны";
const PENDING_TEXT = "Отложенный текст Анны.";

const fixture = useTmaFixture();

describe("e2e TMA: второй автор", () => {
  it("не видит и не меняет книги, главы, правки, pending и экспорт первого; поддельные id дают «Не найдено.»", async () => {
    const f = fixture();
    const user = userEvent.setup();

    // --- Данные первого автора: книга, глава, текст, правка, pending, экспорт.
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга Анны",
      "Глава Анны",
    );
    await dictateTextViaApi(f.aliceClient, ALICE_TEXT);
    f.script.plan = async (input) =>
      buildEditPlan({
        summary: "Сокращает абзац.",
        operations: [
          { type: "shorten_paragraph", paragraphIndex: 0, text: ALICE_SHORTENED },
        ],
        chapterText: input.chapterText,
      });
    const aliceEdit = await proposeEditViaApi(f.aliceClient, "Сократи абзац");
    // Не подтверждённый голосовой текст Анны: его id тоже чужой для Бориса.
    f.script.transcripts.push(ALICE_VOICE_RAW);
    const aliceVoice = await uploadAudioViaApi(f.uploader);
    expect(aliceVoice.text.rawText).toBe(ALICE_VOICE_RAW);

    // Вторая книга без глав делает активную главу отсутствующей: текстовый
    // запрос TMA первого автора уходит в pending.
    await createBookViaApi(f.aliceClient, "Книга без глав");
    f.script.formats.set(PENDING_RAW, PENDING_TEXT);
    const pending = await dictateTextViaApi(f.aliceClient, PENDING_RAW);
    expect(pending.status).toBe("pending");

    const exported = await f.aliceClient.post<ExportResponse>(
      "/api/export",
      { scope: "book", targetId: bookId, format: "markdown" },
      { headers: idempotencyHeaders() },
    );
    expect(exported.kind).toBe("sent");
    expect(f.messaging.documents).toHaveLength(1);

    const alice = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (alice === null) {
      throw new Error("e2e: автор Анны не создан");
    }
    const aliceActiveBookBefore = await f.app.repositories.books.getActiveBookId(
      alice.id,
    );
    const aliceTextBefore = (await chapterText(f.aliceClient, chapterId)).chapter
      .text;
    expect(aliceTextBefore).toBe(ALICE_TEXT);

    // --- Второй автор открывает TMA: список первого не виден.
    const bobInitData = initDataFor(BOB_TELEGRAM_ID, BOB_FIRST_NAME, BOB_USERNAME);
    const bobClient = createAuthorClient({ server: f.server }, bobInitData);
    const bobView = openTma({
      fixture: f,
      client: bobClient,
      telegram: fakeTelegram(bobInitData),
      uploader: f.createUploader(bobInitData),
    });
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();
    expect(screenMain().queryByText("Книга Анны")).toBeNull();

    // Своя книга и глава: у Бориса появляется активная цель для проверки
    // «поддельные id не переключают и не меняют мои данные».
    await user.click(screen.getByRole("button", { name: "Новая книга" }));
    const newBookDialog = await screen.findByRole("dialog", {
      name: "Новая книга",
    });
    await user.type(
      within(newBookDialog).getByLabelText("Название книги"),
      "Книга Бориса",
    );
    await user.click(
      within(newBookDialog).getByRole("button", { name: "Создать" }),
    );
    const bobBookRow = (await screenMain().findByText("Книга Бориса")).closest(
      "li",
    ) as HTMLElement;
    await user.click(
      await within(bobBookRow).findByRole("button", {
        name: /^Добавить главу/u,
      }),
    );
    const newChapterDialog = await screen.findByRole("dialog", {
      name: "Добавить главу",
    });
    await user.type(
      within(newChapterDialog).getByLabelText("Название главы"),
      "Глава Бориса",
    );
    await user.click(
      within(newChapterDialog).getByRole("button", {
        name: "Добавить главу",
      }),
    );
    await screenMain().findByText("Глава Бориса");

    const bobBooks = await bobClient.get<BooksResponse>("/api/books");
    expect(bobBooks.books.map((book) => book.title)).toEqual(["Книга Бориса"]);
    const bobBookId = bobBooks.books[0]?.id ?? "";
    const bobStructure = await bobClient.get<ChapterStructure>(
      `/api/books/${bobBookId}/chapters`,
    );
    const bobChapterId = bobStructure.activeChapterId;
    if (bobChapterId === null) {
      throw new Error("e2e: у Бориса нет активной главы");
    }

    // --- Поддельные id первого автора: одинаковый `404 not_found`.
    await expectApiFailure(
      bobClient.get(`/api/books/${bookId}/chapters`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.get(`/api/chapters/${chapterId}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.get(`/api/edits/${aliceEdit.editId}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(`/api/edits/${aliceEdit.editId}/apply`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(`/api/edits/${aliceEdit.editId}/reject`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.patch(`/api/chapters/${chapterId}`, { title: "Чужая глава" }),
      404,
      "not_found",
    );
    // Новые маршруты: переименование книги и текста, поиск по чужим данным.
    await expectApiFailure(
      bobClient.patch(`/api/books/${bookId}`, { title: "Чужая книга" }),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.patch(`/api/dictation/texts/${aliceVoice.text.id}`, {
        title: "Чужое название черновика",
      }),
      404,
      "not_found",
    );
    const bobSearch = await bobClient.get<{ items: unknown[] }>(
      `/api/dictation/texts?q=${encodeURIComponent(ALICE_VOICE_RAW)}`,
    );
    expect(bobSearch.items).toEqual([]);
    const bobSearchByName = await bobClient.get<{ items: unknown[] }>(
      `/api/dictation/texts?q=${encodeURIComponent("Книга Анны")}`,
    );
    expect(bobSearchByName.items).toEqual([]);
    await expectApiFailure(
      bobClient.post(`/api/chapters/${chapterId}/activate`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(`/api/books/${bookId}/activate`),
      404,
      "not_found",
    );
    // Удаление чужой книги/главы, несуществующего и невалидного id неотличимо
    // от остальных 404 и не меняет данные первого автора.
    await expectApiFailure(
      bobClient.delete(`/api/books/${bookId}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete(`/api/books/${randomUUID()}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete("/api/books/not-a-uuid"),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete(`/api/chapters/${chapterId}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete(`/api/chapters/${randomUUID()}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete("/api/chapters/not-a-uuid"),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(
        "/api/export",
        { scope: "book", targetId: bookId, format: "markdown" },
        { headers: idempotencyHeaders() },
      ),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(
        "/api/export",
        { scope: "chapter", targetId: chapterId, format: "docx" },
        { headers: idempotencyHeaders() },
      ),
      404,
      "not_found",
    );
    // Новые маршруты текстов и черновиков: чужой id — тот же 404 без данных.
    await expectApiFailure(
      bobClient.get(`/api/dictation/texts/${aliceVoice.text.id}`),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(
        `/api/dictation/texts/${aliceVoice.text.id}/format`,
        {},
        { headers: idempotencyHeaders() },
      ),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(
        `/api/dictation/texts/${aliceVoice.text.id}/draft`,
        {},
        { headers: idempotencyHeaders() },
      ),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.post(
        `/api/dictation/texts/${aliceVoice.text.id}/confirm`,
        { variant: "raw", chapterId: bobChapterId },
        { headers: idempotencyHeaders() },
      ),
      404,
      "not_found",
    );
    await expectApiFailure(
      bobClient.delete(`/api/dictation/texts/${aliceVoice.text.id}`),
      404,
      "not_found",
    );
    expect((await listDictationTexts(bobClient)).items).toEqual([]);

    // Pending первого автора второму не виден: у Бориса применять нечего.
    const bobPending = await bobClient.get<PendingDictationState>(
      "/api/dictation/pending",
    );
    expect(bobPending.kind).toBe("none");
    const bobApply = await bobClient.post<PendingApplyResponse>(
      "/api/dictation/pending/apply",
      { chapterId },
    );
    expect(bobApply.kind).toBe("none");

    // --- UI: старый путь книги редиректит в своё «Оглавление» без чужих книг.
    await bobView.router.navigate(`/books/${bookId}/chapters`);
    await waitFor(() => {
      expect(bobView.router.state.location.pathname).toBe(PATHS.toc);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(await screenMain().findByText("Книга Бориса")).toBeInTheDocument();
    expect(screenMain().queryByText("Книга Анны")).toBeNull();

    await bobView.router.navigate(`/chapters/${chapterId}`);
    expect(
      await screen.findByText("Глава не найдена среди ваших глав."),
    ).toBeInTheDocument();
    expect(screen.queryByText(ALICE_TEXT)).toBeNull();

    await bobView.router.navigate(PATHS.editPreview(aliceEdit.editId));
    expect(
      await screen.findByText("Правка не найдена среди ваших правок."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Сокращает абзац.")).toBeNull();

    await bobView.router.navigate(
      `/export?bookId=${bookId}&chapterId=${chapterId}`,
    );
    expect(
      await screen.findByText(
        "Не найдено. Книга или глава из ссылки недоступна — выберите цель вручную.",
      ),
    ).toBeInTheDocument();

    await bobView.router.navigate("/drafts");
    expect(
      await screen.findByText("Черновиков пока нет"),
    ).toBeInTheDocument();
    expect(screen.queryByText(ALICE_VOICE_RAW)).toBeNull();

    // --- Данные первого автора не изменились.
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      ALICE_TEXT,
    );
    expect(
      (await f.app.repositories.edits.findById(alice.id, aliceEdit.editId))
        ?.status,
    ).toBe("proposed");
    expect(
      await f.app.repositories.pendingDictations.findLatestUnconsumed(alice.id),
    ).not.toBeNull();
    expect(await f.app.repositories.books.getActiveBookId(alice.id)).toBe(
      aliceActiveBookBefore,
    );
    const aliceBooks = await f.aliceClient.get<BooksResponse>("/api/books");
    expect(aliceBooks.books.map((book) => book.title)).toEqual([
      "Книга Анны",
      "Книга без глав",
    ]);
    // Голосовой текст Анны не удалён и не подтверждён чужими запросами.
    const aliceTexts = await listDictationTexts(f.aliceClient);
    expect(aliceTexts.items.map((item) => item.id)).toEqual([
      aliceVoice.text.id,
    ]);
    expect(aliceTexts.items[0]?.preview).toBe(ALICE_VOICE_RAW);
    // Файл ушёл только в чат Анны и только один раз.
    expect(f.messaging.documents).toHaveLength(1);
    expect(f.messaging.documents[0]?.chatId).toBe(ALICE_TELEGRAM_ID);
    expect(await readdir(f.exportDir)).toEqual([]);

    // Второй автор по-прежнему работает со своей главой и своими данными.
    expect(
      (await bobClient.get<ChapterStructure>(`/api/books/${bobBookId}/chapters`))
        .activeChapterId,
    ).toBe(bobChapterId);
    expect((await chapterText(bobClient, bobChapterId)).chapter.title).toBe(
      "Глава Бориса",
    );

    // Логи сервера и сервисов не содержат данных обоих авторов и маркеров.
    const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
    for (const marker of [
      "Книга Анны",
      "Глава Анны",
      ALICE_TEXT,
      ALICE_VOICE_RAW,
      PENDING_TEXT,
      ALICE_FIRST_NAME,
      ALICE_USERNAME,
      String(ALICE_TELEGRAM_ID),
      f.aliceInitData,
      BOB_FIRST_NAME,
      BOB_USERNAME,
      String(BOB_TELEGRAM_ID),
      bobInitData,
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(logText, marker).not.toContain(marker);
    }
    expectCleanLogs(
      f,
      [
        "Книга Анны",
        "Глава Анны",
        "Книга без глав",
        "Книга Бориса",
        "Глава Бориса",
        ALICE_TEXT,
        ALICE_VOICE_RAW,
        PENDING_TEXT,
        "Чужая глава",
        "Чужая книга",
        "Чужое название черновика",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
        BOB_FIRST_NAME,
        BOB_USERNAME,
        String(BOB_TELEGRAM_ID),
      ],
      [f.aliceInitData, bobInitData],
    );
  });
});
