/**
 * e2e TMA (T-020): бот не дублирует действия мини-приложения.
 *
 * Новый бот (ADR-029) — только вход в TMA и голосовой fallback: `/start` не
 * создаёт книг и глав, голосовое дописывается в активную главу ровно один раз,
 * а любой старый callback (`book:switch`, `ch:*`, `edit:*`, `exp:*`, `menu:*`)
 * получает подсказку и не меняет данные. Всё это проверяется на том же
 * HTTP-сервере и тех же сервисах, что и TMA.
 */
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_HINT,
  callbackText,
  dictationSavedText,
  textNotDictatedText,
} from "../../../src/adapters/telegram/texts.js";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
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
const VOICE_TEXT = "Голосовой текст из бота.";
const VOICE_WORDS = VOICE_TEXT.trim().split(/\s+/u).length;

const ALICE_PROFILE = authorProfile(
  ALICE_TELEGRAM_ID,
  ALICE_FIRST_NAME,
  ALICE_USERNAME,
);

const fixture = useTmaFixture();

interface Counts {
  books: number;
  chapters: number;
  fragments: number;
  authors: number;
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
  return {
    books: books.rows[0]?.n ?? 0,
    chapters: chapters.rows[0]?.n ?? 0,
    fragments: fragments.rows[0]?.n ?? 0,
    authors: authors.rows[0]?.n ?? 0,
    documents: f.messaging.documents.length,
  };
}

describe("e2e TMA: бот и мини-приложение", () => {
  it("новый /start и голосовой fallback не дублируют TMA, а старый callback не меняет данные", async () => {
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
      initialEntries: [PATHS.dictate(chapterId)],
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

    // Голосовой fallback дописывает текст в активную главу один раз.
    f.script.transcripts.push(VOICE_RAW);
    f.script.formats.set(VOICE_RAW, VOICE_TEXT);
    await f.bot.handle(
      voiceEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, 30, "voice-bot-1"),
    );
    expect(lastBotText(f.messaging)).toBe(
      dictationSavedText(CHAPTER_TITLE, VOICE_WORDS),
    );
    const afterVoice = `${TMA_TEXT}\n\n${VOICE_TEXT}`;
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterVoice,
    );
    expect(occurrences(afterVoice, TMA_TEXT)).toBe(1);
    expect(occurrences(afterVoice, VOICE_TEXT)).toBe(1);

    // Повторный `/start` после голосового ничего не задваивает.
    const afterVoiceCounts = await counts(alice.id);
    await f.bot.handle(textEvent(ALICE_PROFILE, ALICE_TELEGRAM_ID, "/start"));
    expect(await counts(alice.id)).toEqual(afterVoiceCounts);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterVoice,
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
      VOICE_TEXT,
      VOICE_RAW,
      BOOK_TITLE,
      CHAPTER_TITLE,
      ALICE_FIRST_NAME,
      ALICE_USERNAME,
      String(ALICE_TELEGRAM_ID),
      f.aliceInitData,
    ]) {
      expect(logText).not.toContain(marker);
    }
  });
});
