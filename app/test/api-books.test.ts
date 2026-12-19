/**
 * HTTP-контракт книг TMA (T-003): `GET /api/books`, `POST /api/books`,
 * `POST /api/books/:bookId/activate` (specs/003-tma/plan.md §4.2).
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem` и фейковой `initData`:
 * сеть, Telegram, токены и `.env` не нужны. Владелец всегда берётся из
 * подписи, поэтому «два автора» — это две подписи с разными `user.id`.
 *
 * Проверяются: пустой список, фильтр по владельцу, создание с нормализацией и
 * валидацией, `Idempotency-Key` (повтор, параллельный дубль, отсутствие ключа),
 * переключение активной книги, одинаковый `404` на чужой/несуществующий id,
 * сохранение активной книги в `author_settings` (повторный запрос, новый пул,
 * рестарт, бот и диктовка) и матрица двух авторов.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  booksResponseSchema,
  bookResponseSchema,
  renameBookResponseSchema,
} from "../src/api/contracts.js";
import type { Author, AuthorProfile, IncomingEvent } from "../src/domain/types.js";
import type { BookService } from "../src/services/books.js";
import { createRouter } from "../src/services/router.js";
import { createTestDictation, createFakeAsr, createFakeLlm } from "./helpers/dictation.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import {
  createFakeMessagingPort,
  createSilentLogger,
} from "./helpers/messaging.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_810_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 810_001;
const BOB = 810_002;
const CHAT_ID = 910_001;

function initDataFor(
  telegramId = ALICE,
  overrides: Parameters<typeof buildSignedInitData>[0] = {},
): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
    ...overrides,
  });
}

function authHeaders(telegramId = ALICE): Record<string, string> {
  return { "x-telegram-init-data": initDataFor(telegramId) };
}

async function getBooks(
  server: TestServer,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books`, { headers: authHeaders(telegramId) });
}

interface PostOptions {
  /** `undefined` — заголовок не отправляется вовсе. */
  key?: string;
  telegramId?: number;
}

function postBooks(
  server: TestServer,
  body: unknown,
  options: PostOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    ...authHeaders(options.telegramId ?? ALICE),
    origin: TEST_PUBLIC_URL,
    "content-type": "application/json",
  };
  if (options.key !== undefined) {
    headers["idempotency-key"] = options.key;
  }
  return fetch(`${server.baseUrl}/api/books`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function activateBook(
  server: TestServer,
  bookId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books/${bookId}/activate`, {
    method: "POST",
    headers: { ...authHeaders(telegramId), origin: TEST_PUBLIC_URL },
  });
}

/** `DELETE /api/books/:bookId` без `Idempotency-Key`: ключ для удаления не нужен. */
function deleteBook(
  server: TestServer,
  bookId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books/${bookId}`, {
    method: "DELETE",
    headers: { ...authHeaders(telegramId), origin: TEST_PUBLIC_URL },
  });
}

/** `PATCH /api/books/:bookId`: переименование без `Idempotency-Key`. */
function renameBook(
  server: TestServer,
  bookId: string,
  body: unknown,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books/${bookId}`, {
    method: "PATCH",
    headers: {
      ...authHeaders(telegramId),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function addChapter(
  app: TestApp,
  ownerId: string,
  bookId: string,
  title: string,
): Promise<{ id: string; title: string }> {
  const result = await app.chapters.addChapter(ownerId, { title, bookId });
  if (result.kind !== "created") {
    throw new Error("глава не создана");
  }
  return result.chapter;
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function errorOf(body: Record<string, unknown>): {
  code?: unknown;
  message?: unknown;
} {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown; message?: unknown })
    : {};
}

const CYRILLIC = /[А-Яа-яЁё]/;

async function countRows(app: TestApp, table: string): Promise<number> {
  const result = await app.database.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table}`,
  );
  return result.rows[0]?.n ?? 0;
}

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

/**
 * Сервис книг с «замораживанием» первого создания: нужен детерминированный
 * параллельный дубль, иначе второй запрос успевает увидеть уже готовый ответ.
 */
function gatedBooks(inner: BookService): {
  service: BookService;
  started: Promise<void>;
  release(): void;
} {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signalStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let held = false;
  return {
    service: {
      ...inner,
      async createBook(ownerId, title) {
        if (!held) {
          held = true;
          signalStarted();
          await gate;
        }
        return inner.createBook(ownerId, title);
      },
    },
    started,
    release: () => release(),
  };
}

