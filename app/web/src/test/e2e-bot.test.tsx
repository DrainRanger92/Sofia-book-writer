/**
 * e2e TMA (T-020, 007/T-007): бот не дублирует действия мини-приложения.
 *
 * Новый бот (ADR-029) — только вход в TMA и игнорирует голосовые: `/start` не
 * создаёт книг и глав, голосовое не создаёт автора, аудио, записей и ответа, а
 * любой старый callback (`book:switch`, `ch:*`, `edit:*`, `exp:*`, `menu:*`)
 * получает подсказку и не меняет данные. Всё это проверяется на том же
 * HTTP-сервере и тех же сервисах, что и TMA.
 */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  PendingApplyResponse,
  PendingDictationState,
} from "@contracts";
import {
  CALLBACK_HINT,
  callbackText,
  textNotDictatedText,
} from "../../../src/adapters/telegram/texts.js";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { PlanningError } from "../../../src/domain/errors.js";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
  dictateTextViaApi,
  expectCleanLogs,
  occurrences,
  seedBookWithChapter,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  authorProfile,
  callbackEvent,
  lastBotText,
  openTma,
  textEvent,
  useTmaFixture,
  voiceEvent,
} from "./e2e-harness";

const BOOK_TITLE = "Книга Анны";
const CHAPTER_TITLE = "Глава первая";
const TMA_RAW = "Текст из мини-приложения";
const TMA_TEXT = "Текст из мини-приложения.";
const VOICE_RAW = "голосовое в чат бота";

const ALICE_PROFILE = authorProfile(
  ALICE_TELEGRAM_ID,
  ALICE_FIRST_NAME,
  ALICE_USERNAME,
);
const UNKNOWN_PROFILE = authorProfile(910_099, "Гость", "voice_only");
const UNKNOWN_TELEGRAM_ID = 910_099;

const fixture = useTmaFixture();

interface Counts {
  books: number;
  chapters: number;
  fragments: number;
  authors: number;
  audio: number;
  runs: number;
  pending: number;
  texts: number;
  documents: number;
}

async function counts(authorId: string): Promise<Counts> {
  const f = fixture();
  const pool = f.app.database.pool;
  const books = await pool.query<{ n: number }>(
    "select count(*)::int as n from books where owner_id = $1",
    [authorId],
  );
  const chapters = await pool.query<{ n: number }>(
    `select count(*)::int as n from chapters c
       join books b on b.id = c.book_id
      where b.owner_id = $1`,
    [authorId],
  );
  const fragments = await pool.query<{ n: number }>(
    `select count(*)::int as n from fragments f
       join chapters c on c.id = f.chapter_id
       join books b on b.id = c.book_id
      where b.owner_id = $1`,
    [authorId],
  );
  const authors = await pool.query<{ n: number }>(
    "select count(*)::int as n from authors",
  );
  const audio = await pool.query<{ n: number }>(
    "select count(*)::int as n from audio_files where author_id = $1",
    [authorId],
  );
  const runs = await pool.query<{ n: number }>(
    "select count(*)::int as n from dictation_runs where author_id = $1",
    [authorId],
  );
  const pending = await pool.query<{ n: number }>(
    "select count(*)::int as n from pending_dictations where author_id = $1",
    [authorId],
  );
  const texts = await pool.query<{ n: number }>(
    "select count(*)::int as n from dictation_texts where owner_id = $1",
    [authorId],
  );
  return {
    books: books.rows[0]?.n ?? 0,
    chapters: chapters.rows[0]?.n ?? 0,
    fragments: fragments.rows[0]?.n ?? 0,
    authors: authors.rows[0]?.n ?? 0,
    audio: audio.rows[0]?.n ?? 0,
    runs: runs.rows[0]?.n ?? 0,
    pending: pending.rows[0]?.n ?? 0,
    texts: texts.rows[0]?.n ?? 0,
    documents: f.messaging.documents.length,
  };
}

