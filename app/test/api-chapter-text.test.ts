/**
 * HTTP-контракт текста главы TMA (T-005): `GET /api/chapters/:chapterId`
 * (specs/003-tma/plan.md §4.2).
 *
 * Экран «Глава» показывает рукопись целиком, поэтому тест проверяет не только
 * поля, но и полноту текста: длинная глава возвращается без обрезки, переводы
 * строк и крайние пробелы сохраняются. Чужая и несуществующая глава дают один и
 * тот же `404 not_found` без названий, текста и id, а ответ не содержит аудио,
 * правок и служебных полей БД.
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem` и фейковой `initData`:
 * сеть, Telegram, токены и `.env` не нужны. Два автора — две подписи с разными
 * `user.id`, владелец всегда берётся только из подписи.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chapterTextResponseSchema,
  type ChapterTextResponse,
} from "../src/api/contracts.js";
import type { Author, Chapter } from "../src/domain/types.js";
import { buildSignedInitData } from "./helpers/init-data.js";
import { startTestServer, type TestServer } from "./helpers/http.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_820_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 830_001;
const BOB = 830_002;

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

function getChapter(
  server: TestServer,
  chapterId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/chapters/${chapterId}`, {
    headers: authHeaders(telegramId),
  });
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Читает ответ и проверяет его схемой контракта: тест ловит расхождение между
 * `src/api/contracts.ts` и фактическим телом, которым пользуется UI.
 */
async function readContract(
  response: Response,
): Promise<ChapterTextResponse> {
  expect(response.headers.get("content-type")).toContain("application/json");
  return chapterTextResponseSchema.parse(await response.json());
}

/** Глава книги через сервис; текст дописывается тем же путём, что диктовка. */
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

/** Канонический текст пишется напрямую: нужен байт-в-байт без `trim`. */
async function setExactText(app: TestApp, chapterId: string, text: string): Promise<void> {
  await app.database.pool.query("update chapters set text = $1 where id = $2", [
    text,
    chapterId,
  ]);
}

/**
 * Длинная глава: 800 абзацев по 8 слов (`Абзац 1. Раз два три четыре пять
 * шесть.`), разделённых пустой строкой. Объём считается здесь вручную, чтобы
 * тест не повторял реализацию `countWords`.
 */
function buildLongChapter(paragraphs: number): { text: string; wordCount: number } {
  const blocks: string[] = [];
  for (let index = 1; index <= paragraphs; index += 1) {
    blocks.push(`Абзац ${index}. Раз два три четыре пять шесть.`);
  }
  return { text: blocks.join("\n\n"), wordCount: paragraphs * 8 };
}

