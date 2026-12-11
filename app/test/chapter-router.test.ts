import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chapterMoveCallback,
  chapterSelectCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  AMBIGUOUS_CHAPTER_TITLE,
  CALLBACK_OUTDATED,
  CHAPTERS_NO_ACTIVE_BOOK,
  CHAPTER_NEW_USAGE,
  CHAPTER_NOT_FOUND,
  CHAPTER_RENAME_USAGE,
  CHAPTER_SWITCH_USAGE,
  NO_ACTIVE_CHAPTER,
  UNKNOWN_COMMAND,
} from "../src/adapters/telegram/texts.js";
import type { Author, AuthorProfile, IncomingEvent } from "../src/domain/types.js";
import { createRouter, type Router } from "../src/services/router.js";
import { createTestDictation } from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  createSilentLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createFakeEditService } from "./helpers/edits.js";
import { createFakeExportService } from "./helpers/export.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 910_001;

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function textEvent(author: AuthorProfile, text: string): IncomingEvent {
  return { author, chatId: CHAT_ID, text, voice: null, callback: null };
}

function callbackEvent(
  author: AuthorProfile,
  data: string,
  callbackId = "chapter-callback",
): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: null,
    callback: { id: callbackId, data, messageId: 42 },
  };
}

function buildRouter(
  app: TestApp,
  messaging: FakeMessagingPort,
  logger = createSilentLogger(),
): Router {
  return createRouter({
    authors: app.authors,
    books: app.books,
    chapters: app.chapters,
    dictation: createTestDictation({ app, messaging, logger }).service,
    edits: createFakeEditService(),
    exporter: createFakeExportService(),
    messaging,
    logger,
  });
}

function keyboardData(keyboard: FakeMessagingPort["sent"][number]["keyboard"]): string[] {
  return (keyboard ?? []).flat().map((button) => button.data);
}

