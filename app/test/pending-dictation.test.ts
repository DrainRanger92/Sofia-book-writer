import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bookSwitchCallback,
  chapterSelectCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  BOOK_NOT_FOUND,
  CHAPTER_NOT_FOUND,
  INTERNAL_ERROR,
  PENDING_EXPIRED,
  PENDING_NO_BOOKS,
  chapterCreatedText,
  chapterSelectedText,
  pendingAppliedText,
  pendingSavedText,
  pendingSelectChapterText,
} from "../src/adapters/telegram/texts.js";
import type { Author, AuthorProfile, Book, Chapter, IncomingEvent } from "../src/domain/types.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import { createRouter, type Router } from "../src/services/router.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
  type TestDictation,
} from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createFakeEditService } from "./helpers/edits.js";
import { createFakeExportService } from "./helpers/export.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 940_001;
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

function voiceEvent(author: AuthorProfile): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: {
      fileId: "voice-pending",
      durationSec: 30,
      mimeType: "audio/ogg",
      fileSizeBytes: 4,
    },
    callback: null,
  };
}

function textEvent(author: AuthorProfile, text: string): IncomingEvent {
  return { author, chatId: CHAT_ID, text, voice: null, callback: null };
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

function keyboardData(keyboard: FakeMessagingPort["sent"][number]["keyboard"]): string[] {
  return (keyboard ?? []).flat().map((button) => button.data);
}

describe("отложенная расшифровка (T-019)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;
  let nowDate: Date;

  /** Настенные часы сценария: от них считаются `expires_at` и TTL. */
  const now = (): Date => nowDate;

  function buildRouter(
    asr: AsrPort = createFakeAsr(),
    llm: LlmPort = createFakeLlm(),
  ): { router: Router; dictation: TestDictation } {
    const dictation = createTestDictation({
      app,
      messaging,
      logger,
      asr,
      llm,
      now,
      pendingTtlMinutes: TTL_MINUTES,
      clockMs: () => 0,
    });
    const router = createRouter({
      authors: app.authors,
      books: app.books,
      chapters: app.chapters,
      dictation: dictation.service,
      edits: createFakeEditService(),
      exporter: createFakeExportService(),
      messaging,
      logger,
    });
    return { router, dictation };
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

  it("без активной книги голосовое откладывается с TTL и показывает книги", async () => {
    const { author, book } = await seed(940_101);
    // Книга и глава есть, но активная книга сброшена — выбирать нужно заново.
    await app.repositories.books.setActiveBookId(author.id, null);

    const asr = createFakeAsr(async () => ({
      text: "сырая расшифровка",
      model: "fake-asr",
    }));
    const llm = createFakeLlm(async () => "  Отложенный текст.  ");
    const { router } = buildRouter(asr, llm);

    await router.handle(voiceEvent(profileOf(author)));

    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("отложенная расшифровка не сохранена");
    }
    // Хранится отформатированный текст, а не сырая расшифровка.
    expect(row.text).toBe("Отложенный текст.");
    expect(row.consumed_at).toBeNull();
    expect(toTime(row.created_at).toISOString()).toBe(BASE_TIME.toISOString());
    expect(toTime(row.expires_at).toISOString()).toBe(
      new Date(BASE_TIME.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );

    const message = messaging.lastMessage();
    expect(message?.text).toContain(pendingSavedText(2, TTL_MINUTES));
    // Активной книги нет — показываем книги для выбора, а не ошибку.
    expect(keyboardData(message?.keyboard)).toContain(bookSwitchCallback(book.id));
    expect(await app.chapters.getActiveChapter(author.id)).toBeNull();
    // ASR получил аудио и вернул текст, который прошёл форматирование.
    expect(asr.calls).toHaveLength(1);
    expect(llm.formatted).toEqual(["сырая расшифровка"]);
  });

  it("без книг расшифровка сохраняется и бот просит создать книгу", async () => {
    const author = await createAuthor(app, 940_102);
    const llm = createFakeLlm(async () => "Текст без книги.");
    const { router } = buildRouter(createFakeAsr(), llm);

    await router.handle(textEvent(profileOf(author), "Текст без книги."));

    expect((await pendingRows(author.id)).map((row) => row.text)).toEqual([
      "Текст без книги.",
    ]);
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(pendingSavedText(3, TTL_MINUTES));
    expect(reply).toContain(PENDING_NO_BOOKS);
  });

  it("без активной главы показывает главы активной книги", async () => {
    const { author, book, chapter } = await seed(940_103);
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);

    const llm = createFakeLlm(async () => "Текст в ожидании главы.");
    const { router } = buildRouter(createFakeAsr(), llm);

    await router.handle(textEvent(profileOf(author), "Текст в ожидании главы."));

    expect((await pendingRows(author.id)).map((row) => row.text)).toEqual([
      "Текст в ожидании главы.",
    ]);
    const message = messaging.lastMessage();
    expect(message?.text).toContain(pendingSelectChapterText(book.title));
    expect(keyboardData(message?.keyboard)).toContain(
      chapterSelectCallback(chapter.id),
    );
    expect(await chapterText(chapter.id)).toBe("");
  });

  it("выбор книги и главы применяет текст один раз: фрагмент, слова и consumed_at", async () => {
    const { author, book, chapter } = await seed(940_104, { text: "Первый абзац." });
    await app.repositories.books.setActiveBookId(author.id, null);

    const asr = createFakeAsr(async () => ({
      text: "сырая расшифровка",
      model: "fake-asr",
    }));
    const llm = createFakeLlm(async () => "Отложенный текст.");
    const { router } = buildRouter(asr, llm);

    // Голосовое без активной книги: текст сохранён, показаны книги.
    await router.handle(voiceEvent(profileOf(author)));
    const before = (await pendingRows(author.id))[0];
    if (before === undefined) {
      throw new Error("pending не создан");
    }

    // Выбор книги показывает её главы.
    await router.handle(
      callbackEvent(profileOf(author), bookSwitchCallback(book.id), "cb-book"),
    );
    expect(messaging.lastMessage()?.text).toContain(
      pendingSelectChapterText(book.title),
    );
    expect(keyboardData(messaging.lastMessage()?.keyboard)).toContain(
      chapterSelectCallback(chapter.id),
    );

    // Выбор главы применяет текст: конец главы, фрагмент и число слов.
    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-chapter"),
    );
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nОтложенный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    const fragment = await app.database.pool.query<{ text: string; source: string }>(
      "select text, source from fragments where chapter_id = $1",
      [chapter.id],
    );
    expect(fragment.rows).toEqual([{ text: "Отложенный текст.", source: "text" }]);
    expect(messaging.lastMessage()?.text).toContain(
      pendingAppliedText(chapter.title, 2),
    );
    // Объём главы в структуре вырос на число слов отложенного текста.
    const structure = await app.chapters.getStructure(author.id);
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
    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-chapter",
      text: undefined,
    });

    // Повторный выбор той же главы не применяет текст второй раз.
    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-again"),
    );
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nОтложенный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    expect(messaging.lastMessage()?.text).toContain(chapterSelectedText(chapter.title));
    expect(messaging.lastMessage()?.text).not.toContain("Отложенная расшифровка добавлена");
    expect((await pendingRows(author.id))[0]?.consumed_at).toBe(after?.consumed_at);
  });

  it("просроченная расшифровка не применяется и не меняет главу", async () => {
    const { author, book, chapter } = await seed(940_105, {
      text: "Исходный текст главы.",
    });
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);

    const llm = createFakeLlm(async () => "Просроченный текст.");
    const { router } = buildRouter(createFakeAsr(), llm);
    await router.handle(textEvent(profileOf(author), "Просроченный текст."));

    // Часы ушли за TTL: текст больше не применяется.
    nowDate = new Date(BASE_TIME.getTime() + (TTL_MINUTES + 1) * 60_000);

    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-expired"),
    );

    expect(await chapterText(chapter.id)).toBe("Исходный текст главы.");
    expect(await fragmentCount(chapter.id)).toBe(0);
    // Просроченная запись закрыта: текст не ждёт выбора и не применится позже.
    expect(await pendingRows(author.id)).toHaveLength(0);
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(PENDING_EXPIRED);
    expect(messaging.answered.at(-1)?.callbackId).toBe("cb-expired");
    // Глава выбрана, но её текст остался прежним.
    expect((await app.chapters.getActiveChapter(author.id))?.id).toBe(chapter.id);

    // Повторный выбор не повторяет PENDING_EXPIRED: записи больше нет.
    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-after-expired"),
    );
    const secondReply = messaging.lastMessage()?.text ?? "";
    expect(secondReply).toContain(chapterSelectedText(chapter.title));
    expect(secondReply).not.toContain(PENDING_EXPIRED);
    expect(await pendingRows(author.id)).toHaveLength(0);
  });

  it("getPendingState сообщает об истечении один раз и закрывает запись", async () => {
    const author = await createAuthor(app, 940_112);
    const llm = createFakeLlm(async () => "Просроченный текст.");
    const { dictation } = buildRouter(createFakeAsr(), llm);

    await dictation.service.handleText(author, "Просроченный текст.");
    nowDate = new Date(BASE_TIME.getTime() + (TTL_MINUTES + 1) * 60_000);
    const expiresAt = new Date(BASE_TIME.getTime() + TTL_MINUTES * 60_000);

    expect(await dictation.service.getPendingState(author.id)).toEqual({
      kind: "expired",
      expiresAt,
    });
    // После единственного уведомления запись закрыта и больше не повторяется.
    expect(await pendingRows(author.id)).toHaveLength(0);
    expect(await dictation.service.getPendingState(author.id)).toEqual({
      kind: "none",
    });
  });

  it("новая глава сразу получает отложенный текст", async () => {
    const author = await createAuthor(app, 940_109);
    await app.books.createBook(author.id, "Пустая книга");
    const llm = createFakeLlm(async () => "Текст для новой главы.");
    const { router } = buildRouter(createFakeAsr(), llm);

    // В книге нет глав: текст откладывается, показываются книги.
    await router.handle(textEvent(profileOf(author), "Текст для новой главы."));
    expect((await pendingRows(author.id))[0]?.text).toBe("Текст для новой главы.");

    // Создание главы делает её активной и применяет отложенный текст.
    await router.handle(textEvent(profileOf(author), "/chapter_new Глава 1"));

    const structure = await app.chapters.getStructure(author.id);
    const chapter = structure?.chapters[0];
    if (chapter === undefined) {
      throw new Error("глава не создана");
    }
    expect(await chapterText(chapter.id)).toBe("Текст для новой главы.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    expect((await pendingRows(author.id))[0]?.consumed_at).not.toBeNull();
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(chapterCreatedText("Глава 1"));
    expect(reply).toContain(pendingAppliedText("Глава 1", 4));
  });

  it("вторая диктовка без выбора дописывается к ожидающей и продлевает TTL", async () => {
    const author = await createAuthor(app, 940_110);
    const llm = createFakeLlm(async (raw) => raw.trim());
    const { router } = buildRouter(createFakeAsr(), llm);

    await router.handle(textEvent(profileOf(author), "Первый текст."));
    // Вторая диктовка приходит позже, но активной главы всё ещё нет.
    nowDate = new Date(BASE_TIME.getTime() + 10 * 60_000);
    await router.handle(textEvent(profileOf(author), "Второй текст."));

    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("отложенная расшифровка не сохранена");
    }
    // Политика: текст не теряется и не создаёт вторую запись, TTL продлён.
    expect(row.text).toBe("Первый текст.\n\nВторой текст.");
    expect(toTime(row.expires_at).toISOString()).toBe(
      new Date(nowDate.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );
    expect(messaging.lastMessage()?.text).toContain(
      pendingSavedText(4, TTL_MINUTES),
    );
  });

  it("сбой записи в главу возвращает pending в ожидание, повторный выбор применяет текст", async () => {
    const { author, book, chapter } = await seed(940_111);
    await app.repositories.books.setActiveBookId(author.id, null);

    const llm = createFakeLlm(async () => "Не потерянный текст.");
    const { router } = buildRouter(createFakeAsr(), llm);
    await router.handle(textEvent(profileOf(author), "Не потерянный текст."));
    // Книга выбрана, pending ждёт главу.
    await router.handle(
      callbackEvent(profileOf(author), bookSwitchCallback(book.id), "cb-book-fail"),
    );

    const originalAppend = app.chapters.appendToChapter.bind(app.chapters);
    let failNextAppend = true;
    app.chapters.appendToChapter = async (...args) => {
      if (failNextAppend) {
        throw new Error("база недоступна");
      }
      return originalAppend(...args);
    };

    try {
      await router.handle(
        callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-fail"),
      );
      // Текст не попал в главу, но и не помечен применённым.
      expect(await chapterText(chapter.id)).toBe("");
      expect(messaging.lastMessage()?.text).toBe(INTERNAL_ERROR);
      const row = (await pendingRows(author.id))[0];
      expect(row?.consumed_at).toBeNull();
    } finally {
      failNextAppend = false;
    }

    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(chapter.id), "cb-retry"),
    );
    expect(await chapterText(chapter.id)).toBe("Не потерянный текст.");
    expect(await fragmentCount(chapter.id)).toBe(1);
    expect(messaging.lastMessage()?.text).toContain(
      pendingAppliedText(chapter.title, 3),
    );
  });


  it("чужой callback не видит и не применяет отложенный текст владельца", async () => {
    const owner = await seed(940_106, { text: "Текст владельца." });
    await app.repositories.books.setActiveBookId(owner.author.id, null);
    const llm = createFakeLlm(async () => "Секретная отложенная фраза.");
    const { router } = buildRouter(createFakeAsr(), llm);
    await router.handle(textEvent(profileOf(owner.author), "Секретная отложенная фраза."));
    const ownerPending = (await pendingRows(owner.author.id))[0];
    if (ownerPending === undefined) {
      throw new Error("pending владельца не создан");
    }

    // У гостя своя активная книга и глава: чужие id должны дать «не найдено».
    const stranger = await seed(940_107, { text: "Текст гостя." });

    await router.handle(
      callbackEvent(
        profileOf(stranger.author),
        chapterSelectCallback(owner.chapter.id),
        "cb-foreign-chapter",
      ),
    );
    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-foreign-chapter",
      text: CHAPTER_NOT_FOUND,
    });
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_NOT_FOUND);

    await router.handle(
      callbackEvent(
        profileOf(stranger.author),
        bookSwitchCallback(owner.book.id),
        "cb-foreign-book",
      ),
    );
    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-foreign-book",
      text: BOOK_NOT_FOUND,
    });
    expect(messaging.lastMessage()?.text).toBe(BOOK_NOT_FOUND);

    // Данные владельца не изменились, чужой pending не читается и не применяется.
    expect(await chapterText(owner.chapter.id)).toBe("Текст владельца.");
    expect((await pendingRows(owner.author.id))[0]?.consumed_at).toBeNull();
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(stranger.author.id),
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