describe("e2e TMA: бот и мини-приложение", () => {
  it("новый /start безопасен, голосовое игнорируется, а старый callback не меняет данные", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      BOOK_TITLE,
      CHAPTER_TITLE,
    );
    const alice = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (alice === null) {
      throw new Error("e2e: автор не создан");
    }
    // Действие TMA: автор вводит текст на экране диктовки, а не в боте.
    f.script.formats.set(TMA_RAW, TMA_TEXT);
    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.dictation],
    });
    await screen.findByText(`Глава: ${CHAPTER_TITLE} · 0 слов`);
    await user.click(await screen.findByRole("tab", { name: "Текст" }));
    await user.type(screen.getByLabelText("Текст диктовки"), TMA_RAW);
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    expect(
      await screen.findByText(`Текст в главе «${CHAPTER_TITLE}»`),
    ).toBeInTheDocument();

    // Экран «Глава» показывает текст, созданный в мини-приложении.
    await view.router.navigate(PATHS.chapter(chapterId));
    expect(
      await screen.findByRole("heading", { level: 2, name: CHAPTER_TITLE }),
    ).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")?.textContent).toBe(
      TMA_TEXT,
    );

    // `/start` — только текст и кнопка TMA: данные не меняются.
    const beforeStart = await counts(alice.id);
    await f.bot.handle(textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, "/start"));
    expect(lastBotText(f.messaging)).toContain("мини-приложении");
    expect((f.messaging.lastMessage()?.keyboard ?? []).flat()).toEqual([
      { text: "Открыть TMA", webAppUrl: "https://tma.example.test" },
    ]);
    await f.bot.handle(textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, "/start"));
    expect(await counts(alice.id)).toEqual(beforeStart);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      TMA_TEXT,
    );

    // Голосовое в боте игнорируется: нет автора, аудио, ASR, записей и ответа.
    f.script.transcripts.push(VOICE_RAW);
    const beforeVoice = await counts(alice.id);
    const messagingBeforeVoice = {
      sent: f.messaging.sent.length,
      answered: f.messaging.answered.length,
      documents: f.messaging.documents.length,
      menuButtons: f.messaging.menuButtons.length,
    };
    const asrBeforeVoice = f.asr.calls.length;
    const chapterBeforeVoice = (await chapterText(f.aliceClient, chapterId))
      .chapter.text;
    await f.bot.handle(
      voiceEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, 30, "voice-bot-1"),
    );
    await f.bot.handle(
      voiceEvent(UNKNOWN_PROFILE, UNKNOWN_TELEGRAM_ID, 30, "voice-bot-unknown"),
    );
    expect({
      sent: f.messaging.sent.length,
      answered: f.messaging.answered.length,
      documents: f.messaging.documents.length,
      menuButtons: f.messaging.menuButtons.length,
    }).toEqual(messagingBeforeVoice);
    expect(await counts(alice.id)).toEqual(beforeVoice);
    expect(f.asr.calls).toHaveLength(asrBeforeVoice);
    expect(
      (await chapterText(f.aliceClient, chapterId)).chapter.text,
    ).toBe(chapterBeforeVoice);
    expect(occurrences(chapterBeforeVoice, TMA_TEXT)).toBe(1);

    // Повторный `/start` после голосового ничего не задваивает.
    await f.bot.handle(textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, "/start"));
    expect(await counts(alice.id)).toEqual(beforeVoice);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      chapterBeforeVoice,
    );

    // --- Старые callback с настоящими id: подсказка и никаких изменений.
    await createBookViaApi(f.aliceClient, "Вторая книга");
    const activeBookBefore = await f.app.repositories.books.getActiveBookId(
      alice.id,
    );
    const countsBeforeCallbacks = await counts(alice.id);
    const textBeforeCallbacks = (await chapterText(f.aliceClient, chapterId))
      .chapter.text;

    for (const [index, data] of [
      `book:switch:${bookId}`,
      `ch:sel:${chapterId}`,
      `ch:up:${chapterId}`,
      `edit:confirm:${chapterId}`,
      `exp:b:${bookId}`,
      `exp:f:b:${bookId}:md`,
      "menu:books",
      "menu:help",
    ].entries()) {
      await f.bot.handle(
        callbackEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, data, `cb-${index}`),
      );
      expect(f.messaging.answered.at(-1)?.text, data).toBe(CALLBACK_HINT);
      expect(lastBotText(f.messaging), data).toBe(callbackText(true));
    }
    expect(await counts(alice.id)).toEqual(countsBeforeCallbacks);
    expect(await f.app.repositories.books.getActiveBookId(alice.id)).toBe(
      activeBookBefore,
    );
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      textBeforeCallbacks,
    );

    // Старый текст (в том числе название книги) не диктует и не переключает.
    await f.bot.handle(
      textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, `${BOOK_TITLE}: новая глава`),
    );
    expect(lastBotText(f.messaging)).toBe(textNotDictatedText(true));
    expect(await counts(alice.id)).toEqual(countsBeforeCallbacks);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      textBeforeCallbacks,
    );

    // Мини-приложение после всех действий бота показывает тот же текст без
    // задвоения. Открываем TMA заново: экран не перечитывает главу в пределах
    // `staleTime`, а свежие данные бота должны быть видны при следующем входе.
    view.unmount();
    openTma({ fixture: f, initialEntries: [PATHS.chapter(chapterId)] });
    expect(
      await screen.findByRole("heading", { level: 2, name: CHAPTER_TITLE }),
    ).toBeInTheDocument();
    expect(document.querySelector(".chapter-view__text")?.textContent).toBe(
      textBeforeCallbacks,
    );
    expect(f.messaging.documents).toHaveLength(0);

    // Логи бота, сервисов и access-лог без текста, имени и telegram id.
    expect(f.logs.entries.length).toBeGreaterThan(0);
    expect(f.server.logs.length).toBeGreaterThan(0);
    const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
    for (const marker of [
      TMA_TEXT,
      VOICE_RAW,
      BOOK_TITLE,
      CHAPTER_TITLE,
      ALICE_FIRST_NAME,
      ALICE_USERNAME,
      String(ALICE_TELEGRAM_ID),
      f.aliceInitData,
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(logText).not.toContain(marker);
    }
    expectCleanLogs(
      f,
      [
        TMA_TEXT,
        VOICE_RAW,
        BOOK_TITLE,
        CHAPTER_TITLE,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("текст TMA после команд бота даёт прежние результаты: глава, pending с TTL и квота LLM", async () => {
    const f = fixture();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга текста",
      "Глава текста",
    );
    const alice = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (alice === null) {
      throw new Error("e2e: автор не создан");
    }

    // /help — только подсказка про TMA, данные не меняются.
    const beforeHelp = await counts(alice.id);
    await f.bot.handle(textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, "/help"));
    expect(lastBotText(f.messaging)).toContain("мини-приложении");
    expect((f.messaging.lastMessage()?.keyboard ?? []).flat()).toEqual([
      { text: "Открыть TMA", webAppUrl: "https://tma.example.test" },
    ]);
    expect(await counts(alice.id)).toEqual(beforeHelp);

    // Текстовая диктовка TMA: нормализация LLM и запись в активную главу.
    const rawOk = "Текст TMA для главы";
    const formattedOk = "Текст TMA в главе.";
    f.script.formats.set(rawOk, formattedOk);
    const saved = await dictateTextViaApi(f.aliceClient, rawOk);
    expect(saved).toMatchObject({
      status: "ok",
      formatted: true,
      notice: null,
      addedWords: formattedOk.trim().split(/\s+/u).length,
    });
    expect(saved.chapter?.text).toBe(formattedOk);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      formattedOk,
    );

    // Пустая активная книга — активной главы нет: при квоте LLM текст уходит
    // в pending_dictations с TTL 60 минут, `200 formatted:false`.
    await createBookViaApi(f.aliceClient, "Книга без глав");
    const rawPending = "Отложить текст по квоте";
    const originalFormat = f.llm.formatTranscript.bind(f.llm);
    f.llm.formatTranscript = async (rawText) => {
      if (rawText === rawPending) {
        throw new PlanningError("quota-exhausted");
      }
      return originalFormat(rawText);
    };
    const pending = await dictateTextViaApi(f.aliceClient, rawPending);
    expect(pending).toMatchObject({
      status: "pending",
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
      chapter: null,
    });
    expect(pending.pending?.words).toBe(
      rawPending.trim().split(/\s+/u).length,
    );
    expect(pending.pending?.expiresAt).toBeTruthy();

    const state = await f.aliceClient.get<PendingDictationState>(
      "/api/dictation/pending",
    );
    expect(state).toEqual({
      kind: "active",
      expiresAt: pending.pending?.expiresAt,
    });
    const rows = await f.app.database.pool.query<{
      text: string;
      created_at: Date | string;
      expires_at: Date | string;
      consumed_at: Date | string | null;
    }>(
      `select text, created_at, expires_at, consumed_at
         from pending_dictations
        where author_id = $1
        order by created_at desc
        limit 1`,
      [alice.id],
    );
    expect(rows.rows[0]?.text).toBe(rawPending);
    expect(rows.rows[0]?.consumed_at).toBeNull();
    expect(
      new Date(rows.rows[0]?.expires_at ?? 0).getTime() -
        new Date(rows.rows[0]?.created_at ?? 0).getTime(),
    ).toBe(60 * 60 * 1000);

    // Отложенный текст применяется к выбранной главе один раз.
    const applied = await f.aliceClient.post<PendingApplyResponse>(
      "/api/dictation/pending/apply",
      { chapterId },
    );
    expect(applied.kind).toBe("applied");
    const afterPending = `${formattedOk}\n\n${rawPending}`;
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterPending,
    );
    const again = await f.aliceClient.post<PendingApplyResponse>(
      "/api/dictation/pending/apply",
      { chapterId },
    );
    expect(again.kind).toBe("none");
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterPending,
    );
    expect(occurrences(afterPending, rawPending)).toBe(1);

    // Логи бота, сервисов и access-лог без текста, имени и telegram id.
    const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
    for (const marker of [
      rawOk,
      formattedOk,
      rawPending,
      ALICE_FIRST_NAME,
      ALICE_USERNAME,
      String(ALICE_TELEGRAM_ID),
      f.aliceInitData,
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(logText).not.toContain(marker);
    }
    expectCleanLogs(
      f,
      [
        rawOk,
        formattedOk,
        rawPending,
        "Книга текста",
        "Глава текста",
        "Книга без глав",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
