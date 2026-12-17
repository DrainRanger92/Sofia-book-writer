/**
 * Отложенная расшифровка (T-019) после T-017 и 007/T-007: бот не показывает
 * книги и главы кнопками и не принимает голосовые. Текст без активной главы
 * сохраняется в `pending_dictations`, а применением текста управляет сервис
 * (его вызывает HTTP API мини-приложения).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callbackText } from "../src/adapters/telegram/texts.js";
import type { Author, AuthorProfile, Book, Chapter, IncomingEvent } from "../src/domain/types.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { DictationService } from "../src/services/dictation.js";
import { createRouter, type Router } from "../src/services/router.js";
import {
  createFakeLlm,
  createTestDictation,
  type TestDictation,
} from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 940_001;
const TMA_URL = "https://tma.example.com";
const TTL_MINUTES = 60;
const BASE_TIME = new Date("2026-12-12T09:00:00.000Z");

interface PendingRow {
  id: string;
  author_id: string;
  text: string;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
}

interface Seeded {
  author: Author;
  book: Book;
  chapter: Chapter;
}

function toTime(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function callbackEvent(
  author: AuthorProfile,
  data: string,
  callbackId = "pending-callback",
): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: null,
    callback: { id: callbackId, data, messageId: 42 },
  };
}

describe("отложенная расшифровка (T-019)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;
  let nowDate: Date;

  /** Настенные часы сценария: от них считаются `expires_at` и TTL. */
  const now = (): Date => nowDate;

  interface Harness {
    router: Router;
    dictation: DictationService;
  }

  function buildHarness(llm: LlmPort = createFakeLlm()): Harness {
    const dictation: TestDictation = createTestDictation({
      app,
      logger,
      llm,
      now,
      pendingTtlMinutes: TTL_MINUTES,
      clockMs: () => 0,
    });
    const router = createRouter({
      authors: app.authors,
      messaging,
      logger,
      tmaPublicUrl: TMA_URL,
    });
    return { router, dictation: dictation.service };
  }

  async function seed(
    telegramId: number,
    options: { text?: string; chapterTitle?: string } = {},
  ): Promise<Seeded> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, {
      title: options.chapterTitle ?? "Глава 1",
    });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    if (options.text !== undefined) {
      await app.repositories.chapters.appendText(
        author.id,
        added.chapter.id,
        options.text,
      );
    }
    return { author, book, chapter: added.chapter };
  }

  async function pendingRows(authorId: string): Promise<PendingRow[]> {
    const result = await app.database.pool.query<PendingRow>(
      "select id, author_id, text, created_at, expires_at, consumed_at from pending_dictations where author_id = $1 order by created_at asc",
      [authorId],
    );
    return result.rows;
  }

  async function chapterText(chapterId: string): Promise<string> {
    const result = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return result.rows[0]?.text ?? "";
  }

  async function fragmentCount(chapterId: string): Promise<number> {
    const result = await app.database.pool.query<{ id: string }>(
      "select id from fragments where chapter_id = $1",
      [chapterId],
    );
    return result.rows.length;
  }

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
    nowDate = BASE_TIME;
  });

  afterEach(async () => {
    await app.close();
  });

  it("без активной книги текст откладывается с TTL", async () => {
    const { author } = await seed(940_101);
    // Книга и глава есть, но активная книга сброшена — выбирать нужно заново.
    await app.repositories.books.setActiveBookId(author.id, null);

    const llm = createFakeLlm(async () => "  Отложенный текст.  ");
    const { dictation } = buildHarness(llm);

    await dictation.handleText(author, "Отложенный текст.");

    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("отложенная расшифровка не сохранена");
    }
    // Хранится отформатированный текст.
    expect(row.text).toBe("Отложенный текст.");
    expect(row.consumed_at).toBeNull();
    expect(toTime(row.created_at).toISOString()).toBe(BASE_TIME.toISOString());
    expect(toTime(row.expires_at).toISOString()).toBe(
      new Date(BASE_TIME.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );
    expect(await app.chapters.getActiveChapter(author.id)).toBeNull();
    expect(llm.formatted).toEqual(["Отложенный текст."]);
  });

  it("без книг текст сохраняется в pending", async () => {
    const author = await createAuthor(app, 940_102);
    const llm = createFakeLlm(async () => "Текст без книги.");
    const { dictation } = buildHarness(llm);

    await dictation.handleText(author, "Текст без книги.");

    expect((await pendingRows(author.id)).map((row) => row.text)).toEqual([
      "Текст без книги.",
    ]);
    // Книг и глав сервис не создаёт: это делает мини-приложение.
    expect((await app.books.listBooks(author.id)).books).toEqual([]);
  });

  it("без активной главы текст ждёт выбора и не меняет главу", async () => {
    const { author, book, chapter } = await seed(940_103);
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);

    const llm = createFakeLlm(async () => "Текст в ожидании главы.");
    const { dictation } = buildHarness(llm);

    await dictation.handleText(author, "Текст в ожидании главы.");

    expect((await pendingRows(author.id)).map((row) => row.text)).toEqual([
      "Текст в ожидании главы.",
    ]);
    expect(await chapterText(chapter.id)).toBe("");
  });

  it("применение к выбранной главе: текст один раз, фрагмент и consumed_at", async () => {
    const { author, book, chapter } = await seed(940_104, { text: "Первый абзац." });
    await app.repositories.books.setActiveBookId(author.id, null);

    const llm = createFakeLlm(async () => "Отложенный текст.");
    const { dictation } = buildHarness(llm);

    // Текст без активной книги сохранён, применить его может TMA.
    await dictation.handleText(author, "Отложенный текст.");
    const before = (await pendingRows(author.id))[0];
    if (before === undefined) {
      throw new Error("pending не создан");
    }

    const applied = await dictation.applyPending(author.id, chapter.id);
    expect(applied.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nОтложенный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    const fragment = await app.database.pool.query<{ text: string; source: string }>(
      "select text, source from fragments where chapter_id = $1",
      [chapter.id],
    );
    expect(fragment.rows).toEqual([{ text: "Отложенный текст.", source: "text" }]);
    if (applied.kind === "applied") {
      expect(applied.chapterTitle).toBe(chapter.title);
      expect(applied.addedWords).toBe(2);
    }
    // Объём главы в структуре вырос на число слов отложенного текста.
    const structure = await app.chapters.getStructure(author.id, book.id);
    expect(structure?.chapters[0]?.wordCount).toBe(4);
    expect(structure?.totalWords).toBe(4);
    const after = (await pendingRows(author.id))[0];
    expect(after?.consumed_at).not.toBeNull();
    if (after === undefined || after.consumed_at === null) {
      throw new Error("consumed_at не проставлен");
    }
    expect(toTime(after.consumed_at).toISOString()).toBe(
      BASE_TIME.toISOString(),
    );

    // Повторное применение того же текста не дублирует абзац.
    expect(await dictation.applyPending(author.id, chapter.id)).toEqual({
      kind: "none",
    });
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nОтложенный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    expect((await pendingRows(author.id))[0]?.consumed_at).toBe(after.consumed_at);
  });

  it("просроченная расшифровка не применяется и не меняет главу", async () => {
    const { author, book, chapter } = await seed(940_105, {
      text: "Исходный текст главы.",
    });
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);

    const llm = createFakeLlm(async () => "Просроченный текст.");
    const { dictation } = buildHarness(llm);
    await dictation.handleText(author, "Просроченный текст.");

    // Часы ушли за TTL: текст больше не применяется.
    nowDate = new Date(BASE_TIME.getTime() + (TTL_MINUTES + 1) * 60_000);

    const applied = await dictation.applyPending(author.id, chapter.id);
    expect(applied.kind).toBe("expired");

    expect(await chapterText(chapter.id)).toBe("Исходный текст главы.");
    expect(await fragmentCount(chapter.id)).toBe(0);
    // Просроченная запись закрыта: текст не ждёт выбора и не применится позже.
    expect(await pendingRows(author.id)).toHaveLength(0);
    expect(await dictation.applyPending(author.id, chapter.id)).toEqual({
      kind: "none",
    });
  });

  it("getPendingState сообщает об истечении один раз и закрывает запись", async () => {
    const author = await createAuthor(app, 940_112);
    const llm = createFakeLlm(async () => "Просроченный текст.");
    const { dictation } = buildHarness(llm);

    await dictation.handleText(author, "Просроченный текст.");
    nowDate = new Date(BASE_TIME.getTime() + (TTL_MINUTES + 1) * 60_000);
    const expiresAt = new Date(BASE_TIME.getTime() + TTL_MINUTES * 60_000);

    expect(await dictation.getPendingState(author.id)).toEqual({
      kind: "expired",
      expiresAt,
    });
    // После единственного уведомления запись закрыта и больше не повторяется.
    expect(await pendingRows(author.id)).toHaveLength(0);
    expect(await dictation.getPendingState(author.id)).toEqual({
      kind: "none",
    });
  });

  it("вторая диктовка без выбора дописывается к ожидающей и продлевает TTL", async () => {
    const author = await createAuthor(app, 940_110);
    const llm = createFakeLlm(async (raw) => raw.trim());
    const { dictation } = buildHarness(llm);

    await dictation.handleText(author, "Первая мысль.");
    // Вторая диктовка приходит позже, но активной главы всё ещё нет.
    nowDate = new Date(BASE_TIME.getTime() + 10 * 60_000);
    await dictation.handleText(author, "Вторая мысль.");

    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("отложенная расшифровка не сохранена");
    }
    // Политика: текст не теряется и не создаёт вторую запись, TTL продлён.
    expect(row.text).toBe("Первая мысль.\n\nВторая мысль.");
    expect(toTime(row.expires_at).toISOString()).toBe(
      new Date(nowDate.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );
  });

  it("сбой записи в главу возвращает pending в ожидание, повтор применяет текст", async () => {
    const { author, chapter } = await seed(940_111);
    await app.repositories.books.setActiveBookId(author.id, null);

    const llm = createFakeLlm(async () => "Не потерянный текст.");
    const { dictation } = buildHarness(llm);
    await dictation.handleText(author, "Не потерянный текст.");

    const originalAppend = app.chapters.appendToChapter.bind(app.chapters);
    let failNextAppend = true;
    app.chapters.appendToChapter = async (...args) => {
      if (failNextAppend) {
        throw new Error("база недоступна");
      }
      return originalAppend(...args);
    };

    try {
      await expect(dictation.applyPending(author.id, chapter.id)).rejects.toThrow(
        "база недоступна",
      );
      // Текст не попал в главу, но и не помечен применённым.
      expect(await chapterText(chapter.id)).toBe("");
      const row = (await pendingRows(author.id))[0];
      expect(row?.consumed_at).toBeNull();
    } finally {
      failNextAppend = false;
    }

    const retried = await dictation.applyPending(author.id, chapter.id);
    expect(retried.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe("Не потерянный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    // Активная книга не изменилась: текст применён к явно выбранной главе.
    expect(await app.repositories.books.getActiveBookId(author.id)).toBeNull();
  });

  it("старый callback не применяет отложенный текст владельца", async () => {
    const owner = await seed(940_106, { text: "Текст владельца." });
    await app.repositories.books.setActiveBookId(owner.author.id, null);
    const llm = createFakeLlm(async () => "Секретная отложенная фраза.");
    const { router, dictation } = buildHarness(llm);
    await dictation.handleText(owner.author, "Секретная отложенная фраза.");
    const ownerPending = (await pendingRows(owner.author.id))[0];
    if (ownerPending === undefined) {
      throw new Error("pending владельца не создан");
    }

    // Гость со своими данными нажимает старую кнопку с чужими id.
    const stranger = await seed(940_107, { text: "Текст гостя." });

    for (const data of [
      `ch:sel:${owner.chapter.id}`,
      `book:switch:${owner.book.id}`,
      `menu:chapters`,
    ]) {
      await router.handle(callbackEvent(profileOf(stranger.author), data));
      expect(messaging.lastMessage()?.text).toBe(callbackText(true));
    }

    // Данные владельца не изменились, чужой pending не прочитан и не применён.
    expect(await chapterText(owner.chapter.id)).toBe("Текст владельца.");
    expect((await pendingRows(owner.author.id))[0]?.consumed_at).toBeNull();
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(
        stranger.author.id,
      ),
    ).toBeNull();
    expect(
      await app.repositories.pendingDictations.consume(
        stranger.author.id,
        ownerPending.id,
        BASE_TIME,
      ),
    ).toBe(false);
    expect(
      await app.repositories.pendingDictations.consume(
        owner.author.id,
        ownerPending.id,
        BASE_TIME,
      ),
    ).toBe(true);
    // Второй consume того же текста ложен: применить дважды нельзя.
    expect(
      await app.repositories.pendingDictations.consume(
        owner.author.id,
        ownerPending.id,
        BASE_TIME,
      ),
    ).toBe(false);

    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(owner.chapter.id);
    expect(logDump).not.toContain(owner.book.title);
    expect(logDump).not.toContain("Секретная отложенная фраза");
  });

  it("истёкший pending нельзя пометить применённым, даже если выбор пришёл позже", async () => {
    const { author } = await seed(940_108);
    const repository = app.repositories.pendingDictations;
    const created = await repository.create(author.id, {
      text: "Поздний текст.",
      createdAt: BASE_TIME,
      expiresAt: new Date(BASE_TIME.getTime() + 1_000),
    });

    expect(
      await repository.consume(
        author.id,
        created.id,
        new Date(BASE_TIME.getTime() + 1_001),
      ),
    ).toBe(false);
    expect(
      await repository.consume(
        author.id,
        created.id,
        new Date(BASE_TIME.getTime() + 1_000),
      ),
    ).toBe(false);
    expect(
      await repository.consume(author.id, created.id, BASE_TIME),
    ).toBe(true);
  });
});
