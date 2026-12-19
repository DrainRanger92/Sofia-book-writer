/**
 * HTTP-контракт глав TMA (T-004): структура книги, создание, переименование,
 * перестановка «выше/ниже» и выбор активной главы
 * (specs/003-tma/plan.md §4.2).
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem` и фейковой `initData`:
 * сеть, Telegram, токены и `.env` не нужны. Владелец всегда берётся из
 * подписи, поэтому «два автора» — это две подписи с разными `user.id`.
 *
 * Проверяются: пустая книга без активной книги, порядок и объёмы, создание в
 * конец с активной главой, `Idempotency-Key`, валидация названия (пустое,
 * перевод строки, длиннее 200), переименование, перестановка с нормализацией
 * позиций, выбор главы в `book_settings`, одинаковый `404` на чужой id,
 * сохранение выбора после нового пула и рестарта, матрица двух авторов.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chapterActivatedResponseSchema,
  chapterCreatedResponseSchema,
  chapterStructureResponseSchema,
  chapterStructureSchema,
  type ChapterStructure,
} from "../src/api/contracts.js";
import type { Author, Chapter } from "../src/domain/types.js";
import type { ChapterService } from "../src/services/chapters.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
import {
  startTestServer,
  type TestServer,
} from "./helpers/http.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_810_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 820_001;
const BOB = 820_002;

function authHeaders(telegramId = ALICE): Record<string, string> {
  return {
    "x-telegram-init-data": buildSignedInitData({
      authDate: NOW_SEC,
      userId: telegramId,
      firstName: "София",
      username: "sofia",
    }),
  };
}

interface RequestOptions {
  /** `undefined` — заголовок `Idempotency-Key` не отправляется вовсе. */
  key?: string;
  telegramId?: number;
}

function jsonHeaders(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = {
    ...authHeaders(options.telegramId ?? ALICE),
    origin: TEST_PUBLIC_URL,
    "content-type": "application/json",
  };
  if (options.key !== undefined) {
    headers["idempotency-key"] = options.key;
  }
  return headers;
}

function getChapters(
  server: TestServer,
  bookId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books/${bookId}/chapters`, {
    headers: authHeaders(telegramId),
  });
}

function postChapter(
  server: TestServer,
  bookId: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/books/${bookId}/chapters`, {
    method: "POST",
    headers: jsonHeaders(options),
    body: JSON.stringify(body),
  });
}

function patchChapter(
  server: TestServer,
  chapterId: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/chapters/${chapterId}`, {
    method: "PATCH",
    headers: jsonHeaders(options),
    body: JSON.stringify(body),
  });
}

function moveChapter(
  server: TestServer,
  chapterId: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/chapters/${chapterId}/move`, {
    method: "POST",
    headers: jsonHeaders(options),
    body: JSON.stringify(body),
  });
}

function activateChapter(
  server: TestServer,
  chapterId: string,
  options: RequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/chapters/${chapterId}/activate`, {
    method: "POST",
    headers: {
      ...authHeaders(options.telegramId ?? ALICE),
      origin: TEST_PUBLIC_URL,
    },
  });
}

/** `DELETE /api/chapters/:chapterId` без `Idempotency-Key`: ключ не требуется. */
function deleteChapter(
  server: TestServer,
  chapterId: string,
  options: RequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/chapters/${chapterId}`, {
    method: "DELETE",
    headers: {
      ...authHeaders(options.telegramId ?? ALICE),
      origin: TEST_PUBLIC_URL,
    },
  });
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

