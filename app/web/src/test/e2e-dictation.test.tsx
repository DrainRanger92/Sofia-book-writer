/**
 * e2e TMA (T-020, 007/T-005): диктовка в мини-приложении.
 *
 * Проверяется сквозной путь голоса и текста через настоящий HTTP API: фейковая
 * запись уходит в `/api/dictation/audio` и возвращает только ASR-текст без
 * изменения главы, подтверждение «Записать в главу» пишет выбранный вариант,
 * текст — в `/api/dictation/text`; повтор с тем же `Idempotency-Key` не
 * добавляет текст и не создаёт второй прогон, а отложенная расшифровка из
 * голосового бота применяется в TMA один раз после выбора главы.
 */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { PlanningError } from "../../../src/domain/errors.js";
import { pendingSavedText, PENDING_OPEN_TMA } from "../../../src/adapters/telegram/texts.js";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
  dictateTextViaApi,
  occurrences,
  seedBookWithChapter,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  authorProfile,
  lastBotText,
  openTma,
  useTmaFixture,
  voiceEvent,
} from "./e2e-harness";

const PENDING_RAW = "сырая расшифровка из бота";
const PENDING_TEXT = "Текст из голосового бота.";
const PENDING_WORDS = PENDING_TEXT.trim().split(/\s+/u).length;

const ALICE_PROFILE = authorProfile(
  ALICE_TELEGRAM_ID,
  ALICE_FIRST_NAME,
  ALICE_USERNAME,
);

const fixture = useTmaFixture();

async function countRuns(authorId: string): Promise<number> {
  const result = await fixture().app.database.pool.query<{ n: number }>(
    "select count(*)::int as n from dictation_runs where author_id = $1",
    [authorId],
  );
  return result.rows[0]?.n ?? 0;
}

/** Подменяет форматирование LLM у выбранных сырых текстов на `quota-exhausted`. */
function failFormattingWithQuota(
  f: ReturnType<typeof fixture>,
  rawTexts: readonly string[],
): void {
  const quota = new Set(rawTexts);
  const original = f.llm.formatTranscript.bind(f.llm);
  f.llm.formatTranscript = async (rawText) => {
    if (quota.has(rawText)) {
      throw new PlanningError("quota-exhausted");
    }
    return original(rawText);
  };
}