describe("router: главы активной книги", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let router: Router;

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    router = buildRouter(app, messaging);
  });

  afterEach(async () => {
    await app.close();
  });

  async function addChapter(author: Author, title: string): Promise<string> {
    const result = await app.chapters.addChapter(author.id, { title });
    if (result.kind !== "created") {
      throw new Error(`глава не создана: ${result.kind}`);
    }
    return result.chapter.id;
  }

  async function setText(chapterId: string, text: string): Promise<void> {
    await app.database.pool.query("update chapters set text = $1 where id = $2", [
      text,
      chapterId,
    ]);
  }

  async function chapterTitles(bookId: string): Promise<string[]> {
    const rows = await app.database.pool.query<{ title: string }>(
      "select title from chapters where book_id = $1 order by position asc",
      [bookId],
    );
    return rows.rows.map((row) => row.title);
  }

  async function activeChapterId(bookId: string): Promise<string | null> {
    const rows = await app.database.pool.query<{ active_chapter_id: string | null }>(
      "select active_chapter_id from book_settings where book_id = $1",
      [bookId],
    );
    return rows.rows[0]?.active_chapter_id ?? null;
  }

  it("без активной книги просит создать или выбрать книгу", async () => {
    const author = await createAuthor(app, 610_001);

    for (const command of ["/chapter_new Глава", "/chapters", "/structure"]) {
      await router.handle(textEvent(profileOf(author), command));
      expect(messaging.lastMessage()?.text, command).toBe(CHAPTERS_NO_ACTIVE_BOOK);
    }

    const rows = await app.database.pool.query<{ id: string }>("select id from chapters");
    expect(rows.rows).toEqual([]);
  });

  it("/chapter_new добавляет главу в активную книгу и делает её активной", async () => {
    const author = await createAuthor(app, 610_002);
    const book = await app.books.createBook(author.id, "Роман");

    await router.handle(textEvent(profileOf(author), "/chapter_new   Глава 1  "));

    const message = messaging.lastMessage();
    expect(message?.text).toContain("«Глава 1»");
    expect(message?.text).toContain("стала активной");

    const chapters = await app.chapters.getStructure(author.id);
    expect(chapters?.chapters).toHaveLength(1);
    const chapter = chapters?.chapters[0];
    expect(chapter?.title).toBe("Глава 1");
    expect(chapter?.position).toBe(0);
    expect(await activeChapterId(book.id)).toBe(chapter?.id);
    expect(keyboardData(message?.keyboard)).toContain(
      chapterSelectCallback(chapter?.id ?? ""),
    );
  });

  it("/chapters показывает главы по порядку, активную и объём каждой", async () => {
    const author = await createAuthor(app, 610_003);
    await app.books.createBook(author.id, "Роман");
    const first = await addChapter(author, "Первая");
    await addChapter(author, "Вторая");
    const third = await addChapter(author, "Третья");
    await setText(first, "Первая глава книги");
    await setText(third, "Раз два три четыре");

    await router.handle(textEvent(profileOf(author), "/chapters"));

    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("Главы книги «Роман»");
    expect(text).toContain("1. ▫️ «Первая» — 3 слова");
    expect(text).toContain("2. ▫️ «Вторая» — 0 слов");
    expect(text).toContain("3. ✅ «Третья» — 4 слова — активная");
    expect(text).toContain("Всего: 7 слов.");
    expect(text.indexOf("«Первая»")).toBeLessThan(text.indexOf("«Вторая»"));
    expect(text.indexOf("«Вторая»")).toBeLessThan(text.indexOf("«Третья»"));
  });

  it("/structure показывает книгу, объём каждой главы и общий объём", async () => {
    const author = await createAuthor(app, 610_004);
    await app.books.createBook(author.id, "Повесть");
    const first = await addChapter(author, "Начало");
    await addChapter(author, "Продолжение");
    await setText(first, "Одно два три четыре пять");

    await router.handle(textEvent(profileOf(author), "/structure"));

    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("Структура книги «Повесть»");
    expect(text).toContain("1. «Начало» — 5 слов");
    expect(text).toContain("2. «Продолжение» — 0 слов");
    expect(text).toContain("Общий объём: 5 слов.");
  });

  it("пустая книга показывает пустую структуру без падения", async () => {
    const author = await createAuthor(app, 610_005);
    await app.books.createBook(author.id, "Пустая");

    await router.handle(textEvent(profileOf(author), "/chapters"));
    expect(messaging.lastMessage()?.text).toContain("Глав пока нет");
    expect(messaging.lastMessage()?.text).toContain("/chapter_new Название");

    await router.handle(textEvent(profileOf(author), "/structure"));
    expect(messaging.lastMessage()?.text).toContain("Структура книги «Пустая»");
    expect(messaging.lastMessage()?.text).toContain("Глав пока нет.");
    expect(messaging.lastMessage()?.text).toContain("Общий объём: 0 слов.");
  });

  it("/chapter_rename переименовывает активную главу", async () => {
    const author = await createAuthor(app, 610_006);
    await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Старое");

    await router.handle(textEvent(profileOf(author), "/chapter_rename  Новое  "));

    expect(messaging.lastMessage()?.text).toContain("переименована");
    expect(messaging.lastMessage()?.text).toContain("«Новое»");
    expect((await app.chapters.getActiveChapter(author.id))?.title).toBe("Новое");
    expect(messaging.lastMessage()?.text).toContain("1. ✅ «Новое»");
  });

  it("/chapter_rename без названия и с невалидным названием подсказывает формат", async () => {
    const author = await createAuthor(app, 610_007);
    await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Старое");

    await router.handle(textEvent(profileOf(author), "/chapter_rename"));
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_RENAME_USAGE);

    await router.handle(
      textEvent(profileOf(author), `/chapter_rename ${"я".repeat(201)}`),
    );
    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("200");
    expect(text).toContain(CHAPTER_RENAME_USAGE);
    expect((await app.chapters.getActiveChapter(author.id))?.title).toBe("Старое");
  });

  it("без активной главы команды просят добавить или выбрать главу", async () => {
    const author = await createAuthor(app, 610_008);
    await app.books.createBook(author.id, "Пустая");

    for (const command of [
      "/chapter_rename Новое",
      "/chapter_up",
      "/chapter_down",
    ]) {
      await router.handle(textEvent(profileOf(author), command));
      expect(messaging.lastMessage()?.text, command).toBe(NO_ACTIVE_CHAPTER);
    }
  });

  it("кнопки «выше» и «ниже» меняют порядок и нормализуют позиции", async () => {
    const author = await createAuthor(app, 610_009);
    const book = await app.books.createBook(author.id, "Роман");
    const first = await addChapter(author, "Первая");
    await addChapter(author, "Вторая");
    const third = await addChapter(author, "Третья");

    await router.handle(textEvent(profileOf(author), "/chapters"));
    const data = keyboardData(messaging.lastMessage()?.keyboard);
    expect(data).not.toContain(chapterMoveCallback(first, "up"));
    expect(data).not.toContain(chapterMoveCallback(third, "down"));
    expect(data).toContain(chapterMoveCallback(third, "up"));
    expect(data).toContain(chapterMoveCallback(first, "down"));

    await router.handle(
      callbackEvent(profileOf(author), chapterMoveCallback(third, "up"), "cb-up"),
    );
    expect(messaging.answered.at(-1)?.callbackId).toBe("cb-up");
    expect(messaging.lastMessage()?.text).toContain("перемещена");
    expect(await chapterTitles(book.id)).toEqual(["Первая", "Третья", "Вторая"]);

    await router.handle(
      callbackEvent(profileOf(author), chapterMoveCallback(first, "down"), "cb-down"),
    );
    expect(await chapterTitles(book.id)).toEqual(["Третья", "Первая", "Вторая"]);

    const positions = await app.database.pool.query<{ position: number; n: number }>(
      "select position, count(*)::int as n from chapters where book_id = $1 group by position order by position",
      [book.id],
    );
    expect(positions.rows.map((row) => row.position)).toEqual([0, 1, 2]);
    expect(positions.rows.every((row) => row.n === 1)).toBe(true);
  });

  it("команды /chapter_up и /chapter_down переставляют активную главу", async () => {
    const author = await createAuthor(app, 610_010);
    const book = await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Первая");
    const second = await addChapter(author, "Вторая");
    await addChapter(author, "Третья");
    await app.chapters.setActiveChapter(author.id, second);

    await router.handle(textEvent(profileOf(author), "/chapter_up"));
    expect(await chapterTitles(book.id)).toEqual(["Вторая", "Первая", "Третья"]);

    await router.handle(textEvent(profileOf(author), "/chapter_down"));
    expect(await chapterTitles(book.id)).toEqual(["Первая", "Вторая", "Третья"]);
  });

  it("/chapter_switch выбирает главу по номеру и названию", async () => {
    const author = await createAuthor(app, 610_011);
    const book = await app.books.createBook(author.id, "Роман");
    const first = await addChapter(author, "Пролог");
    await addChapter(author, "Эпилог");

    await router.handle(textEvent(profileOf(author), "/chapter_switch 2"));
    expect(messaging.lastMessage()?.text).toContain("Активная глава");
    expect(await activeChapterId(book.id)).not.toBe(first);

    await router.handle(textEvent(profileOf(author), "/chapter_switch  пролог "));
    expect(await activeChapterId(book.id)).toBe(first);
    expect(messaging.lastMessage()?.text).toContain("«Пролог»");
  });

  it("/chapter_switch без аргумента и с неизвестным названием не меняет выбор", async () => {
    const author = await createAuthor(app, 610_012);
    const book = await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Пролог");
    const second = await addChapter(author, "Эпилог");

    await router.handle(textEvent(profileOf(author), "/chapter_switch"));
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_SWITCH_USAGE);

    await router.handle(textEvent(profileOf(author), "/chapter_switch Неизвестная"));
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_NOT_FOUND);
    expect(await activeChapterId(book.id)).toBe(second);
  });

  it("кнопка выбора сохраняет активную главу в book_settings после перезапуска", async () => {
    const author = await createAuthor(app, 610_013);
    const book = await app.books.createBook(author.id, "Роман");
    const first = await addChapter(author, "Первая");
    const second = await addChapter(author, "Вторая");

    // Порядок и выбор меняются кнопками и должны жить в базе, а не в памяти.
    await router.handle(
      callbackEvent(profileOf(author), chapterMoveCallback(second, "up"), "cb-move"),
    );
    await addChapter(author, "Третья");
    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(first), "cb-select"),
    );
    expect(messaging.answered.at(-1)?.callbackId).toBe("cb-select");
    expect(messaging.answered.at(-1)?.text).toBeUndefined();
    expect(await activeChapterId(book.id)).toBe(first);

    const restarted = app.restart();
    const restartedRouter = createRouter({
      authors: restarted.authors,
      books: restarted.books,
      chapters: restarted.chapters,
      dictation: createTestDictation({
        app: restarted,
        messaging,
        logger: createSilentLogger(),
      }).service,
      edits: createFakeEditService(),
      exporter: createFakeExportService(),
      messaging,
      logger: createSilentLogger(),
    });
    await restartedRouter.handle(textEvent(profileOf(author), "/chapters"));

    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("1. ▫️ «Вторая»");
    expect(text).toContain("2. ✅ «Первая» — 0 слов — активная");
    expect(text).toContain("3. ▫️ «Третья»");
    expect(await activeChapterId(book.id)).toBe(first);
  });

  it("кнопки меню открывают главы, структуру и подсказку новой главы", async () => {
    const author = await createAuthor(app, 610_014);
    await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Первая");

    await router.handle(callbackEvent(profileOf(author), "menu:chapters", "cb-chapters"));
    expect(messaging.lastMessage()?.text).toContain("Главы книги «Роман»");

    await router.handle(callbackEvent(profileOf(author), "menu:structure", "cb-structure"));
    expect(messaging.lastMessage()?.text).toContain("Структура книги «Роман»");

    await router.handle(callbackEvent(profileOf(author), "menu:chapter_new", "cb-new"));
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_NEW_USAGE);
  });

  it("одноимённые главы требуют выбора кнопкой", async () => {
    const author = await createAuthor(app, 610_015);
    await app.books.createBook(author.id, "Роман");
    await addChapter(author, "Глава");
    await addChapter(author, "Глава");

    await router.handle(textEvent(profileOf(author), "/chapter_switch Глава"));
    expect(messaging.lastMessage()?.text).toBe(AMBIGUOUS_CHAPTER_TITLE);
    expect(keyboardData(messaging.lastMessage()?.keyboard).length).toBeGreaterThan(0);

    await router.handle(textEvent(profileOf(author), "/chapters"));
    expect(messaging.lastMessage()?.text).toContain("2. ✅ «Глава»");
  });

  it("неизвестная команда по-прежнему подсказывает /help", async () => {
    const author = await createAuthor(app, 610_016);
    await router.handle(textEvent(profileOf(author), "/chapter_unknown"));
    expect(messaging.lastMessage()?.text).toBe(UNKNOWN_COMMAND);
  });
});

