import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bookSwitchCallback, parseCallbackData } from "../src/adapters/telegram/callback-data.js";
import {
  BOOKS_EMPTY,
  BOOK_NOT_FOUND,
  BOOK_NEW_USAGE,
  BOOK_SWITCH_USAGE,
  CALLBACK_OUTDATED,
  HELP_TEXT,
  PENDING_NO_BOOKS,
  UNKNOWN_COMMAND,
  pendingSavedText,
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

const CHAT_ID = 900_001;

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
  callbackId = "callback-1",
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
  const dictation = createTestDictation({ app, messaging, logger });
  return createRouter({
    authors: app.authors,
    books: app.books,
    chapters: app.chapters,
    dictation: dictation.service,
    edits: createFakeEditService(),
    exporter: createFakeExportService(),
    messaging,
    logger,
  });
}

describe("router: /start и /help", () => {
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

  it("/start заводит автора и показывает главное меню с русскими кнопками", async () => {
    const profile: AuthorProfile = {
      telegramId: 500_001,
      username: "ivan",
      firstName: "Иван",
    };
    expect(await app.authors.findByTelegramId(profile.telegramId)).toBeNull();

    await router.handle(textEvent(profile, "/start"));

    const author = await app.authors.findByTelegramId(profile.telegramId);
    expect(author).not.toBeNull();
    expect(author?.username).toBe("ivan");

    const message = messaging.lastMessage();
    expect(message?.chatId).toBe(CHAT_ID);
    expect(message?.text).toContain("Здравствуйте, Иван");
    expect(message?.text).toContain("/book_new");
    const labels = (message?.keyboard ?? []).flat().map((button) => button.text);
    expect(labels).toEqual(
      expect.arrayContaining(["📚 Мои книги", "➕ Новая книга", "❓ Помощь"]),
    );
  });

  it("повторный /start не создаёт второго автора", async () => {
    const profile: AuthorProfile = {
      telegramId: 500_002,
      username: null,
      firstName: null,
    };

    await router.handle(textEvent(profile, "/start"));
    await router.handle(textEvent(profile, "/start"));

    const rows = await app.database.pool.query<{ id: string }>(
      "select id from authors where telegram_id = $1",
      [profile.telegramId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(messaging.sent[0]?.text).toContain("Здравствуйте!");
  });

  it("/help перечисляет команды и кнопки по-русски", async () => {
    const author = await createAuthor(app, 500_003);
    await router.handle(textEvent(profileOf(author), "/help"));

    const text = messaging.lastMessage()?.text ?? "";
    for (const expected of [
      "/start",
      "/help",
      "/book_new",
      "/books",
      "/book_switch",
      "Мои книги",
      "Новая книга",
      "Помощь",
      "Кнопки",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(text).toBe(HELP_TEXT);
  });
});

describe("router: создание и список книг", () => {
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

  it("/book_new создаёт книгу и делает её активной", async () => {
    const author = await createAuthor(app, 510_001);

    await router.handle(textEvent(profileOf(author), "/book_new  Моя книга "));

    const list = await app.books.listBooks(author.id);
    expect(list.books.map((book) => book.title)).toEqual(["Моя книга"]);
    expect(list.activeBookId).toBe(list.books[0]?.id);
    expect(messaging.lastMessage()?.text).toContain("«Моя книга»");
    expect(messaging.lastMessage()?.text).toContain("активной");
  });

  it("пустое название отклоняется с подсказкой, книга не создаётся", async () => {
    const author = await createAuthor(app, 510_002);

    await router.handle(textEvent(profileOf(author), "/book_new"));
    expect(messaging.lastMessage()?.text).toContain("Укажите название книги");
    expect(messaging.lastMessage()?.text).toContain("/book_new Название");

    await router.handle(textEvent(profileOf(author), "/book_new     "));
    expect(messaging.lastMessage()?.text).toBe(BOOK_NEW_USAGE);

    expect((await app.books.listBooks(author.id)).books).toEqual([]);
  });

  it("слишком длинное название отклоняется с подсказкой", async () => {
    const author = await createAuthor(app, 510_003);

    await router.handle(
      textEvent(profileOf(author), `/book_new ${"я".repeat(201)}`),
    );

    const text = messaging.lastMessage()?.text ?? "";
    expect(text).toContain("200");
    expect(text).toContain("/book_new Название");
    expect((await app.books.listBooks(author.id)).books).toEqual([]);
  });

  it("/books показывает только книги владельца с отметкой активной", async () => {
    const first = await createAuthor(app, 510_004, "first");
    const second = await createAuthor(app, 510_005, "second");
    await app.books.createBook(first.id, "Книга первого");
    await app.books.createBook(second.id, "Первая второго");
    const active = await app.books.createBook(second.id, "Вторая второго");

    await router.handle(textEvent(profileOf(second), "/books"));

    const message = messaging.lastMessage();
    const text = message?.text ?? "";
    expect(text).toContain("Первая второго");
    expect(text).toContain("Вторая второго");
    expect(text).not.toContain("Книга первого");
    expect(text).toContain("✅");
    expect(text).toContain("активная");

    const bookIds = (message?.keyboard ?? [])
      .flat()
      .map((button) => parseCallbackData(button.data))
      .map((action) => (action?.kind === "book-switch" ? action.bookId : null));
    expect(bookIds).toContain(active.id);
    expect(bookIds).not.toContain(
      (await app.books.listBooks(first.id)).books[0]?.id,
    );
  });

  it("/books без книг показывает пустое состояние и меню", async () => {
    const author = await createAuthor(app, 510_006);

    await router.handle(textEvent(profileOf(author), "/books"));

    expect(messaging.lastMessage()?.text).toBe(BOOKS_EMPTY);
    expect(messaging.lastMessage()?.keyboard).toBeDefined();
  });
});

describe("router: переключение активной книги", () => {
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

  it("кнопка book:switch меняет активную книгу и отвечает на callback", async () => {
    const author = await createAuthor(app, 520_001);
    const first = await app.books.createBook(author.id, "Первая");
    await app.books.createBook(author.id, "Вторая");

    await router.handle(
      callbackEvent(profileOf(author), bookSwitchCallback(first.id), "cb-1"),
    );

    expect((await app.books.getActiveBook(author.id))?.id).toBe(first.id);
    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-1",
      text: undefined,
    });
    expect(messaging.lastMessage()?.text).toContain("«Первая»");
  });

  it("/book_switch переключает по номеру и по названию", async () => {
    const author = await createAuthor(app, 520_002);
    const first = await app.books.createBook(author.id, "Первая");
    const second = await app.books.createBook(author.id, "Вторая");

    await router.handle(textEvent(profileOf(author), "/book_switch 1"));
    expect((await app.books.getActiveBook(author.id))?.id).toBe(first.id);

    await router.handle(textEvent(profileOf(author), "/book_switch вторая"));
    expect((await app.books.getActiveBook(author.id))?.id).toBe(second.id);
  });

  it("название книги текстом тоже переключает активную книгу", async () => {
    const author = await createAuthor(app, 520_003);
    const first = await app.books.createBook(author.id, "Черновик");
    await app.books.createBook(author.id, "Роман");

    await router.handle(textEvent(profileOf(author), "  черновик "));

    expect((await app.books.getActiveBook(author.id))?.id).toBe(first.id);
  });

  it("/book_switch без аргумента просит название или номер", async () => {
    const author = await createAuthor(app, 520_004);
    await app.books.createBook(author.id, "Книга");

    await router.handle(textEvent(profileOf(author), "/book_switch"));

    expect(messaging.lastMessage()?.text).toBe(BOOK_SWITCH_USAGE);
  });

  it("неизвестный номер и неизвестное название дают «Книга не найдена.»", async () => {
    const author = await createAuthor(app, 520_005);
    await app.books.createBook(author.id, "Книга");

    await router.handle(textEvent(profileOf(author), "/book_switch 99"));
    expect(messaging.lastMessage()?.text).toBe(BOOK_NOT_FOUND);

    await router.handle(textEvent(profileOf(author), "/book_switch Другая"));
    expect(messaging.lastMessage()?.text).toBe(BOOK_NOT_FOUND);
  });

  it("неизвестная команда подсказывает /help, а голосовое откладывается без главы", async () => {
    const author = await createAuthor(app, 520_006);

    await router.handle(textEvent(profileOf(author), "/unknown"));
    expect(messaging.lastMessage()?.text).toBe(UNKNOWN_COMMAND);

    await router.handle({
      author: profileOf(author),
      chatId: CHAT_ID,
      text: null,
      voice: { fileId: "voice-1", durationSec: 3, mimeType: "audio/ogg", fileSizeBytes: 4 },
      callback: null,
    });
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(pendingSavedText(2, 60));
    expect(reply).toContain(PENDING_NO_BOOKS);
    expect(messaging.documents).toEqual([]);
  });
});

describe("router: подделанные callback-данные", () => {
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

  it("чужая книга даёт «Книга не найдена.» и не меняет данные", async () => {
    const owner = await createAuthor(app, 530_001, "owner");
    const stranger = await createAuthor(app, 530_002, "stranger");
    const ownerBook = await app.books.createBook(owner.id, "Книга владельца");
    const strangerBook = await app.books.createBook(stranger.id, "Книга гостя");
    const forgedData = bookSwitchCallback(ownerBook.id);

    await router.handle(
      callbackEvent(profileOf(stranger), forgedData, "cb-forged"),
    );

    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-forged",
      text: BOOK_NOT_FOUND,
    });
    expect(messaging.lastMessage()?.text).toBe(BOOK_NOT_FOUND);
    expect((await app.books.getActiveBook(stranger.id))?.id).toBe(strangerBook.id);
    expect((await app.books.getActiveBook(owner.id))?.id).toBe(ownerBook.id);

    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(ownerBook.id);
    expect(logDump).not.toContain(forgedData);
    expect(logDump).not.toContain("Книга владельца");
  });

  it("неизвестный UUID даёт тот же ответ без раскрытия данных", async () => {
    const author = await createAuthor(app, 530_003);
    const active = await app.books.createBook(author.id, "Моя книга");
    const unknown = randomUUID();

    await router.handle(
      callbackEvent(profileOf(author), bookSwitchCallback(unknown), "cb-unknown"),
    );

    expect(messaging.answered.at(-1)?.text).toBe(BOOK_NOT_FOUND);
    expect(messaging.lastMessage()?.text).toBe(BOOK_NOT_FOUND);
    expect((await app.books.getActiveBook(author.id))?.id).toBe(active.id);
    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(unknown);
  });

  it("невалидный формат callback не выполняет действие и не логирует payload", async () => {
    const author = await createAuthor(app, 530_004);
    const active = await app.books.createBook(author.id, "Моя книга");
    const malicious = "../../etc/passwd";

    await router.handle(
      callbackEvent(profileOf(author), `book:switch:${malicious}`, "cb-bad"),
    );

    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-bad",
      text: CALLBACK_OUTDATED,
    });
    expect(messaging.lastMessage()?.text).toBe(CALLBACK_OUTDATED);
    expect((await app.books.getActiveBook(author.id))?.id).toBe(active.id);
    expect(JSON.stringify(logger.entries)).not.toContain(malicious);
  });

  it("в логи не попадают текст сообщения и название рукописи", async () => {
    const author = await createAuthor(app, 530_005);
    const secretTitle = "Секретная рукопись";

    await router.handle(
      textEvent(profileOf(author), `/book_new ${secretTitle}`),
    );
    await router.handle(textEvent(profileOf(author), "произвольный текст"));

    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(secretTitle);
    expect(logDump).not.toContain("произвольный текст");
  });

  it("кнопки меню работают через callback и отвечают на нажатие", async () => {
    const author = await createAuthor(app, 530_006);
    await app.books.createBook(author.id, "Книга");

    await router.handle(callbackEvent(profileOf(author), "menu:books", "cb-menu"));
    expect(messaging.answered.at(-1)?.callbackId).toBe("cb-menu");
    expect(messaging.lastMessage()?.text).toContain("Книга");

    await router.handle(callbackEvent(profileOf(author), "menu:help", "cb-help"));
    expect(messaging.lastMessage()?.text).toBe(HELP_TEXT);

    await router.handle(callbackEvent(profileOf(author), "menu:new", "cb-new"));
    expect(messaging.lastMessage()?.text).toBe(BOOK_NEW_USAGE);
  });
});