describe("e2e TMA: диктовка голосом и текстом", () => {
  it("голосовое в боте без активной главы сохраняется в pending и применяется в TMA один раз", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга первая",
      "Глава первая",
    );
    // Вторая книга без глав становится активной: активной главы у автора нет,
    // поэтому голосовое бота уходит в `pending_dictations` (как в проде).
    const emptyBook = await createBookViaApi(f.aliceClient, "Книга без глав");
    expect(emptyBook.isActive).toBe(true);

    f.script.transcripts.push(PENDING_RAW);
    f.script.formats.set(PENDING_RAW, PENDING_TEXT);
    await f.bot.handle(
      voiceEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, 45, "voice-pending-1"),
    );
    expect(lastBotText(f.messaging)).toContain(pendingSavedText(PENDING_WORDS, 60));
    expect(lastBotText(f.messaging)).toContain(PENDING_OPEN_TMA);

    const author = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (author === null) {
      throw new Error("e2e: автор не создан");
    }
    expect(
      await f.app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).not.toBeNull();

    // TMA открывает диктовку главы первой книги: экран сам делает активной
    // книгу и главу, а отложенный текст показывает с выбором главы.
    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.dictate(chapterId)],
    });
    expect(
      await screen.findByRole("heading", { name: "Есть отложенный текст" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Глава" })).toHaveValue(
      chapterId,
    );

    await user.click(screen.getByRole("button", { name: "Применить текст" }));
    expect(
      await screen.findByText("Текст добавлен в главу «Глава первая»."),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      PENDING_TEXT,
    );

    // Применение однократное: pending закрыт, повторный вызов ничего не меняет.
    const pendingState = await f.aliceClient.get<PendingDictationState>(
      "/api/dictation/pending",
    );
    expect(pendingState.kind).toBe("none");
    const again = await f.aliceClient.post<PendingApplyResponse>(
      "/api/dictation/pending/apply",
      { chapterId },
    );
    expect(again.kind).toBe("none");
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      PENDING_TEXT,
    );

    // Диктовка из TMA активировала первую книгу, а не пустую вторую.
    const books = await f.aliceClient.get<{
      books: { id: string; isActive: boolean }[];
    }>("/api/books");
    expect(books.books.find((book) => book.id === bookId)?.isActive).toBe(true);
    expect(books.books.find((book) => book.id === emptyBook.id)?.isActive).toBe(
      false,
    );
    expect(view.router.state.location.pathname).toBe(PATHS.dictate(chapterId));

    // Аудио бота сохранено один раз: ASR вызван ровно на одно голосовое.
    expect(f.asr.calls).toHaveLength(1);
    expect(f.uploader.requests).toHaveLength(0);
  });

  it("текст из TMA и повтор с тем же Idempotency-Key не дублируют текст и прогоны", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга вторая",
      "Глава вторая",
    );
    const author = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (author === null) {
      throw new Error("e2e: автор не создан");
    }

    openTma({ fixture: f, initialEntries: [PATHS.dictate(chapterId)] });
    await screen.findByRole("heading", { name: "Диктовка" });
    await screen.findByText(/Глава: Глава вторая/u);

    // Текстовая диктовка руками автора через экран TMA.
    const uiRaw = "Текст из TMA";
    const uiText = "Текст из TMA.";
    f.script.formats.set(uiRaw, uiText);
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    await user.type(screen.getByLabelText("Текст диктовки"), uiRaw);
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await waitFor(() => {
      expect(screen.getByText(uiText)).toBeInTheDocument();
    });
    await waitFor(async () => {
      expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
        uiText,
      );
    });

    // Повтор запроса с тем же ключом возвращает сохранённый ответ и не
    // добавляет текст второй раз.
    const repeated = "Повтор по ключу";
    const key = "3f0f3e2c-6f0b-4f0a-9d3e-2b6a9f0d1111";
    const first = await dictateTextViaApi(f.aliceClient, repeated, key);
    const runsAfterFirst = await countRuns(author.id);
    const second = await dictateTextViaApi(f.aliceClient, repeated, key);

    expect(first.status).toBe("ok");
    expect(second).toEqual(first);
    expect(second.chapter?.text).toBe(first.chapter?.text);
    expect(await countRuns(author.id)).toBe(runsAfterFirst);

    const text = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(occurrences(text, repeated)).toBe(1);
    expect(occurrences(text, uiText)).toBe(1);
    expect(text).toBe(`${uiText}\n\n${repeated}`);
    // Аудио в этом сценарии не отправлялось: только текст и pending бота нет.
    expect(f.uploader.requests).toHaveLength(0);
    expect(await f.app.repositories.pendingDictations.findLatestUnconsumed(author.id)).toBeNull();
  });

  it("голос TMA не пишет в главу и не вызывает LLM, а текст при квоте сохраняется с 200 и не дублируется", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга квоты",
      "Глава квоты",
    );
    const author = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (author === null) {
      throw new Error("e2e: автор не создан");
    }
    const rawVoice = "сырая расшифровка голоса";
    const rawText = "сырой текст диктовки";
    f.script.transcripts.push(rawVoice);
    failFormattingWithQuota(f, [rawVoice, rawText]);

    openTma({ fixture: f, initialEntries: [PATHS.dictate(chapterId)] });
    await screen.findByRole("heading", { name: "Диктовка" });
    await screen.findByText(/Глава: Глава квоты/u);
    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(await screen.findByRole("button", { name: "Остановить" }));

    // Голос TMA — только ASR: текст сохранён как не подтверждённый, квота LLM
    // не влияет (LLM не вызывался), глава осталась пустой.
    expect(
      await screen.findByRole("heading", { name: "Распознанный текст" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(rawVoice)).toBeInTheDocument();
    expect(screen.queryByText(DICTATION_QUOTA_NOTICE)).toBeNull();
    expect(screen.queryByText("Текст в главе «Глава квоты»")).toBeNull();
    expect(screen.queryByText("Не удалось отправить диктовку")).toBeNull();
    expect(
      await screen.findByRole("button", { name: "Начать запись" }),
    ).toBeEnabled();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe("");
    expect(f.llm.formatted).not.toContain(rawVoice);
    const runRows = await f.app.database.pool.query<{ status: string }>(
      "select status from dictation_runs where author_id = $1",
      [author.id],
    );
    expect(runRows.rows.map((row) => row.status)).toEqual(["recognized"]);
    expect(
      await f.app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).toBeNull();

    // Только явное подтверждение «Записать в главу» переносит сырой текст.
    await user.click(screen.getByRole("button", { name: "Записать в главу" }));
    expect(
      await screen.findByText("Текст в главе «Глава квоты»"),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      rawVoice,
    );

    // Текст при квоте — 200 с `formatted:false`; повтор с тем же ключом
    // возвращает сохранённый ответ и не добавляет текст второй раз.
    const key = "4b1f0d3c-5d7e-4f6a-8b9c-0d1e2f3a4b5c";
    const first = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(first).toMatchObject({
      status: "ok",
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
    });
    expect(first.chapter?.text).toBe(`${rawVoice}\n\n${rawText}`);
    const runsAfterFirst = await countRuns(author.id);
    const second = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(second).toEqual(first);
    expect(await countRuns(author.id)).toBe(runsAfterFirst);
    const finalText = (await chapterText(f.aliceClient, chapterId)).chapter
      .text;
    expect(finalText).toBe(`${rawVoice}\n\n${rawText}`);
    expect(occurrences(finalText, rawText)).toBe(1);
  });

  it("квота LLM без активной главы: pending с TTL и предупреждением применяется в TMA", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга ожидания",
      "Глава ожидания",
    );
    // Активной становится пустая книга: активной главы нет, текст уходит в pending.
    await createBookViaApi(f.aliceClient, "Книга без глав");
    const rawText = "сырой отложенный текст";
    failFormattingWithQuota(f, [rawText]);
    const key = "5c2e1a4d-6e8f-4a7b-9c0d-1e2f3a4b5c6d";

    const first = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(first).toMatchObject({
      status: "pending",
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
      chapter: null,
    });
    expect(first.pending?.words).toBe(3);
    expect(first.pending?.expiresAt).toBeTruthy();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe("");
    expect(await dictateTextViaApi(f.aliceClient, rawText, key)).toEqual(first);

    openTma({ fixture: f, initialEntries: [PATHS.dictate(chapterId)] });
    expect(
      await screen.findByText("Есть отложенный текст"),
    ).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Глава" })).toHaveValue(
      chapterId,
    );
    await user.click(screen.getByRole("button", { name: "Применить текст" }));
    expect(
      await screen.findByText("Текст добавлен в главу «Глава ожидания»."),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      rawText,
    );
  });
});