describe("TMA: API книг", () => {
  let app: TestApp;
  let server: TestServer;
  let alice: Author;
  let bob: Author;

  beforeEach(async () => {
    app = await createTestApp();
    alice = await app.authors.ensureAuthor({
      telegramId: ALICE,
      username: "sofia",
      firstName: "София",
    });
    bob = await app.authors.ensureAuthor({
      telegramId: BOB,
      username: "other",
      firstName: "Другой",
    });
    server = await startTestServer({ app, now: () => NOW_MS });
  });

  afterEach(async () => {
    await server.close();
    await app.close();
  });

  describe("GET /api/books", () => {
    it("пустой список — валидное состояние, а не ошибка", async () => {
      const response = await getBooks(server);

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await readContract(booksResponseSchema, response);
      expect(body).toEqual({ books: [], activeBookId: null });
    });

    it("показывает книги владельца с признаком активной и activeBookId", async () => {
      const first = await app.books.createBook(alice.id, "Первая");
      const second = await app.books.createBook(alice.id, "Вторая");

      const body = await readContract(booksResponseSchema, await getBooks(server));

      expect(body.books.map((book) => book.title)).toEqual(["Первая", "Вторая"]);
      expect(body.activeBookId).toBe(second.id);
      expect(body.books.map((book) => book.isActive)).toEqual([false, true]);
      expect(body.books[0]?.id).toBe(first.id);
      // Внутренние поля владельца наружу не попадают.
      expect(JSON.stringify(body)).not.toContain(alice.id);
      expect(JSON.stringify(body)).not.toContain(String(ALICE));
    });

    it("не показывает книги другого автора и игнорирует ownerId в query", async () => {
      await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");

      const response = await fetch(
        `${server.baseUrl}/api/books?ownerId=${bob.id}&telegramId=${BOB}`,
        { headers: authHeaders(ALICE) },
      );
      const body = await readContract(booksResponseSchema, response);

      expect(response.status).toBe(200);
      expect(body).toEqual({ books: [], activeBookId: null });
      expect(JSON.stringify(body)).not.toContain("ЧУЖАЯ-КНИГА");
    });
  });

  describe("POST /api/books", () => {
    it("создаёт книгу с обрезанным названием и делает её активной", async () => {
      const key = randomUUID();
      const response = await postBooks(server, { title: "  Моя книга  " }, { key });

      expect(response.status).toBe(201);
      const body = await readContract(bookResponseSchema, response);
      expect(body.book.title).toBe("Моя книга");
      expect(body.book.isActive).toBe(true);
      expect(body.activeBookId).toBe(body.book.id);

      const list = await readContract(booksResponseSchema, await getBooks(server));
      expect(list.activeBookId).toBe(body.book.id);
      expect(list.books).toHaveLength(1);

      const settings = await app.database.pool.query<{
        active_book_id: string | null;
      }>("select active_book_id from author_settings where author_id = $1", [
        alice.id,
      ]);
      expect(settings.rows[0]?.active_book_id).toBe(body.book.id);

      // В ответе нет внутренних полей и введённого «сырого» названия.
      const text = JSON.stringify(body);
      expect(text).not.toContain("ownerId");
      expect(text).not.toContain(alice.id);
      expect(text).not.toContain("  Моя книга  ");
    });

    it("принимает название из 1 и 200 символов", async () => {
      const short = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Я" }, { key: randomUUID() }),
      );
      expect(short.book.title).toBe("Я");

      const long = await readContract(
        bookResponseSchema,
        await postBooks(
          server,
          { title: `  ${"x".repeat(200)}  ` },
          { key: randomUUID() },
        ),
      );
      expect(long.book.title).toHaveLength(200);
    });

    it("ошибка валидации — 400 с русским текстом и без создания книги", async () => {
      const cases: { body: unknown; message: string }[] = [
        { body: {}, message: "Введите название книги." },
        { body: { title: "   " }, message: "Введите название книги." },
        { body: { title: 42 }, message: "Введите название книги." },
        { body: { title: "x".repeat(201) }, message: "Название книги длиннее 200 символов." },
        { body: null, message: "Некорректный запрос." },
        { body: ["Книга"], message: "Некорректный запрос." },
      ];

      for (const { body: requestBody, message } of cases) {
        const response = await postBooks(server, requestBody, { key: randomUUID() });
        const text = await response.text();
        const parsed = JSON.parse(text) as Record<string, unknown>;

        expect(response.status, JSON.stringify(requestBody)).toBe(400);
        expect(errorOf(parsed), JSON.stringify(requestBody)).toEqual({
          code: "validation_error",
          message,
        });
        expect(message).toMatch(CYRILLIC);
        // Введённое название не эхом возвращается: клиент хранит его сам.
        expect(text).not.toContain("x".repeat(201));
      }

      expect(await countRows(app, "books")).toBe(0);
      // Ключ освобождён: неуспешный запрос не занимает `api_requests`.
      expect(await countRows(app, "api_requests")).toBe(0);
    });

    it("без Idempotency-Key отвечает 400 и не создаёт книгу", async () => {
      const response = await postBooks(server, { title: "Книга" });
      const body = await jsonOf(response);

      expect(response.status).toBe(400);
      expect(errorOf(body)).toEqual({
        code: "validation_error",
        message: "Не хватает ключа идемпотентности.",
      });
      expect(await countRows(app, "books")).toBe(0);
    });

    it("повтор с тем же Idempotency-Key возвращает ту же книгу", async () => {
      const key = randomUUID();
      const first = await postBooks(server, { title: "Книга" }, { key });
      const second = await postBooks(server, { title: "Книга" }, { key });

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(await jsonOf(second)).toEqual(await jsonOf(first));
      expect(await countRows(app, "books")).toBe(1);

      const stored = await app.database.pool.query<{ status: number }>(
        "select status from api_requests",
      );
      expect(Number(stored.rows[0]?.status)).toBe(201);
    });

    it("разные ключи создают разные книги", async () => {
      const first = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Книга" }, { key: randomUUID() }),
      );
      const second = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Книга" }, { key: randomUUID() }),
      );

      expect(second.book.id).not.toBe(first.book.id);
      expect(await countRows(app, "books")).toBe(2);
    });

    it("параллельный дубль не создаёт вторую книгу", async () => {
      const key = randomUUID();
      const responses = await Promise.all([
        postBooks(server, { title: "Книга" }, { key }),
        postBooks(server, { title: "Книга" }, { key }),
      ]);

      const statuses = responses.map((response) => response.status).sort();
      // Один запрос создаёт книгу, второй получает готовый ответ или 409 busy.
      expect(statuses[0]).toBe(201);
      for (const status of statuses) {
        expect([201, 409]).toContain(status);
      }
      expect(await countRows(app, "books")).toBe(1);
    });

    it("параллельный дубль при незавершённом создании получает 409 busy", async () => {
      const gate = gatedBooks(app.books);
      const booksServer = await startTestServer({
        app,
        books: gate.service,
        now: () => NOW_MS,
      });
      try {
        const key = randomUUID();
        const firstPromise = postBooks(booksServer, { title: "Книга" }, { key });
        await gate.started;

        const duplicate = await postBooks(booksServer, { title: "Книга" }, { key });
        expect(duplicate.status).toBe(409);
        expect(errorOf(await jsonOf(duplicate))["code"]).toBe("busy");

        gate.release();
        expect((await firstPromise).status).toBe(201);
        expect(await countRows(app, "books")).toBe(1);
      } finally {
        gate.release();
        await booksServer.close();
      }
    });
  });

  describe("POST /api/books/:bookId/activate", () => {
    it("переключает активную книгу владельца и возвращает её", async () => {
      const first = await app.books.createBook(alice.id, "Первая");
      const second = await app.books.createBook(alice.id, "Вторая");
      expect((await app.books.getActiveBook(alice.id))?.id).toBe(second.id);

      const response = await activateBook(server, first.id);
      expect(response.status).toBe(200);
      const body = await readContract(bookResponseSchema, response);
      expect(body.book.id).toBe(first.id);
      expect(body.book.isActive).toBe(true);
      expect(body.activeBookId).toBe(first.id);

      const list = await readContract(booksResponseSchema, await getBooks(server));
      expect(list.activeBookId).toBe(first.id);
      expect(list.books.map((book) => book.isActive)).toEqual([true, false]);
      expect((await app.books.getActiveBook(alice.id))?.id).toBe(first.id);
    });

    it("повторная активация той же книги идемпотентна", async () => {
      const book = await app.books.createBook(alice.id, "Книга");

      const first = await activateBook(server, book.id);
      const second = await activateBook(server, book.id);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(await jsonOf(second)).toEqual(await jsonOf(first));
      expect(await countRows(app, "books")).toBe(1);
      const settings = await app.database.pool.query<{ n: number }>(
        "select count(*)::int as n from author_settings where author_id = $1",
        [alice.id],
      );
      expect(settings.rows[0]?.n).toBe(1);
    });

    it("чужой и несуществующий id дают одинаковый 404 без названий и id", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");
      const aliceBook = await app.books.createBook(alice.id, "СВОЯ-КНИГА");

      const foreign = await activateBook(server, bobBook.id);
      const missing = await activateBook(server, randomUUID());
      const malformed = await activateBook(server, "not-a-uuid");

      const bodies = await Promise.all(
        [foreign, missing, malformed].map((response) => jsonOf(response)),
      );
      for (const [index, response] of [foreign, missing, malformed].entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index], `случай ${index}`).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[0]).toEqual(bodies[2]);

      const text = JSON.stringify(bodies);
      expect(text).not.toContain("ЧУЖАЯ-КНИГА");
      expect(text).not.toContain(bobBook.id);
      expect(text).not.toContain(bob.id);

      // Активные книги обоих авторов не изменились.
      expect((await app.books.getActiveBook(alice.id))?.id).toBe(aliceBook.id);
      expect((await app.books.getActiveBook(bob.id))?.id).toBe(bobBook.id);
    });

    it("на неподдерживаемый метод отвечает 405 с Allow", async () => {
      const book = await app.books.createBook(alice.id, "Книга");

      const listPut = await fetch(`${server.baseUrl}/api/books`, {
        method: "PUT",
        headers: { ...authHeaders(ALICE), origin: TEST_PUBLIC_URL },
      });
      const activateGet = await fetch(
        `${server.baseUrl}/api/books/${book.id}/activate`,
        { headers: authHeaders(ALICE) },
      );
      const deletePut = await fetch(`${server.baseUrl}/api/books/${book.id}`, {
        method: "PUT",
        headers: { ...authHeaders(ALICE), origin: TEST_PUBLIC_URL },
      });

      expect(listPut.status).toBe(405);
      expect(listPut.headers.get("allow")).toBe("GET, POST");
      expect(activateGet.status).toBe(405);
      expect(activateGet.headers.get("allow")).toBe("POST");
      // `PATCH` и `DELETE` делят путь `/api/books/:bookId`.
      expect(deletePut.status).toBe(405);
      expect(deletePut.headers.get("allow")).toBe("PATCH, DELETE");
    });
  });

  describe("PATCH /api/books/:bookId", () => {
    it("переименовывает свою книгу: 200 { book } с фактическим isActive и без служебных полей", async () => {
      const first = await app.books.createBook(alice.id, "ПЕРВАЯ-КНИГА");
      const second = await app.books.createBook(alice.id, "ВТОРАЯ-КНИГА");

      const response = await renameBook(server, first.id, {
        title: "  НОВОЕ\nНАЗВАНИЕ  ",
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const raw = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(raw)).toEqual(["book"]);
      const body = renameBookResponseSchema.parse(raw);
      expect(body.book).toEqual({
        id: first.id,
        title: "НОВОЕ НАЗВАНИЕ",
        isActive: false,
        createdAt: first.createdAt.toISOString(),
      });
      const text = JSON.stringify(raw);
      for (const forbidden of [
        "ownerId",
        alice.id,
        "activeBookId",
        "ПЕРВАЯ-КНИГА",
        "  НОВОЕ\nНАЗВАНИЕ  ",
      ]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
      // Переименование неактивной книги не меняет активную.
      expect((await app.books.getActiveBook(alice.id))?.id).toBe(second.id);

      const activeResponse = await renameBook(server, second.id, {
        title: "ВТОРАЯ-НОВАЯ",
      });
      expect(activeResponse.status).toBe(200);
      const activeBody = renameBookResponseSchema.parse(
        await activeResponse.json(),
      );
      expect(activeBody.book.id).toBe(second.id);
      expect(activeBody.book.title).toBe("ВТОРАЯ-НОВАЯ");
      expect(activeBody.book.isActive).toBe(true);
      expect((await app.books.getActiveBook(alice.id))?.id).toBe(second.id);
    });

    it("не меняет главы, активную главу, черновики и данные второго автора; повтор идемпотентен", async () => {
      const bobBook = await app.books.createBook(bob.id, "КНИГА-БОБА-НЕ-ТРОГАТЬ");
      const bobChapter = await addChapter(
        app,
        bob.id,
        bobBook.id,
        "ГЛАВА-БОБА-НЕ-ТРОГАТЬ",
      );
      const book = await app.books.createBook(alice.id, "КНИГА-АЛИСЫ");
      await app.books.createBook(alice.id, "ВТОРАЯ-АЛИСЫ");
      const chapter = await addChapter(app, alice.id, book.id, "ГЛАВА-АЛИСЫ");
      const secondChapter = await addChapter(
        app,
        alice.id,
        book.id,
        "ВТОРАЯ-ГЛАВА-АЛИСЫ",
      );
      await app.books.switchActiveBook(alice.id, book.id);
      await app.chapters.setActiveChapter(alice.id, chapter.id);
      const linkedText = await app.repositories.dictationTexts.create(alice.id, {
        rawText: "ТЕКСТ-ДИКТОВКИ-НЕ-МЕНЯЕТСЯ",
        targetBookId: book.id,
        targetChapterId: chapter.id,
        createdAt: new Date(NOW_MS),
      });

      const chapterBefore = await app.repositories.chapters.findById(
        alice.id,
        chapter.id,
      );
      const secondChapterBefore = await app.repositories.chapters.findById(
        alice.id,
        secondChapter.id,
      );
      const bobBookBefore = await app.repositories.books.findById(
        bob.id,
        bobBook.id,
      );
      const bobChapterBefore = await app.repositories.chapters.findById(
        bob.id,
        bobChapter.id,
      );

      const first = await renameBook(server, book.id, {
        title: "  НОВОЕ-НАЗВАНИЕ-АЛИСЫ  ",
      });
      expect(first.status).toBe(200);
      const firstBody = renameBookResponseSchema.parse(await first.json());
      expect(firstBody.book).toEqual({
        id: book.id,
        title: "НОВОЕ-НАЗВАНИЕ-АЛИСЫ",
        isActive: true,
        createdAt: book.createdAt.toISOString(),
      });

      const repeated = await renameBook(server, book.id, {
        title: "НОВОЕ-НАЗВАНИЕ-АЛИСЫ",
      });
      expect(repeated.status).toBe(200);
      expect(renameBookResponseSchema.parse(await repeated.json())).toEqual(
        firstBody,
      );

      expect(
        await app.repositories.chapters.findById(alice.id, chapter.id),
      ).toEqual(chapterBefore);
      expect(
        await app.repositories.chapters.findById(alice.id, secondChapter.id),
      ).toEqual(secondChapterBefore);
      expect(
        await app.repositories.chapters.getActiveChapterId(alice.id, book.id),
      ).toBe(chapter.id);
      expect(await app.repositories.books.getActiveBookId(alice.id)).toBe(book.id);
      expect(
        await app.repositories.dictationTexts.findById(alice.id, linkedText.id),
      ).toEqual(linkedText);
      expect(
        await app.repositories.books.findById(bob.id, bobBook.id),
      ).toEqual(bobBookBefore);
      expect(
        await app.repositories.chapters.findById(bob.id, bobChapter.id),
      ).toEqual(bobChapterBefore);
      expect(await countRows(app, "books")).toBe(3);
      expect(await countRows(app, "chapters")).toBe(3);
      expect(await countRows(app, "dictation_texts")).toBe(1);
    });

    it("валидация названия: пустое, пробельное, >200 и переводы строк", async () => {
      const book = await app.books.createBook(alice.id, "ИСХОДНОЕ-НАЗВАНИЕ");
      const cases: { body: unknown; message: string }[] = [
        { body: {}, message: "Введите название книги." },
        { body: { title: "" }, message: "Введите название книги." },
        { body: { title: "   \n\t " }, message: "Введите название книги." },
        { body: { title: 42 }, message: "Введите название книги." },
        {
          body: { title: "x".repeat(201) },
          message: "Название книги длиннее 200 символов.",
        },
        { body: null, message: "Некорректный запрос." },
        { body: ["Книга"], message: "Некорректный запрос." },
      ];

      for (const { body, message } of cases) {
        const response = await renameBook(server, book.id, body);
        const text = await response.text();
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(JSON.parse(text), JSON.stringify(body)).toEqual({
          error: { code: "validation_error", message },
        });
        expect(text).not.toContain("ИСХОДНОЕ-НАЗВАНИЕ");
        expect(text).not.toContain("x".repeat(201));
        expect(text).not.toContain(book.id);
        expect(text).not.toContain(alice.id);
      }
      // 400 не меняет книгу.
      expect(
        (await app.repositories.books.findById(alice.id, book.id))?.title,
      ).toBe("ИСХОДНОЕ-НАЗВАНИЕ");

      const long = await renameBook(server, book.id, {
        title: `  ${"x".repeat(200)}  `,
      });
      expect(long.status).toBe(200);
      expect(
        renameBookResponseSchema.parse(await long.json()).book.title,
      ).toHaveLength(200);
      const multiline = await renameBook(server, book.id, {
        title: "Первая\nвторая\tстрока",
      });
      expect(multiline.status).toBe(200);
      expect(
        renameBookResponseSchema.parse(await multiline.json()).book.title,
      ).toBe("Первая вторая строка");
    });

    it("чужой, несуществующий и невалидный id дают одинаковый 404 без названий и id", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА-БОБА");
      const aliceBook = await app.books.createBook(alice.id, "КНИГА-АЛИСЫ");
      const bobBefore = await app.repositories.books.findById(bob.id, bobBook.id);
      const aliceBefore = await app.repositories.books.findById(
        alice.id,
        aliceBook.id,
      );
      const authorsBefore = await countRows(app, "authors");

      const responses = await Promise.all([
        renameBook(server, bobBook.id, { title: "ПОДМЕНА-ЧУЖОЙ" }),
        renameBook(server, randomUUID(), { title: "ПОДМЕНА-НЕТ" }),
        renameBook(server, "not-a-uuid", { title: "ПОДМЕНА-ФОРМАТ" }, 810_099),
        renameBook(server, aliceBook.id.replace(/-/g, ""), {
          title: "ПОДМЕНА-ФОРМАТ",
        }),
      ]);
      const bodies = await Promise.all(responses.map((response) => jsonOf(response)));
      for (const [index, response] of responses.entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index], `случай ${index}`).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      for (const body of bodies) {
        expect(body).toEqual(bodies[0]);
      }
      const text = JSON.stringify(bodies);
      for (const forbidden of [
        "ЧУЖАЯ-КНИГА-БОБА",
        "КНИГА-АЛИСЫ",
        "ПОДМЕНА-ЧУЖОЙ",
        "ПОДМЕНА-НЕТ",
        "ПОДМЕНА-ФОРМАТ",
        bobBook.id,
        aliceBook.id,
        bob.id,
        alice.id,
      ]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
      expect(await app.repositories.books.findById(bob.id, bobBook.id)).toEqual(
        bobBefore,
      );
      expect(
        await app.repositories.books.findById(alice.id, aliceBook.id),
      ).toEqual(aliceBefore);
      // Невалидный UUID отклонён до создания автора и записи в базу.
      expect(await countRows(app, "authors")).toBe(authorsBefore);
    });
  });

  describe("DELETE /api/books/:bookId", () => {
    it("удаляет книгу владельца: 204 без тела, каскад глав, сброс активной книги/главы и сохранность черновиков", async () => {
      const bobBook = await app.books.createBook(bob.id, "КНИГА-БОБА-НЕ-ТРОГАТЬ");
      const bobChapter = await addChapter(
        app,
        bob.id,
        bobBook.id,
        "ГЛАВА-БОБА-НЕ-ТРОГАТЬ",
      );
      const book = await app.books.createBook(alice.id, "УДАЛЯЕМАЯ-КНИГА");
      const firstChapter = await addChapter(
        app,
        alice.id,
        book.id,
        "УДАЛЯЕМАЯ-ГЛАВА-1",
      );
      const secondChapter = await addChapter(
        app,
        alice.id,
        book.id,
        "УДАЛЯЕМАЯ-ГЛАВА-2",
      );
      await app.chapters.setActiveChapter(alice.id, firstChapter.id);
      const otherBook = await app.books.createBook(alice.id, "ОСТАЁТСЯ-КНИГА");
      const otherChapter = await addChapter(
        app,
        alice.id,
        otherBook.id,
        "ОСТАЁТСЯ-ГЛАВА",
      );
      // Активная книга — та, которую сейчас удалим; активная глава — её первая.
      await app.books.switchActiveBook(alice.id, book.id);

      const linkedText = await app.repositories.dictationTexts.create(alice.id, {
        rawText: "СВЯЗАННЫЙ-ТЕКСТ-ДИКТОВКИ",
        targetBookId: book.id,
        targetChapterId: firstChapter.id,
        createdAt: new Date(NOW_MS),
      });
      const otherDraft = await app.repositories.dictationTexts.create(alice.id, {
        rawText: "ЧЕРНОВИК-ТЕКСТ-ДИКТОВКИ",
        targetBookId: otherBook.id,
        targetChapterId: otherChapter.id,
        createdAt: new Date(NOW_MS + 1_000),
      });
      expect(
        await app.repositories.dictationTexts.markDraft(
          alice.id,
          otherDraft.id,
          new Date(NOW_MS + 2_000),
        ),
      ).not.toBeNull();

      const response = await deleteBook(server, book.id);

      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("content-type")).toBeNull();

      // Книга и её главы удалены, активные настройки сброшены схемой.
      expect(await app.repositories.books.findById(alice.id, book.id)).toBeNull();
      expect(await app.repositories.chapters.findById(alice.id, firstChapter.id)).toBeNull();
      expect(await app.repositories.chapters.findById(alice.id, secondChapter.id)).toBeNull();
      expect(await app.repositories.chapters.listByBook(alice.id, book.id)).toEqual([]);
      const authorSettings = await app.database.pool.query<{
        active_book_id: string | null;
      }>("select active_book_id from author_settings where author_id = $1", [
        alice.id,
      ]);
      expect(authorSettings.rows[0]?.active_book_id).toBeNull();
      const bookSettings = await app.database.pool.query<{ n: number }>(
        "select count(*)::int as n from book_settings where book_id = $1",
        [book.id],
      );
      expect(bookSettings.rows[0]?.n).toBe(0);
      expect(await app.books.getActiveBook(alice.id)).toBeNull();
      expect(await app.chapters.getActiveChapter(alice.id)).toBeNull();

      // Другая книга/глава владельца и данные второго автора не затронуты.
      expect((await app.repositories.books.findById(alice.id, otherBook.id))?.title).toBe(
        "ОСТАЁТСЯ-КНИГА",
      );
      expect(
        (await app.repositories.chapters.findById(alice.id, otherChapter.id))?.title,
      ).toBe("ОСТАЁТСЯ-ГЛАВА");
      expect((await app.repositories.books.findById(bob.id, bobBook.id))?.title).toBe(
        "КНИГА-БОБА-НЕ-ТРОГАТЬ",
      );
      expect(
        (await app.repositories.chapters.findById(bob.id, bobChapter.id))?.title,
      ).toBe("ГЛАВА-БОБА-НЕ-ТРОГАТЬ");
      expect(await countRows(app, "books")).toBe(2);
      expect(await countRows(app, "chapters")).toBe(2);

      // Черновики и записи владельца остаются активными; цель удалённой книги обнулена.
      const linkedAfter = await app.repositories.dictationTexts.findById(
        alice.id,
        linkedText.id,
      );
      expect(linkedAfter).toMatchObject({
        rawText: "СВЯЗАННЫЙ-ТЕКСТ-ДИКТОВКИ",
        state: "unconfirmed",
        targetBookId: null,
        targetChapterId: null,
        deletedAt: null,
      });
      const draftAfter = await app.repositories.dictationTexts.findById(
        alice.id,
        otherDraft.id,
      );
      expect(draftAfter).toMatchObject({
        state: "draft",
        targetBookId: otherBook.id,
        targetChapterId: otherChapter.id,
        deletedAt: null,
      });
      expect(
        (await app.repositories.dictationTexts.listActive(alice.id))
          .map((item) => item.id)
          .sort(),
      ).toEqual([linkedText.id, otherDraft.id].sort());

      // Access-лог удаления: только шаблон маршрута, без названий, id и владельца.
      const logs = JSON.stringify(server.logs);
      for (const forbidden of [
        "УДАЛЯЕМАЯ-КНИГА",
        "УДАЛЯЕМАЯ-ГЛАВА-1",
        book.id,
        firstChapter.id,
        alice.id,
        "ownerId",
        initDataFor(),
      ]) {
        expect(logs, forbidden).not.toContain(forbidden);
      }
      const deleteLog = server.logs.find(
        (entry) => entry.fields["method"] === "DELETE",
      );
      expect(deleteLog?.fields).toEqual({
        method: "DELETE",
        route: "/api/books/:bookId",
        status: 204,
        durationMs: expect.any(Number),
      });
    });

    it("повторное удаление, чужой, несуществующий и невалидный id дают одинаковый 404 без названий и id", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА-БОБА");
      await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-ГЛАВА-БОБА");
      const aliceBook = await app.books.createBook(alice.id, "УДАЛЯЕМАЯ-КНИГА-АЛИСЫ");
      expect((await deleteBook(server, aliceBook.id)).status).toBe(204);

      const authorsBefore = await countRows(app, "authors");
      const repeated = await deleteBook(server, aliceBook.id);
      const foreign = await deleteBook(server, bobBook.id);
      const missing = await deleteBook(server, randomUUID());
      // Невалидный UUID с подписью нового автора: автор не должен появиться.
      const malformed = await deleteBook(server, "not-a-uuid", 810_099);

      const responses = [repeated, foreign, missing, malformed];
      const bodies = await Promise.all(responses.map((response) => jsonOf(response)));
      for (const [index, response] of responses.entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index], `случай ${index}`).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      for (const body of bodies) {
        expect(body).toEqual(bodies[0]);
      }
      const text = JSON.stringify(bodies);
      for (const marker of [
        "ЧУЖАЯ-КНИГА-БОБА",
        "ЧУЖАЯ-ГЛАВА-БОБА",
        bobBook.id,
        bob.id,
        aliceBook.id,
      ]) {
        expect(text, marker).not.toContain(marker);
      }

      // Невалидный id отклонён до обращения к базе: новый автор не создан.
      expect(await countRows(app, "authors")).toBe(authorsBefore);
      // Данные второго автора не изменились.
      expect((await app.repositories.books.findById(bob.id, bobBook.id))?.title).toBe(
        "ЧУЖАЯ-КНИГА-БОБА",
      );
      expect((await app.books.getActiveBook(bob.id))?.id).toBe(bobBook.id);
    });
  });

  describe("активная книга общая с ботом и переживает перезапуск", () => {
    it("сохраняется в author_settings и видна после нового пула и рестарта", async () => {
      const first = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Первая" }, { key: randomUUID() }),
      );
      const second = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Вторая" }, { key: randomUUID() }),
      );
      expect((await activateBook(server, first.book.id)).status).toBe(200);

      // Повторный HTTP-запрос читает то же состояние из Postgres.
      const repeated = await readContract(
        booksResponseSchema,
        await getBooks(server),
      );
      expect(repeated.activeBookId).toBe(first.book.id);

      // Новое соединение к той же базе: выбор не в памяти процесса.
      const connection = await app.reconnect();
      try {
        expect((await connection.books.getActiveBook(alice.id))?.id).toBe(
          first.book.id,
        );
        const settings = await connection.repositories.books.getActiveBookId(alice.id);
        expect(settings).toBe(first.book.id);
      } finally {
        await connection.close();
      }

      // Рестарт приложения (новые сервисы поверх пула).
      const restarted = app.restart();
      expect((await restarted.books.getActiveBook(alice.id))?.id).toBe(first.book.id);
      expect((await restarted.books.listBooks(alice.id)).activeBookId).toBe(
        first.book.id,
      );
      expect(second.book.id).not.toBe(first.book.id);
    });

    it("голосовое бота игнорируется и не меняет главу активной книги", async () => {
      const first = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Первая" }, { key: randomUUID() }),
      );
      await postBooks(server, { title: "Вторая" }, { key: randomUUID() });
      await activateBook(server, first.book.id);
      const chapter = await app.chapters.addChapter(alice.id, {
        title: "Глава первой",
        bookId: first.book.id,
      });
      if (chapter.kind !== "created") {
        throw new Error("глава не создана");
      }
      await app.repositories.chapters.appendText(
        alice.id,
        chapter.chapter.id,
        "Исходный текст.",
      );

      const messaging = createFakeMessagingPort();
      const logger = createSilentLogger();
      const router = createRouter({
        authors: app.authors,
        messaging,
        logger,
        tmaPublicUrl: TEST_PUBLIC_URL,
      });

      const event: IncomingEvent = {
        author: profileOf(alice),
        chatId: CHAT_ID,
        text: null,
        voice: {
          fileId: "voice-1",
          durationSec: 10,
          mimeType: "audio/ogg",
          fileSizeBytes: 4,
        },
        callback: null,
      };
      await router.handle(event);

      const stored = await app.repositories.chapters.findById(
        alice.id,
        chapter.chapter.id,
      );
      expect(stored?.text).toBe("Исходный текст.");
      expect(messaging.sent).toEqual([]);
      expect(messaging.answered).toEqual([]);
      expect(messaging.documents).toEqual([]);
      expect(
        await app.repositories.pendingDictations.findLatestUnconsumed(alice.id),
      ).toBeNull();
    });

    it("новая диктовка попадает в главу активной книги", async () => {
      const first = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Первая" }, { key: randomUUID() }),
      );
      const second = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Вторая" }, { key: randomUUID() }),
      );

      const firstChapter = await app.chapters.addChapter(alice.id, {
        title: "Глава первой",
        bookId: first.book.id,
      });
      const secondChapter = await app.chapters.addChapter(alice.id, {
        title: "Глава второй",
        bookId: second.book.id,
      });
      if (firstChapter.kind !== "created" || secondChapter.kind !== "created") {
        throw new Error("главы не созданы");
      }

      await activateBook(server, first.book.id);

      const logger = createSilentLogger();
      const dictation = createTestDictation({
        app,
        logger,
      });
      const result = await dictation.service.handleText(alice, "Новая мысль.");

      expect(result).toMatchObject({ kind: "saved", chapterTitle: "Глава первой" });
      const firstText = await app.repositories.chapters.findById(
        alice.id,
        firstChapter.chapter.id,
      );
      const secondText = await app.repositories.chapters.findById(
        alice.id,
        secondChapter.chapter.id,
      );
      expect(firstText?.text).toContain("Новая мысль.");
      expect(secondText?.text).toBe("");
    });
  });

  describe("матрица двух авторов", () => {
    it("каждый видит только свои книги, активная книга своя у каждого", async () => {
      const aliceFirst = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Алиса-1" }, { key: randomUUID() }),
      );
      const aliceSecond = await readContract(
        bookResponseSchema,
        await postBooks(server, { title: "Алиса-2" }, { key: randomUUID() }),
      );
      const bobBook = await readContract(
        bookResponseSchema,
        await postBooks(
          server,
          { title: "Боб-1" },
          { telegramId: BOB, key: randomUUID() },
        ),
      );

      // Алиса возвращается к первой книге, у Боба активна своя.
      expect((await activateBook(server, aliceFirst.book.id)).status).toBe(200);

      const aliceList = await readContract(
        booksResponseSchema,
        await getBooks(server, ALICE),
      );
      const bobList = await readContract(
        booksResponseSchema,
        await getBooks(server, BOB),
      );

      expect(aliceList.books.map((book) => book.title)).toEqual([
        "Алиса-1",
        "Алиса-2",
      ]);
      expect(aliceList.activeBookId).toBe(aliceFirst.book.id);
      expect(aliceList.books.map((book) => book.isActive)).toEqual([true, false]);

      expect(bobList.books.map((book) => book.title)).toEqual(["Боб-1"]);
      expect(bobList.activeBookId).toBe(bobBook.book.id);

      // Чужая активация отклоняется в обе стороны и ничего не меняет.
      const aliceToBob = await activateBook(server, bobBook.book.id, ALICE);
      const bobToAlice = await activateBook(server, aliceSecond.book.id, BOB);
      expect(aliceToBob.status).toBe(404);
      expect(bobToAlice.status).toBe(404);

      expect((await app.books.getActiveBook(alice.id))?.id).toBe(
        aliceFirst.book.id,
      );
      expect((await app.books.getActiveBook(bob.id))?.id).toBe(bobBook.book.id);

      // Строк ровно столько, сколько создали: ни дублей, ни чужих книг.
      expect(await countRows(app, "books")).toBe(3);
      expect(await countRows(app, "author_settings")).toBe(2);
    });
  });

  it("без базы данных книги недоступны и отвечают 503 tma_unavailable", async () => {
    await server.close();
    server = await startTestServer({ now: () => NOW_MS });

    const response = await getBooks(server);
    expect(response.status).toBe(503);
    expect(errorOf(await jsonOf(response))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });

    const deletion = await deleteBook(server, randomUUID());
    expect(deletion.status).toBe(503);
    expect(errorOf(await jsonOf(deletion))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });

    const renamed = await renameBook(server, randomUUID(), { title: "Новое" });
    expect(renamed.status).toBe(503);
    expect(errorOf(await jsonOf(renamed))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });
  });

  it("в access-логе нет названия книги, initData и ключа идемпотентности", async () => {
    const key = randomUUID();
    const title = "СЕКРЕТНОЕ-НАЗВАНИЕ-КНИГИ";
    const renamedTitle = "ПЕРЕИМЕНОВАННАЯ-КНИГА-СЕКРЕТ";
    const created = await postBooks(server, { title }, { key });
    expect(created.status).toBe(201);
    const body = await readContract(bookResponseSchema, created);
    expect((await getBooks(server)).status).toBe(200);
    const renamed = await renameBook(server, body.book.id, { title: renamedTitle });
    expect(renamed.status).toBe(200);
    const renameText = await renamed.text();
    for (const forbidden of [title, initDataFor(), alice.id, "ownerId"]) {
      expect(renameText, forbidden).not.toContain(forbidden);
    }
    expect((await deleteBook(server, body.book.id)).status).toBe(204);

    const logs = JSON.stringify(server.logs);
    for (const forbidden of [
      title,
      renamedTitle,
      key,
      initDataFor(),
      alice.id,
      body.book.id,
      "ownerId",
      TEST_BOT_TOKEN,
    ]) {
      expect(logs, forbidden).not.toContain(forbidden);
    }
    expect(server.logs.map((entry) => entry.fields["route"])).toContain(
      "/api/books/:bookId",
    );
    for (const entry of server.logs) {
      expect(Object.keys(entry.fields).sort()).toEqual(["durationMs", "method", "route", "status"]);
    }
  });
});

/**
 * Читает JSON-ответ и проверяет его схемой контракта: тест ловит расхождение
 * между `src/api/contracts.ts` и фактическим телом.
 */
async function readContract<T>(
  schema: { parse(value: unknown): T },
  response: Response,
): Promise<T> {
  expect(response.headers.get("content-type")).toContain("application/json");
  return schema.parse(await response.json());
}