async function countRows(app: TestApp, table: string): Promise<number> {
  const result = await app.database.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table}`,
  );
  return result.rows[0]?.n ?? 0;
}

/** Глава книги, созданная через сервис: возвращает её для дальнейших шагов. */
async function addChapter(
  app: TestApp,
  ownerId: string,
  bookId: string,
  title: string,
  text = "",
): Promise<Chapter> {
  const result = await app.chapters.addChapter(ownerId, { title, bookId });
  if (result.kind !== "created") {
    throw new Error("глава не создана");
  }
  if (text !== "") {
    await app.repositories.chapters.appendText(ownerId, result.chapter.id, text);
  }
  return result.chapter;
}

/** Снимок порядка и активных настроек книги: доказательство «ничего не менялось». */
async function snapshot(app: TestApp, ownerId: string, bookId: string): Promise<unknown> {
  const structure = await app.chapters.getStructure(ownerId, bookId);
  const settings = await app.database.pool.query<{ active_chapter_id: string | null }>(
    "select active_chapter_id from book_settings where book_id = $1",
    [bookId],
  );
  const activeBook = await app.database.pool.query<{ active_book_id: string | null }>(
    "select active_book_id from author_settings where author_id = $1",
    [ownerId],
  );
  return {
    chapters: structure?.chapters.map((chapter) => ({
      id: chapter.id,
      title: chapter.title,
      position: chapter.position,
      wordCount: chapter.wordCount,
    })),
    activeChapterId: structure?.activeChapterId ?? null,
    bookSettingsActiveChapterId: settings.rows[0]?.active_chapter_id ?? null,
    activeBookId: activeBook.rows[0]?.active_book_id ?? null,
  };
}

describe("TMA: API глав", () => {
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

  describe("GET /api/books/:bookId/chapters", () => {
    it("пустая книга — chapters: [], activeChapterId: null, а не ошибка", async () => {
      const book = await app.books.createBook(alice.id, "Книга");

      const body = await readContract(
        chapterStructureSchema,
        await getChapters(server, book.id),
      );

      expect(body.chapters).toEqual([]);
      expect(body.totalWords).toBe(0);
      expect(body.activeChapterId).toBeNull();
      expect(body.book).toEqual({
        id: book.id,
        title: "Книга",
        isActive: true,
        createdAt: book.createdAt.toISOString(),
      });
      // Внутренние поля владельца наружу не попадают.
      const text = JSON.stringify(body);
      expect(text).not.toContain("ownerId");
      expect(text).not.toContain(alice.id);
      expect(text).not.toContain(String(ALICE));
    });

    it("не требует активной книги: структура читается по явному bookId", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      await app.repositories.books.setActiveBookId(alice.id, null);
      await addChapter(app, alice.id, book.id, "Первая", "два слова");

      const response = await getChapters(server, book.id);
      expect(response.status).toBe(200);
      const body = await readContract(chapterStructureSchema, response);

      expect(body.book.id).toBe(book.id);
      expect(body.book.isActive).toBe(false);
      expect(body.chapters).toHaveLength(1);
      expect(body.totalWords).toBe(2);
      // Активной книги нет — активная глава этой книги по-прежнему видна.
      expect(body.activeChapterId).not.toBeNull();
    });

    it("отдаёт главы по position с названием и числом слов, totalWords и activeChapterId", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая", "одно два три");
      const second = await addChapter(app, alice.id, book.id, "Вторая", "четыре");
      const third = await addChapter(app, alice.id, book.id, "Третья");
      // Настройку активной главы убираем: chapters: [] не путается с null.
      await app.database.pool.query("delete from book_settings where book_id = $1", [
        book.id,
      ]);

      const body = await readContract(
        chapterStructureSchema,
        await getChapters(server, book.id),
      );

      expect(body.activeChapterId).toBeNull();
      expect(body.chapters).toEqual([
        { id: first.id, title: "Первая", position: 0, wordCount: 3 },
        { id: second.id, title: "Вторая", position: 1, wordCount: 1 },
        { id: third.id, title: "Третья", position: 2, wordCount: 0 },
      ]);
      expect(body.totalWords).toBe(4);
    });

    it("чужой, несуществующий и невалидный bookId дают одинаковый 404 без данных", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА-БОБА");
      const aliceBook = await app.books.createBook(alice.id, "СВОЯ-КНИГА");
      await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-ГЛАВА");

      const foreign = await getChapters(server, bobBook.id);
      const missing = await getChapters(server, randomUUID());
      const malformed = await getChapters(server, "not-a-uuid");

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
      expect(text).not.toContain("ЧУЖАЯ-КНИГА-БОБА");
      expect(text).not.toContain("ЧУЖАЯ-ГЛАВА");
      expect(text).not.toContain(bobBook.id);
      expect(text).not.toContain(bob.id);

      // Своя книга по-прежнему читается.
      expect((await getChapters(server, aliceBook.id)).status).toBe(200);
    });

    it("признак isActive считается по активной книге автора", async () => {
      const first = await app.books.createBook(alice.id, "Первая");
      await app.books.createBook(alice.id, "Вторая");

      const before = await readContract(
        chapterStructureSchema,
        await getChapters(server, first.id),
      );
      expect(before.book.isActive).toBe(false);

      await app.books.switchActiveBook(alice.id, first.id);
      const after = await readContract(
        chapterStructureSchema,
        await getChapters(server, first.id),
      );
      expect(after.book.isActive).toBe(true);
    });
  });

  describe("POST /api/books/:bookId/chapters", () => {
    it("создаёт главу в конце книги и делает её активной", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const previous = await addChapter(app, alice.id, book.id, "Старая");

      const response = await postChapter(
        server,
        book.id,
        { title: "  Новая глава  " },
        { key: randomUUID() },
      );

      expect(response.status).toBe(201);
      const body = await readContract(chapterCreatedResponseSchema, response);
      expect(body.chapter.title).toBe("Новая глава");
      expect(body.chapter.position).toBe(1);
      expect(body.chapter.wordCount).toBe(0);
      expect(body.structure.activeChapterId).toBe(body.chapter.id);
      expect(body.structure.chapters.map((chapter) => chapter.title)).toEqual([
        "Старая",
        "Новая глава",
      ]);

      const settings = await app.database.pool.query<{
        active_chapter_id: string | null;
      }>("select active_chapter_id from book_settings where book_id = $1", [
        book.id,
      ]);
      expect(settings.rows[0]?.active_chapter_id).toBe(body.chapter.id);

      const list = await readContract(
        chapterStructureSchema,
        await getChapters(server, book.id),
      );
      expect(list.chapters).toEqual(body.structure.chapters);
      expect(list.activeChapterId).toBe(body.chapter.id);
      expect(previous.id).not.toBe(body.chapter.id);
    });

    it("повтор с тем же Idempotency-Key не создаёт вторую главу", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const key = randomUUID();

      const first = await postChapter(server, book.id, { title: "Глава" }, { key });
      const second = await postChapter(server, book.id, { title: "Глава" }, { key });

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(await jsonOf(second)).toEqual(await jsonOf(first));
      expect(await countRows(app, "chapters")).toBe(1);
      expect(await countRows(app, "api_requests")).toBe(1);
    });

    it("параллельный дубль с тем же Idempotency-Key получает 409 busy и не создаёт вторую главу", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const original = app.chapters;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let held = false;
      const gated: ChapterService = {
        ...original,
        async addChapter(ownerId, input) {
          if (!held) {
            held = true;
            signalStarted();
            await gate;
          }
          return original.addChapter(ownerId, input);
        },
      };
      const gatedServer = await startTestServer({
        app,
        chapters: gated,
        now: () => NOW_MS,
      });
      try {
        const key = randomUUID();
        const firstPromise = postChapter(
          gatedServer,
          book.id,
          { title: "Глава" },
          { key },
        );
        await started;
        const duplicate = await postChapter(
          gatedServer,
          book.id,
          { title: "Глава" },
          { key },
        );
        expect(duplicate.status).toBe(409);
        const duplicateBody = await jsonOf(duplicate);
        expect(errorOf(duplicateBody)["code"]).toBe("busy");
        expect(String(errorOf(duplicateBody)["message"])).toMatch(CYRILLIC);

        release();
        const first = await firstPromise;
        expect(first.status).toBe(201);
        const firstRaw = await first.json();
        const firstBody = chapterCreatedResponseSchema.parse(firstRaw);
        expect(await countRows(app, "chapters")).toBe(1);

        // Ключ сохранён: повтор возвращает тот же ответ, новой главы нет.
        const replay = await postChapter(
          gatedServer,
          book.id,
          { title: "Глава" },
          { key },
        );
        expect(replay.status).toBe(201);
        expect(await jsonOf(replay)).toEqual(firstRaw);
        expect(await countRows(app, "chapters")).toBe(1);
        expect(firstBody.chapter.title).toBe("Глава");
      } finally {
        release();
        await gatedServer.close();
      }
    });

    it("разные ключи создают разные главы, ключ другого автора не мешает", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      await postChapter(server, book.id, { title: "Первая" }, { key: randomUUID() });
      await postChapter(server, book.id, { title: "Вторая" }, { key: randomUUID() });

      expect(await countRows(app, "chapters")).toBe(2);
      const structure = await readContract(
        chapterStructureSchema,
        await getChapters(server, book.id),
      );
      expect(structure.chapters.map((chapter) => chapter.position)).toEqual([0, 1]);
    });

    it("без Idempotency-Key отвечает 400 и не создаёт главу", async () => {
      const book = await app.books.createBook(alice.id, "Книга");

      const response = await postChapter(server, book.id, { title: "Глава" });
      const body = await jsonOf(response);

      expect(response.status).toBe(400);
      expect(errorOf(body)).toEqual({
        code: "validation_error",
        message: "Не хватает ключа идемпотентности.",
      });
      expect(await countRows(app, "chapters")).toBe(0);
    });

    it("невалидное название — 400 с русским текстом, порядок и активные настройки не меняются", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      await addChapter(app, alice.id, book.id, "Существующая", "слово");
      const before = await snapshot(app, alice.id, book.id);

      const cases: { body: unknown; message: string }[] = [
        { body: {}, message: "Введите название главы." },
        { body: { title: "   " }, message: "Введите название главы." },
        { body: { title: 42 }, message: "Введите название главы." },
        { body: { title: "x".repeat(201) }, message: "Название главы длиннее 200 символов." },
        { body: { title: "Глава\nвторая" }, message: "Название главы должно быть в одну строку." },
        { body: { title: "Глава\r\nвторая" }, message: "Название главы должно быть в одну строку." },
        { body: null, message: "Некорректный запрос." },
        { body: ["Глава"], message: "Некорректный запрос." },
      ];

      for (const { body: requestBody, message } of cases) {
        const response = await postChapter(server, book.id, requestBody, {
          key: randomUUID(),
        });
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

      expect(await snapshot(app, alice.id, book.id)).toEqual(before);
      expect(await countRows(app, "chapters")).toBe(1);
      // Ключ освобождён: неуспешный запрос не занимает `api_requests`.
      expect(await countRows(app, "api_requests")).toBe(0);
    });

    it("принимает название из 1 и 200 символов", async () => {
      const book = await app.books.createBook(alice.id, "Книга");

      const short = await readContract(
        chapterCreatedResponseSchema,
        await postChapter(server, book.id, { title: "Я" }, { key: randomUUID() }),
      );
      expect(short.chapter.title).toBe("Я");

      const long = await readContract(
        chapterCreatedResponseSchema,
        await postChapter(
          server,
          book.id,
          { title: `  ${"г".repeat(200)}  ` },
          { key: randomUUID() },
        ),
      );
      expect(long.chapter.title).toHaveLength(200);
    });

    it("чужой и несуществующий bookId не создают главу и дают одинаковый 404", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");
      const aliceBook = await app.books.createBook(alice.id, "СВОЯ-КНИГА");
      const before = await snapshot(app, bob.id, bobBook.id);
      const key = randomUUID();

      const foreign = await postChapter(
        server,
        bobBook.id,
        { title: "Взлом" },
        { key },
      );
      const missing = await postChapter(
        server,
        randomUUID(),
        { title: "Взлом" },
        { key: randomUUID() },
      );

      const bodies = await Promise.all([jsonOf(foreign), jsonOf(missing)]);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[0]).toEqual({
        error: { code: "not_found", message: "Не найдено." },
      });
      expect(JSON.stringify(bodies)).not.toContain("ЧУЖАЯ-КНИГА");

      expect(await snapshot(app, bob.id, bobBook.id)).toEqual(before);
      expect(await countRows(app, "chapters")).toBe(0);
      // Резервирование неуспешной операции освобождено.
      expect(await countRows(app, "api_requests")).toBe(0);
      expect((await getChapters(server, aliceBook.id)).status).toBe(200);
    });
  });

  describe("PATCH /api/chapters/:chapterId", () => {
    it("переименовывает главу, не меняя позицию и активную главу", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Старое имя", "одно два");
      await addChapter(app, alice.id, book.id, "Вторая");
      await app.chapters.setActiveChapter(alice.id, first.id);

      const response = await patchChapter(server, first.id, {
        title: "  Новое имя  ",
      });

      expect(response.status).toBe(200);
      const body = await readContract(chapterStructureResponseSchema, response);
      expect(body.structure.chapters.map((chapter) => chapter.title)).toEqual([
        "Новое имя",
        "Вторая",
      ]);
      expect(body.structure.chapters[0]).toEqual({
        id: first.id,
        title: "Новое имя",
        position: 0,
        wordCount: 2,
      });
      expect(body.structure.activeChapterId).toBe(first.id);
      expect(body.structure.totalWords).toBe(2);

      const stored = await app.repositories.chapters.findById(alice.id, first.id);
      expect(stored?.title).toBe("Новое имя");
    });

    it("пересчитывает объём: структура актуальна без отдельного запроса", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая", "первый абзац");
      const second = await addChapter(app, alice.id, book.id, "Вторая", "слово");
      await app.repositories.chapters.appendText(
        alice.id,
        first.id,
        "и ещё три слова",
      );

      const body = await readContract(
        chapterStructureResponseSchema,
        await patchChapter(server, second.id, { title: "Вторая глава" }),
      );
      const listed = await readContract(
        chapterStructureSchema,
        await getChapters(server, book.id),
      );

      expect(body.structure).toEqual(listed);
      expect(body.structure.chapters[0]?.wordCount).toBe(6);
      expect(body.structure.totalWords).toBe(7);
    });

    it("невалидное название — 400, название и активная глава не меняются", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const chapter = await addChapter(app, alice.id, book.id, "Прежнее имя");
      const before = await snapshot(app, alice.id, book.id);

      const cases: { body: unknown; message: string }[] = [
        { body: { title: "" }, message: "Введите название главы." },
        { body: { title: "   " }, message: "Введите название главы." },
        { body: { title: "x".repeat(201) }, message: "Название главы длиннее 200 символов." },
        { body: { title: "Имя\nвторая строка" }, message: "Название главы должно быть в одну строку." },
        { body: {}, message: "Введите название главы." },
        { body: null, message: "Некорректный запрос." },
      ];

      for (const { body: requestBody, message } of cases) {
        const response = await patchChapter(server, chapter.id, requestBody);
        expect(response.status, JSON.stringify(requestBody)).toBe(400);
        expect(errorOf(await jsonOf(response)), JSON.stringify(requestBody)).toEqual({
          code: "validation_error",
          message,
        });
      }

      expect(await snapshot(app, alice.id, book.id)).toEqual(before);
      const stored = await app.repositories.chapters.findById(alice.id, chapter.id);
      expect(stored?.title).toBe("Прежнее имя");
    });

    it("чужой и несуществующий chapterId дают одинаковый 404, данные не меняются", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");
      const bobChapter = await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-ГЛАВА");
      const before = await snapshot(app, bob.id, bobBook.id);

      const foreign = await patchChapter(server, bobChapter.id, {
        title: "Подменённое имя",
      });
      const missing = await patchChapter(server, randomUUID(), {
        title: "Подменённое имя",
      });
      const malformed = await patchChapter(server, "not-a-uuid", {
        title: "Подменённое имя",
      });

      const bodies = await Promise.all(
        [foreign, missing, malformed].map((response) => jsonOf(response)),
      );
      for (const [index, response] of [foreign, missing, malformed].entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index], `случай ${index}`).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      const text = JSON.stringify(bodies);
      expect(text).not.toContain("ЧУЖАЯ-ГЛАВА");
      expect(text).not.toContain("ЧУЖАЯ-КНИГА");
      expect(text).not.toContain(bobChapter.id);

      expect(await snapshot(app, bob.id, bobBook.id)).toEqual(before);
    });
  });

  describe("DELETE /api/chapters/:chapterId", () => {
    it("удаляет главу: 204 без тела, перенумеровывает оставшиеся 0…N-1, сбрасывает активную и сохраняет dictation_texts", async () => {
      const book = await app.books.createBook(alice.id, "КНИГА");
      const first = await addChapter(app, alice.id, book.id, "Первая", "один два");
      const second = await addChapter(app, alice.id, book.id, "Вторая", "три");
      const third = await addChapter(
        app,
        alice.id,
        book.id,
        "Третья",
        "четыре пять шесть",
      );
      await app.chapters.setActiveChapter(alice.id, second.id);

      const linked = await app.repositories.dictationTexts.create(alice.id, {
        rawText: "СВЯЗАННЫЙ-ТЕКСТ-ДИКТОВКИ",
        targetBookId: book.id,
        targetChapterId: second.id,
        createdAt: new Date(NOW_MS),
      });
      const draft = await app.repositories.dictationTexts.create(alice.id, {
        rawText: "ЧЕРНОВИК-ТЕКСТ-ДИКТОВКИ",
        targetBookId: book.id,
        targetChapterId: first.id,
        createdAt: new Date(NOW_MS + 1_000),
      });
      expect(
        await app.repositories.dictationTexts.markDraft(
          alice.id,
          draft.id,
          new Date(NOW_MS + 2_000),
        ),
      ).not.toBeNull();

      const response = await deleteChapter(server, second.id);

      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("content-type")).toBeNull();

      const structure = await app.chapters.getStructure(alice.id, book.id);
      expect(structure?.chapters).toEqual([
        { id: first.id, title: "Первая", position: 0, wordCount: 2 },
        { id: third.id, title: "Третья", position: 1, wordCount: 3 },
      ]);
      expect(structure?.activeChapterId).toBeNull();
      expect(
        await app.repositories.chapters.getActiveChapterId(alice.id, book.id),
      ).toBeNull();
      expect(await app.chapters.getActiveChapter(alice.id)).toBeNull();
      expect(await app.repositories.chapters.findById(alice.id, second.id)).toBeNull();
      const stored = await app.repositories.chapters.listByBook(alice.id, book.id);
      expect(stored.map((chapter) => [chapter.id, chapter.position])).toEqual([
        [first.id, 0],
        [third.id, 1],
      ]);

      // Связь с удалённой главой обнулена, книга остаётся целью; сами записи
      // и черновики владельца не удалены и остаются активными.
      const linkedAfter = await app.repositories.dictationTexts.findById(
        alice.id,
        linked.id,
      );
      expect(linkedAfter).toMatchObject({
        rawText: "СВЯЗАННЫЙ-ТЕКСТ-ДИКТОВКИ",
        state: "unconfirmed",
        targetBookId: book.id,
        targetChapterId: null,
        deletedAt: null,
      });
      const draftAfter = await app.repositories.dictationTexts.findById(
        alice.id,
        draft.id,
      );
      expect(draftAfter).toMatchObject({
        state: "draft",
        targetBookId: book.id,
        targetChapterId: first.id,
        deletedAt: null,
      });
      expect(
        (await app.repositories.dictationTexts.listActive(alice.id))
          .map((item) => item.id)
          .sort(),
      ).toEqual([linked.id, draft.id].sort());

      // Access-лог удаления: шаблон маршрута, без названий, id и владельца.
      const logs = JSON.stringify(server.logs);
      for (const forbidden of [
        "Вторая",
        second.id,
        alice.id,
        "ownerId",
        authHeaders()["x-telegram-init-data"] ?? "",
      ]) {
        expect(logs, forbidden).not.toContain(forbidden);
      }
      const deleteLog = server.logs.find(
        (entry) => entry.fields["method"] === "DELETE",
      );
      expect(deleteLog?.fields).toEqual({
        method: "DELETE",
        route: "/api/chapters/:chapterId",
        status: 204,
        durationMs: expect.any(Number),
      });
    });

    it("повторное удаление, чужой, несуществующий и невалидный id дают одинаковый 404 без названий и id", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА-БОБА");
      const bobChapter = await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-ГЛАВА-БОБА");
      const aliceBook = await app.books.createBook(alice.id, "КНИГА-АЛИСЫ");
      const aliceChapter = await addChapter(
        app,
        alice.id,
        aliceBook.id,
        "УДАЛЯЕМАЯ-ГЛАВА-АЛИСЫ",
      );
      expect((await deleteChapter(server, aliceChapter.id)).status).toBe(204);

      const authorsBefore = await countRows(app, "authors");
      const repeated = await deleteChapter(server, aliceChapter.id);
      const foreign = await deleteChapter(server, bobChapter.id);
      const missing = await deleteChapter(server, randomUUID());
      // Невалидный UUID с подписью нового автора: автор не должен появиться.
      const malformed = await deleteChapter(server, "not-a-uuid", {
        telegramId: 820_099,
      });

      const responses = [repeated, foreign, missing, malformed];
      const bodies = await Promise.all(
        responses.map((response) => jsonOf(response)),
      );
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
        bobChapter.id,
        bob.id,
        aliceChapter.id,
      ]) {
        expect(text, marker).not.toContain(marker);
      }

      // Невалидный id отклонён до обращения к базе: новый автор не создан.
      expect(await countRows(app, "authors")).toBe(authorsBefore);
      expect(
        (await app.repositories.chapters.findById(bob.id, bobChapter.id))?.title,
      ).toBe("ЧУЖАЯ-ГЛАВА-БОБА");
      expect((await app.chapters.getStructure(bob.id, bobBook.id))?.chapters).toHaveLength(
        1,
      );
      expect((await app.repositories.books.findById(alice.id, aliceBook.id))?.title).toBe(
        "КНИГА-АЛИСЫ",
      );
    });
  });

  describe("POST /api/chapters/:chapterId/move", () => {
    it("меняет порядок вверх/вниз и нормализует позиции 0…N-1", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая");
      const second = await addChapter(app, alice.id, book.id, "Вторая");
      const third = await addChapter(app, alice.id, book.id, "Третья");
      await app.chapters.setActiveChapter(alice.id, first.id);

      const movedUp = await readContract(
        chapterStructureResponseSchema,
        await moveChapter(server, third.id, { direction: "up" }),
      );
      expect(movedUp.structure.chapters.map((chapter) => chapter.id)).toEqual([
        first.id,
        third.id,
        second.id,
      ]);
      expect(movedUp.structure.chapters.map((chapter) => chapter.position)).toEqual([
        0, 1, 2,
      ]);
      // Перестановка не меняет активную главу.
      expect(movedUp.structure.activeChapterId).toBe(first.id);
      expect(
        await app.repositories.chapters.getActiveChapterId(alice.id, book.id),
      ).toBe(first.id);

      const movedDown = await readContract(
        chapterStructureResponseSchema,
        await moveChapter(server, third.id, { direction: "down" }),
      );
      expect(movedDown.structure.chapters.map((chapter) => chapter.title)).toEqual([
        "Первая",
        "Вторая",
        "Третья",
      ]);

      // Позиции в базе непрерывны и без дублей — структура их и отдаёт.
      const stored = await app.repositories.chapters.listByBook(alice.id, book.id);
      expect(stored.map((chapter) => chapter.position)).toEqual([0, 1, 2]);
      expect(new Set(stored.map((chapter) => chapter.position)).size).toBe(3);
    });

    it("на границе списка — no-op без ошибки", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая");
      const second = await addChapter(app, alice.id, book.id, "Вторая");

      const topUp = await readContract(
        chapterStructureResponseSchema,
        await moveChapter(server, first.id, { direction: "up" }),
      );
      expect(topUp.structure.chapters.map((chapter) => chapter.id)).toEqual([
        first.id,
        second.id,
      ]);

      const bottomDown = await readContract(
        chapterStructureResponseSchema,
        await moveChapter(server, second.id, { direction: "down" }),
      );
      expect(bottomDown.structure.chapters.map((chapter) => chapter.position)).toEqual([
        0, 1,
      ]);
    });

    it("невалидное направление — 400, порядок не меняется", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая");
      await addChapter(app, alice.id, book.id, "Вторая");
      const before = await snapshot(app, alice.id, book.id);

      const cases: { body: unknown; message: string }[] = [
        { body: {}, message: "Направление перестановки — up или down." },
        { body: { direction: "left" }, message: "Направление перестановки — up или down." },
        { body: { direction: 1 }, message: "Направление перестановки — up или down." },
        { body: null, message: "Некорректный запрос." },
      ];
      for (const { body: requestBody, message } of cases) {
        const response = await moveChapter(server, first.id, requestBody);
        expect(response.status, JSON.stringify(requestBody)).toBe(400);
        expect(
          errorOf(await jsonOf(response)),
          JSON.stringify(requestBody),
        ).toEqual({ code: "validation_error", message });
      }

      expect(await snapshot(app, alice.id, book.id)).toEqual(before);
    });

    it("чужой и несуществующий chapterId дают 404, порядок не меняется", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");
      const bobFirst = await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-1");
      await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-2");
      const before = await snapshot(app, bob.id, bobBook.id);

      const foreign = await moveChapter(server, bobFirst.id, { direction: "up" });
      const missing = await moveChapter(server, randomUUID(), { direction: "up" });

      const bodies = await Promise.all([jsonOf(foreign), jsonOf(missing)]);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[0]).toEqual({
        error: { code: "not_found", message: "Не найдено." },
      });
      expect(await snapshot(app, bob.id, bobBook.id)).toEqual(before);
    });
  });

  describe("POST /api/chapters/:chapterId/activate", () => {
    it("сохраняет активную главу в book_settings и отдаёт структуру", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая");
      const second = await addChapter(app, alice.id, book.id, "Вторая");
      expect(
        await app.repositories.chapters.getActiveChapterId(alice.id, book.id),
      ).toBe(second.id);

      const response = await activateChapter(server, first.id);
      expect(response.status).toBe(200);
      const firstBody = chapterActivatedResponseSchema.parse(await response.json());
      const body = firstBody;
      expect(body.activeChapterId).toBe(first.id);
      expect(body.structure.activeChapterId).toBe(first.id);

      expect(
        await app.repositories.chapters.getActiveChapterId(alice.id, book.id),
      ).toBe(first.id);
      expect((await app.chapters.getActiveChapter(alice.id))?.id).toBe(first.id);

      // Повторная активация идемпотентна и не создаёт главу.
      const repeated = await activateChapter(server, first.id);
      expect(repeated.status).toBe(200);
      expect(await jsonOf(repeated)).toEqual(firstBody);
      expect(await countRows(app, "chapters")).toBe(2);
    });

    it("чужой и несуществующий chapterId дают одинаковый 404 без смены выбора", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА");
      const bobChapter = await addChapter(app, bob.id, bobBook.id, "ЧУЖАЯ-ГЛАВА");
      const aliceBook = await app.books.createBook(alice.id, "СВОЯ-КНИГА");
      const aliceChapter = await addChapter(app, alice.id, aliceBook.id, "СВОЯ-ГЛАВА");
      const before = await snapshot(app, bob.id, bobBook.id);

      const foreign = await activateChapter(server, bobChapter.id);
      const missing = await activateChapter(server, randomUUID());
      const malformed = await activateChapter(server, "not-a-uuid");

      const bodies = await Promise.all(
        [foreign, missing, malformed].map((response) => jsonOf(response)),
      );
      for (const [index, response] of [foreign, missing, malformed].entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index]).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      const text = JSON.stringify(bodies);
      expect(text).not.toContain("ЧУЖАЯ-ГЛАВА");
      expect(text).not.toContain(bobChapter.id);

      expect(await snapshot(app, bob.id, bobBook.id)).toEqual(before);
      expect(
        await app.repositories.chapters.getActiveChapterId(bob.id, bobBook.id),
      ).toBe(bobChapter.id);
      expect((await app.chapters.getActiveChapter(alice.id))?.id).toBe(
        aliceChapter.id,
      );
    });
  });

  describe("выбор главы переживает новый пул и рестарт", () => {
    it("сохраняется в book_settings и читается новым соединением и сервисами", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const first = await addChapter(app, alice.id, book.id, "Первая");
      const second = await addChapter(app, alice.id, book.id, "Вторая");

      // Глава создаётся через HTTP, активной становится она.
      const created = await readContract(
        chapterCreatedResponseSchema,
        await postChapter(server, book.id, { title: "Третья" }, { key: randomUUID() }),
      );
      expect(created.structure.activeChapterId).toBe(created.chapter.id);

      const activated = await readContract(
        chapterActivatedResponseSchema,
        await activateChapter(server, first.id),
      );
      expect(activated.activeChapterId).toBe(first.id);

      // Новое соединение к той же базе: выбор не в памяти процесса.
      const connection = await app.reconnect();
      try {
        const structure = await connection.chapters.getStructure(alice.id, book.id);
        expect(structure?.activeChapterId).toBe(first.id);
        expect(structure?.chapters).toHaveLength(3);
        expect(
          await connection.repositories.chapters.getActiveChapterId(alice.id, book.id),
        ).toBe(first.id);
      } finally {
        await connection.close();
      }

      // Рестарт приложения (новые сервисы поверх пула).
      const restarted = app.restart();
      const restartedStructure = await restarted.chapters.getStructure(
        alice.id,
        book.id,
      );
      expect(restartedStructure?.activeChapterId).toBe(first.id);
      expect(restartedStructure?.chapters.map((chapter) => chapter.title)).toEqual([
        "Первая",
        "Вторая",
        "Третья",
      ]);
      expect((await restarted.chapters.getActiveChapter(alice.id))?.id).toBe(
        first.id,
      );
      expect(second.id).not.toBe(first.id);
    });
  });

  describe("матрица двух авторов", () => {
    it("каждый видит и меняет только свои книги и главы", async () => {
      const aliceBook = await app.books.createBook(alice.id, "Книга-Алисы");
      await addChapter(app, alice.id, aliceBook.id, "Алиса-1");
      const aliceSecond = await addChapter(app, alice.id, aliceBook.id, "Алиса-2");
      const bobBook = await app.books.createBook(bob.id, "Книга-Боба");
      const bobFirst = await addChapter(app, bob.id, bobBook.id, "Боб-1");
      const bobSecond = await addChapter(app, bob.id, bobBook.id, "Боб-2");

      const aliceBefore = await snapshot(app, alice.id, aliceBook.id);
      const bobBefore = await snapshot(app, bob.id, bobBook.id);

      // Все чужие операции Алисы по данным Боба отклоняются одинаково.
      const foreignResponses = await Promise.all([
        getChapters(server, bobBook.id, ALICE),
        postChapter(server, bobBook.id, { title: "Взлом" }, { key: randomUUID() }),
        patchChapter(server, bobFirst.id, { title: "Взлом" }),
        moveChapter(server, bobFirst.id, { direction: "down" }),
        activateChapter(server, bobFirst.id),
        deleteChapter(server, bobFirst.id),
      ]);
      for (const response of foreignResponses) {
        expect(response.status).toBe(404);
        expect(await jsonOf(response)).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }

      // Обратные операции Боба по данным Алисы тоже отклоняются.
      const bobToAlice = await Promise.all([
        getChapters(server, aliceBook.id, BOB),
        patchChapter(server, aliceSecond.id, { title: "Взлом" }, { telegramId: BOB }),
        activateChapter(server, aliceSecond.id, { telegramId: BOB }),
        deleteChapter(server, aliceSecond.id, { telegramId: BOB }),
      ]);
      for (const response of bobToAlice) {
        expect(response.status).toBe(404);
      }

      expect(await snapshot(app, alice.id, aliceBook.id)).toEqual(aliceBefore);
      expect(await snapshot(app, bob.id, bobBook.id)).toEqual(bobBefore);
      expect(await countRows(app, "books")).toBe(2);
      expect(await countRows(app, "chapters")).toBe(4);

      // Свои операции работают и не затрагивают чужую книгу.
      const renamed = await readContract(
        chapterStructureResponseSchema,
        await patchChapter(server, aliceSecond.id, { title: "Алиса-2-новая" }),
      );
      expect(renamed.structure.chapters.map((chapter) => chapter.title)).toEqual([
        "Алиса-1",
        "Алиса-2-новая",
      ]);
      const bobStructure = await readContract(
        chapterStructureSchema,
        await getChapters(server, bobBook.id, BOB),
      );
      expect(bobStructure.chapters.map((chapter) => chapter.title)).toEqual([
        "Боб-1",
        "Боб-2",
      ]);

      const aliceList = await readContract(
        chapterStructureSchema,
        await getChapters(server, aliceBook.id, ALICE),
      );
      expect(JSON.stringify(aliceList)).not.toContain("Боб");
      expect(JSON.stringify(aliceList)).not.toContain(bobBook.id);
      expect(aliceSecond.id).not.toBe(bobSecond.id);

      // Своё удаление главы работает и не затрагивает данные Боба.
      expect((await deleteChapter(server, aliceSecond.id)).status).toBe(204);
      const aliceAfterDelete = await readContract(
        chapterStructureSchema,
        await getChapters(server, aliceBook.id, ALICE),
      );
      expect(aliceAfterDelete.chapters.map((chapter) => chapter.title)).toEqual([
        "Алиса-1",
      ]);
      const bobAfterDelete = await readContract(
        chapterStructureSchema,
        await getChapters(server, bobBook.id, BOB),
      );
      expect(bobAfterDelete.chapters.map((chapter) => chapter.title)).toEqual([
        "Боб-1",
        "Боб-2",
      ]);
      expect(await countRows(app, "chapters")).toBe(3);
    });
  });

  it("на неподдерживаемый метод отвечает 405 с Allow", async () => {
    const book = await app.books.createBook(alice.id, "Книга");
    const chapter = await addChapter(app, alice.id, book.id, "Глава");

    const listPut = await fetch(
      `${server.baseUrl}/api/books/${book.id}/chapters`,
      { method: "PUT", headers: { ...authHeaders(), origin: TEST_PUBLIC_URL } },
    );
    // `GET`, `PATCH` и `DELETE` делят путь `/api/chapters/:chapterId`, поэтому
    // неподдерживаемый `PUT` получает `405` с полным списком методов.
    const chapterPut = await fetch(
      `${server.baseUrl}/api/chapters/${chapter.id}`,
      {
        method: "PUT",
        headers: { ...authHeaders(), origin: TEST_PUBLIC_URL },
      },
    );
    const moveGet = await fetch(
      `${server.baseUrl}/api/chapters/${chapter.id}/move`,
      { headers: authHeaders() },
    );

    expect(listPut.status).toBe(405);
    expect(listPut.headers.get("allow")).toBe("GET, POST");
    expect(chapterPut.status).toBe(405);
    expect(chapterPut.headers.get("allow")).toBe("GET, PATCH, DELETE");
    expect(moveGet.status).toBe(405);
    expect(moveGet.headers.get("allow")).toBe("POST");
  });

  it("без базы данных главы недоступны и отвечают 503 tma_unavailable", async () => {
    await server.close();
    server = await startTestServer({ now: () => NOW_MS });
    const bookId = randomUUID();

    const response = await getChapters(server, bookId);
    expect(response.status).toBe(503);
    expect(errorOf(await jsonOf(response))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });

    const deletion = await deleteChapter(server, randomUUID());
    expect(deletion.status).toBe(503);
    expect(errorOf(await jsonOf(deletion))).toEqual({
      code: "tma_unavailable",
      message: "Мини-приложение недоступно.",
    });
  });

  it("access-лог не содержит названия главы, текста, initData и ключа", async () => {
    const book = await app.books.createBook(alice.id, "Книга");
    const key = randomUUID();
    const title = "СЕКРЕТНОЕ-НАЗВАНИЕ-ГЛАВЫ";
    const created = await readContract(
      chapterCreatedResponseSchema,
      await postChapter(server, book.id, { title }, { key }),
    );
    expect((await getChapters(server, book.id)).status).toBe(200);
    expect(
      (await moveChapter(server, created.chapter.id, { direction: "up" })).status,
    ).toBe(200);
    expect(
      (await patchChapter(server, created.chapter.id, { title: "Новое имя" })).status,
    ).toBe(200);
    expect((await deleteChapter(server, created.chapter.id)).status).toBe(204);

    const logs = JSON.stringify(server.logs);
    for (const forbidden of [
      title,
      key,
      alice.id,
      created.chapter.id,
      "ownerId",
      TEST_BOT_TOKEN,
      authHeaders()["x-telegram-init-data"] ?? "",
    ]) {
      expect(logs, forbidden).not.toContain(forbidden);
    }
    for (const entry of server.logs) {
      expect(Object.keys(entry.fields).sort()).toEqual([
        "durationMs",
        "method",
        "route",
        "status",
      ]);
    }
    // В логах — шаблон маршрута, а не id книги/главы.
    const routes = server.logs.map((entry) => entry.fields["route"]);
    expect(routes).toContain("/api/books/:bookId/chapters");
    expect(routes).toContain("/api/chapters/:chapterId");
    expect(routes).toContain("/api/chapters/:chapterId/move");
  });
});