describe("router: изоляция глав и подделанные callback-данные", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;
  let router: Router;

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
    router = buildRouter(app, messaging, logger);
  });

  afterEach(async () => {
    await app.close();
  });

  it("чужая глава по callback отклоняется без изменения данных", async () => {
    const owner = await createAuthor(app, 620_001, "owner");
    const stranger = await createAuthor(app, 620_002, "stranger");
    const ownerBook = await app.books.createBook(owner.id, "Книга владельца");
    const added = await app.chapters.addChapter(owner.id, { title: "Секретная глава" });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    const ownerChapter = added.chapter;
    const strangerBook = await app.books.createBook(stranger.id, "Книга гостя");
    const forged = chapterSelectCallback(ownerChapter.id);

    await router.handle(callbackEvent(profileOf(stranger), forged, "cb-forged"));

    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-forged",
      text: CHAPTER_NOT_FOUND,
    });
    expect(messaging.lastMessage()?.text).toBe(CHAPTER_NOT_FOUND);
    expect(
      (await app.database.pool.query<{ active_chapter_id: string | null }>(
        "select active_chapter_id from book_settings where book_id = $1",
        [ownerBook.id],
      )).rows[0]?.active_chapter_id,
    ).toBe(ownerChapter.id);
    expect(
      (await app.database.pool.query<{ book_id: string }>(
        "select book_id from book_settings where book_id = $1",
        [strangerBook.id],
      )).rows,
    ).toEqual([]);

    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(ownerChapter.id);
    expect(logDump).not.toContain(forged);
    expect(logDump).not.toContain("Секретная глава");
  });

  it("чужая перестановка не меняет порядок владельца", async () => {
    const owner = await createAuthor(app, 620_003, "owner");
    const stranger = await createAuthor(app, 620_004, "stranger");
    const ownerBook = await app.books.createBook(owner.id, "Книга владельца");
    const first = await app.chapters.addChapter(owner.id, { title: "Первая" });
    const second = await app.chapters.addChapter(owner.id, { title: "Вторая" });
    if (first.kind !== "created" || second.kind !== "created") {
      throw new Error("главы не созданы");
    }
    await app.books.createBook(stranger.id, "Книга гостя");

    await router.handle(
      callbackEvent(
        profileOf(stranger),
        chapterMoveCallback(second.chapter.id, "up"),
        "cb-forged-move",
      ),
    );

    expect(messaging.answered.at(-1)?.text).toBe(CHAPTER_NOT_FOUND);
    const rows = await app.database.pool.query<{ title: string; position: number }>(
      "select title, position from chapters where book_id = $1 order by position asc",
      [ownerBook.id],
    );
    expect(rows.rows).toEqual([
      { title: "Первая", position: 0 },
      { title: "Вторая", position: 1 },
    ]);
  });

  it("подделанный формат callback не выполняет действие и не логирует payload", async () => {
    const author = await createAuthor(app, 620_005);
    await app.books.createBook(author.id, "Книга");
    const added = await app.chapters.addChapter(author.id, { title: "Глава" });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    const malicious = "ch:sel:../../etc/passwd";

    await router.handle(callbackEvent(profileOf(author), malicious, "cb-bad"));

    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-bad",
      text: CALLBACK_OUTDATED,
    });
    expect(messaging.lastMessage()?.text).toBe(CALLBACK_OUTDATED);
    expect((await app.chapters.getActiveChapter(author.id))?.id).toBe(added.chapter.id);
    const structure = await app.chapters.getStructure(author.id);
    expect(structure?.chapters).toHaveLength(1);
    expect(structure?.chapters[0]?.position).toBe(0);
    expect(JSON.stringify(logger.entries)).not.toContain(malicious);
  });

  it("/chapters показывает только главы активной книги владельца", async () => {
    const owner = await createAuthor(app, 620_006, "owner");
    const stranger = await createAuthor(app, 620_007, "stranger");
    await app.books.createBook(owner.id, "Книга владельца");
    const added = await app.chapters.addChapter(owner.id, { title: "Глава владельца" });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    await app.books.createBook(stranger.id, "Книга гостя");
    await app.chapters.addChapter(stranger.id, { title: "Глава гостя" });

    await router.handle(textEvent(profileOf(stranger), "/chapters"));

    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("Глава гостя");
    expect(text).not.toContain("Глава владельца");
    expect(text).not.toContain("Книга владельца");
  });

  it("кнопка главы из неактивной книги не меняет активную книгу и выбор", async () => {
    const author = await createAuthor(app, 620_008);
    const firstBook = await app.books.createBook(author.id, "Первая книга");
    const firstChapter = await app.chapters.addChapter(author.id, {
      title: "Глава первой",
    });
    const secondBook = await app.books.createBook(author.id, "Вторая книга");
    const secondChapter = await app.chapters.addChapter(author.id, {
      title: "Глава второй",
    });
    if (firstChapter.kind !== "created" || secondChapter.kind !== "created") {
      throw new Error("главы не созданы");
    }

    await router.handle(
      callbackEvent(
        profileOf(author),
        chapterSelectCallback(firstChapter.chapter.id),
        "cb-stale",
      ),
    );

    expect(messaging.answered.at(-1)?.text).toBe(CHAPTER_NOT_FOUND);
    const firstSettings = await app.database.pool.query<{ active_chapter_id: string | null }>(
      "select active_chapter_id from book_settings where book_id = $1",
      [firstBook.id],
    );
    const secondSettings = await app.database.pool.query<{ active_chapter_id: string | null }>(
      "select active_chapter_id from book_settings where book_id = $1",
      [secondBook.id],
    );
    expect(firstSettings.rows[0]?.active_chapter_id).toBe(firstChapter.chapter.id);
    expect(secondSettings.rows[0]?.active_chapter_id).toBe(secondChapter.chapter.id);
    expect((await app.books.getActiveBook(author.id))?.id).toBe(secondBook.id);
  });

  it("callback главы без активной книги просит создать или выбрать книгу", async () => {
    const author = await createAuthor(app, 620_009);

    await router.handle(
      callbackEvent(profileOf(author), chapterSelectCallback(randomUUID()), "cb-no-book"),
    );

    expect(messaging.answered.at(-1)?.text).toBe(CHAPTERS_NO_ACTIVE_BOOK);
    expect(messaging.lastMessage()?.text).toBe(CHAPTERS_NO_ACTIVE_BOOK);
  });
});