describe("TMA: текст главы", () => {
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

  describe("GET /api/chapters/:chapterId", () => {
    it("отдаёт книгу, главу с полным текстом, объём, position и activeChapterId", async () => {
      const book = await app.books.createBook(alice.id, "Книга главы");
      const chapter = await addChapter(
        app,
        alice.id,
        book.id,
        "Первая глава",
        "Первое предложение главы.",
      );
      const second = await addChapter(app, alice.id, book.id, "Вторая глава", "Второй текст.");
      // Активная глава книги — вторая: экран «Глава» показывает именно её.
      await app.chapters.setActiveChapter(alice.id, second.id);

      const body = await readContract(await getChapter(server, chapter.id));

      expect(body.book).toEqual({
        id: book.id,
        title: "Книга главы",
        isActive: true,
        createdAt: book.createdAt.toISOString(),
      });
      expect(body.chapter).toEqual({
        id: chapter.id,
        title: "Первая глава",
        position: 0,
        text: "Первое предложение главы.",
        wordCount: 3,
      });
      expect(body.activeChapterId).toBe(second.id);
    });

    it("длинный текст отдаётся целиком, переносы строк и пробелы не меняются", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const chapter = await addChapter(app, alice.id, book.id, "Длинная глава");
      const { text, wordCount } = buildLongChapter(800);
      expect(text.length).toBeGreaterThan(30_000);
      expect(text.split("\n\n")).toHaveLength(800);
      await setExactText(app, chapter.id, text);

      const body = await readContract(await getChapter(server, chapter.id));

      // Полное совпадение: ни обрезки, ни нормализации, ни многоточия.
      expect(body.chapter.text).toBe(text);
      expect(body.chapter.text).toHaveLength(text.length);
      expect(body.chapter.text.endsWith("шесть.")).toBe(true);
      expect(body.chapter.text.split("\n\n")).toHaveLength(800);
      expect(body.chapter.wordCount).toBe(wordCount);
      expect(body.chapter.wordCount).toBe(6_400);
    });

    it("пустой текст — text: \"\" и wordCount: 0, пробелы не обрезаются", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const empty = await addChapter(app, alice.id, book.id, "Пустая");
      const whitespace = await addChapter(app, alice.id, book.id, "Пробелы");
      await setExactText(app, whitespace.id, "  \n\n   ");

      const emptyBody = await readContract(await getChapter(server, empty.id));
      expect(emptyBody.chapter.text).toBe("");
      expect(emptyBody.chapter.wordCount).toBe(0);

      const whitespaceBody = await readContract(await getChapter(server, whitespace.id));
      expect(whitespaceBody.chapter.text).toBe("  \n\n   ");
      expect(whitespaceBody.chapter.wordCount).toBe(0);
      expect(whitespaceBody.chapter.position).toBe(1);
    });

    it("активная глава берётся из book_settings: null после сброса выбора", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const chapter = await addChapter(app, alice.id, book.id, "Глава");
      await app.repositories.chapters.setActiveChapterId(alice.id, book.id, null);

      const body = await readContract(await getChapter(server, chapter.id));

      expect(body.chapter.id).toBe(chapter.id);
      expect(body.activeChapterId).toBeNull();
    });

    it("неактивная книга читается, но помечена isActive: false", async () => {
      const first = await app.books.createBook(alice.id, "Первая книга");
      const firstChapter = await addChapter(app, alice.id, first.id, "Глава первой", "Текст.");
      const second = await app.books.createBook(alice.id, "Вторая книга");
      await addChapter(app, alice.id, second.id, "Глава второй");

      const body = await readContract(await getChapter(server, firstChapter.id));

      expect(body.book.id).toBe(first.id);
      expect(body.book.isActive).toBe(false);
      // Активная глава — этой книги, а не активной книги автора.
      expect(body.activeChapterId).toBe(firstChapter.id);
    });

    it("отдаёт только данные владельца: без аудио, правок и служебных полей БД", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const chapter = await addChapter(app, alice.id, book.id, "Глава", "Текст главы.");
      // Непринятая правка существует, но в ответе экрана её быть не должно.
      const edit = await app.repositories.edits.create(alice.id, {
        chapterId: chapter.id,
        instruction: "СЕКРЕТНАЯ-ИНСТРУКЦИЯ-ПРАВКИ",
        plan: {
          summary: "СЕКРЕТНАЯ-СВОДКА-ПРАВКИ",
          operations: [{ type: "delete_last" }],
          previewText: "Текст главы.",
          baseHash: "0".repeat(64),
        },
        beforeText: "Текст главы.",
        baseHash: "0".repeat(64),
      });
      expect(edit).not.toBeNull();

      const body = await readContract(await getChapter(server, chapter.id));

      expect(Object.keys(body).sort()).toEqual(["activeChapterId", "book", "chapter"]);
      expect(Object.keys(body.chapter).sort()).toEqual([
        "id",
        "position",
        "text",
        "title",
        "wordCount",
      ]);
      expect(Object.keys(body.book).sort()).toEqual([
        "createdAt",
        "id",
        "isActive",
        "title",
      ]);

      const json = JSON.stringify(body);
      for (const forbidden of [
        "ownerId",
        "authorId",
        "bookId",
        "updatedAt",
        "audio",
        "edit",
        "telegram",
        "СЕКРЕТНАЯ-ИНСТРУКЦИЯ-ПРАВКИ",
        "СЕКРЕТНАЯ-СВОДКА-ПРАВКИ",
      ]) {
        expect(json, forbidden).not.toContain(forbidden);
      }
      expect(json).not.toContain(alice.id);
      expect(json).not.toContain(String(ALICE));
    });

    it("чужая, несуществующая и невалидная глава дают одинаковый 404 без данных", async () => {
      const bobBook = await app.books.createBook(bob.id, "ЧУЖАЯ-КНИГА-БОБА");
      const bobChapter = await addChapter(
        app,
        bob.id,
        bobBook.id,
        "ЧУЖАЯ-ГЛАВА-БОБА",
        "ЧУЖОЙ-ТЕКСТ-БОБА",
      );
      const aliceBook = await app.books.createBook(alice.id, "СВОЯ-КНИГА");
      const aliceChapter = await addChapter(
        app,
        alice.id,
        aliceBook.id,
        "СВОЯ-ГЛАВА",
        "СВОЙ-ТЕКСТ",
      );

      const foreign = await getChapter(server, bobChapter.id);
      const missing = await getChapter(server, randomUUID());
      const malformed = await getChapter(server, "not-a-uuid");
      const responses = [foreign, missing, malformed];

      // Тело читается один раз: так сравниваются сами байты ответов.
      const raw = await Promise.all(responses.map((response) => response.text()));
      const bodies = raw.map((text) => JSON.parse(text) as Record<string, unknown>);
      for (const [index, response] of responses.entries()) {
        expect(response.status, `случай ${index}`).toBe(404);
        expect(bodies[index], `случай ${index}`).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }
      // Тело чужой главы неотличимо от отсутствующей — по байтам.
      expect(raw[0]).toBe(raw[1]);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(bodies[0]).toEqual(bodies[2]);

      const text = JSON.stringify(bodies);
      for (const secret of [
        "ЧУЖАЯ-ГЛАВА-БОБА",
        "ЧУЖОЙ-ТЕКСТ-БОБА",
        "ЧУЖАЯ-КНИГА-БОБА",
        bobChapter.id,
        bobBook.id,
      ]) {
        expect(text, secret).not.toContain(secret);
      }

      // Своя глава по-прежнему читается, данные Боба не изменились.
      expect((await getChapter(server, aliceChapter.id)).status).toBe(200);
      const bobStored = await app.repositories.chapters.findById(bob.id, bobChapter.id);
      expect(bobStored?.text).toBe("ЧУЖОЙ-ТЕКСТ-БОБА");
      expect(bobStored?.title).toBe("ЧУЖАЯ-ГЛАВА-БОБА");
    });

    it("два автора видят только свои главы и свой активный контекст", async () => {
      const aliceBook = await app.books.createBook(alice.id, "Книга Алисы");
      const aliceChapter = await addChapter(
        app,
        alice.id,
        aliceBook.id,
        "Глава Алисы",
        "Текст Алисы.",
      );
      const bobBook = await app.books.createBook(bob.id, "Книга Боба");
      const bobChapter = await addChapter(app, bob.id, bobBook.id, "Глава Боба", "Текст Боба.");

      const aliceOwn = await readContract(await getChapter(server, aliceChapter.id, ALICE));
      const bobOwn = await readContract(await getChapter(server, bobChapter.id, BOB));

      expect(aliceOwn.book.id).toBe(aliceBook.id);
      expect(aliceOwn.chapter.id).toBe(aliceChapter.id);
      expect(aliceOwn.chapter.text).toBe("Текст Алисы.");
      expect(aliceOwn.activeChapterId).toBe(aliceChapter.id);

      expect(bobOwn.book.id).toBe(bobBook.id);
      expect(bobOwn.chapter.id).toBe(bobChapter.id);
      expect(bobOwn.chapter.text).toBe("Текст Боба.");
      expect(bobOwn.activeChapterId).toBe(bobChapter.id);

      // Чужие id через HTTP не раскрывают ничего.
      for (const [requestedBy, foreignId] of [
        [ALICE, bobChapter.id],
        [BOB, aliceChapter.id],
      ] as const) {
        const response = await getChapter(server, foreignId, requestedBy);
        expect(response.status).toBe(404);
        expect(await jsonOf(response)).toEqual({
          error: { code: "not_found", message: "Не найдено." },
        });
      }

      // Свои данные после чужих запросов не изменились.
      expect((await readContract(await getChapter(server, aliceChapter.id, ALICE))).chapter.text).toBe(
        "Текст Алисы.",
      );
      expect((await readContract(await getChapter(server, bobChapter.id, BOB))).chapter.text).toBe(
        "Текст Боба.",
      );
    });

    it("без базы данных текст главы недоступен: 503 tma_unavailable", async () => {
      await server.close();
      // Сервер без сервисов глав: это недоступность TMA, а не пустая глава.
      server = await startTestServer({ now: () => NOW_MS });

      const response = await getChapter(server, randomUUID());

      expect(response.status).toBe(503);
      expect(await jsonOf(response)).toEqual({
        error: {
          code: "tma_unavailable",
          message: "Мини-приложение недоступно.",
        },
      });
    });

    it("требует валидной подписи и не пишет текст в access-лог", async () => {
      const book = await app.books.createBook(alice.id, "Книга");
      const chapter = await addChapter(
        app,
        alice.id,
        book.id,
        "СЕКРЕТНОЕ-НАЗВАНИЕ-ГЛАВЫ",
        "СЕКРЕТНЫЙ-ТЕКСТ-ГЛАВЫ",
      );

      const anonymous = await fetch(`${server.baseUrl}/api/chapters/${chapter.id}`);
      expect(anonymous.status).toBe(401);

      expect((await getChapter(server, chapter.id)).status).toBe(200);

      const logs = JSON.stringify(server.logs);
      const forbidden = [
        "СЕКРЕТНОЕ-НАЗВАНИЕ-ГЛАВЫ",
        "СЕКРЕТНЫЙ-ТЕКСТ-ГЛАВЫ",
      ];
      const initData = authHeaders()["x-telegram-init-data"];
      if (initData !== undefined) {
        forbidden.push(initData);
      }
      for (const marker of forbidden) {
        expect(logs, marker).not.toContain(marker);
      }
      // В логах — шаблон маршрута, а не id главы.
      expect(logs).toContain("/api/chapters/:chapterId");
      expect(logs).not.toContain(chapter.id);
      for (const entry of server.logs) {
        expect(Object.keys(entry.fields).sort()).toEqual([
          "durationMs",
          "method",
          "route",
          "status",
        ]);
      }
    });
  });
});
