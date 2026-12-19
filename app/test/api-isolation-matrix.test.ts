/**
 * T-019, часть 1: матрица изоляции по владельцу для HTTP API (specs/003-tma).
 *
 * Матрица адресно проверяет негативные случаи, а не повторяет e2e T-020:
 * два полных автора (книги, главы, текст, правки, pending, аудио, экспорт),
 * все маршруты `/api/*` от имени каждого автора — Алиса по объектам Боба и Боб
 * по объектам Алисы (критерий #1), — одинаковый `404 not_found`
 * на чужие/несуществующие объекты и игнорирование клиентских
 * `ownerId`/`telegramId`/`userId` в теле, query и URL. Позитивные сценарии
 * здесь не дублируются: они остаются в e2e T-020 и тестах своих вертикалей
 * (критерий #7).
 *
 * Всё внешнее заменено: `pg-mem` и настоящая миграция, фейковые ASR/LLM,
 * `MessagingPort`, аудиохранилище в памяти и временные каталоги. Сеть наружу,
 * токены, `.env` и живой Telegram не используются — только loopback.
 */
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALICE,
  ALICE_CHAPTER_TITLE,
  ALICE_DICTATION_RAW,
  ALICE_TITLE,
  BOB,
  BOB_TEXT,
  BOB_TITLE,
  NOT_FOUND_BODY,
  api,
  countRows,
  createIsolationDirs,
  expectBody,
  expectNoMarkers,
  markersOf,
  removeIsolationDirs,
  seedAuthor,
  snapshot,
  startIsolationHarness,
  type IsolationDirs,
  type IsolationHarness,
  type SeededAuthor,
} from "./helpers/api-isolation.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
} from "../src/adapters/llm-prompts.js";
import { TEST_BOT_TOKEN } from "./helpers/init-data.js";
import { createTestApp, type TestApp } from "./helpers/services.js";
import type { TestServer } from "./helpers/http.js";

/**
 * Фактически исполненные проходы матрицы: `актор→владелец объектов` → имена
 * маршрутов. Сами проходы проверяют поведение, а проверка покрытия ниже делает
 * «удаление второго прохода» красным: без направления `BOB→ALICE` (и без
 * любого маршрута в нём) файл не проходит (T-027).
 */
const EXECUTED_PASSES = new Map<string, Set<string>>();

describe("HTTP API: матрица изоляции по владельцу (T-019)", () => {
  let app: TestApp;
  let alice: SeededAuthor;
  let bob: SeededAuthor;
  let dirs: IsolationDirs;
  let servers: TestServer[];

  beforeEach(async () => {
    app = await createTestApp();
    dirs = await createIsolationDirs();
    servers = [];
    alice = await seedAuthor(app, ALICE, "alice");
    bob = await seedAuthor(app, BOB, "bob");
  });

  afterEach(async () => {
    for (const server of servers) {
      await server.close();
    }
    await app.close();
    await removeIsolationDirs(dirs);
  });

  async function start(): Promise<IsolationHarness> {
    const harness = await startIsolationHarness({ app, dirs });
    servers.push(harness.server);
    return harness;
  }

  interface MatrixRoute {
    name: string;
    method: string;
    path: (id: string) => string;
    foreignId: string;
    body?: (id: string) => unknown;
    key?: boolean;
    /** Не-UUID для этого маршрута — 400 схемы тела, поэтому только UUID. */
    uuidOnly?: boolean;
  }

  /** Маршруты матрицы: id объекта «чужого» автора подставляется в путь/тело. */
  function matrixRoutes(
    foreign: SeededAuthor,
    actor: SeededAuthor,
  ): MatrixRoute[] {
    return [
      {
        name: "активация чужой книги",
        method: "POST",
        path: (id) => `/api/books/${id}/activate`,
        foreignId: foreign.book.id,
      },
      {
        name: "переименование чужой книги",
        method: "PATCH",
        path: (id) => `/api/books/${id}`,
        foreignId: foreign.book.id,
        body: () => ({ title: "Чужое название книги" }),
      },
      {
        name: "удаление чужой книги",
        method: "DELETE",
        path: (id) => `/api/books/${id}`,
        foreignId: foreign.book.id,
      },
      {
        name: "структура чужой книги",
        method: "GET",
        path: (id) => `/api/books/${id}/chapters`,
        foreignId: foreign.book.id,
      },
      {
        name: "создание главы в чужой книге",
        method: "POST",
        path: (id) => `/api/books/${id}/chapters`,
        foreignId: foreign.book.id,
        body: () => ({ title: "Чужая глава" }),
        key: true,
      },
      {
        name: "текст чужой главы",
        method: "GET",
        path: (id) => `/api/chapters/${id}`,
        foreignId: foreign.activeChapterId,
      },
      {
        name: "переименование чужой главы",
        method: "PATCH",
        path: (id) => `/api/chapters/${id}`,
        foreignId: foreign.activeChapterId,
        body: () => ({ title: "Чужое название" }),
      },
      {
        name: "перестановка чужой главы",
        method: "POST",
        path: (id) => `/api/chapters/${id}/move`,
        foreignId: foreign.activeChapterId,
        body: () => ({ direction: "up" }),
      },
      {
        name: "активация чужой главы",
        method: "POST",
        path: (id) => `/api/chapters/${id}/activate`,
        foreignId: foreign.activeChapterId,
      },
      {
        name: "удаление чужой главы",
        method: "DELETE",
        path: (id) => `/api/chapters/${id}`,
        foreignId: foreign.activeChapterId,
      },
      {
        name: "применение pending к чужой главе",
        method: "POST",
        path: () => "/api/dictation/pending/apply",
        foreignId: foreign.activeChapterId,
        body: (id) => ({ chapterId: id }),
        uuidOnly: true,
      },
      {
        name: "детали чужого текста",
        method: "GET",
        path: (id) => `/api/dictation/texts/${id}`,
        foreignId: foreign.dictationTextId,
        uuidOnly: true,
      },
      {
        name: "форматирование чужого текста",
        method: "POST",
        path: (id) => `/api/dictation/texts/${id}/format`,
        foreignId: foreign.dictationTextId,
        key: true,
        uuidOnly: true,
      },
      {
        name: "черновик чужого текста",
        method: "POST",
        path: (id) => `/api/dictation/texts/${id}/draft`,
        foreignId: foreign.dictationTextId,
        key: true,
        uuidOnly: true,
      },
      {
        name: "подтверждение чужого текста",
        method: "POST",
        path: (id) => `/api/dictation/texts/${id}/confirm`,
        foreignId: foreign.dictationTextId,
        body: () => ({ variant: "raw" }),
        key: true,
        uuidOnly: true,
      },
      {
        name: "подтверждение своего текста в чужую главу",
        method: "POST",
        path: () => `/api/dictation/texts/${actor.dictationTextId}/confirm`,
        foreignId: foreign.activeChapterId,
        body: (id) => ({ variant: "raw", chapterId: id }),
        key: true,
        uuidOnly: true,
      },
      {
        name: "удаление чужого текста",
        method: "DELETE",
        path: (id) => `/api/dictation/texts/${id}`,
        foreignId: foreign.dictationTextId,
        uuidOnly: true,
      },
      {
        name: "переименование чужого текста",
        method: "PATCH",
        path: (id) => `/api/dictation/texts/${id}`,
        foreignId: foreign.dictationTextId,
        body: () => ({ title: "Чужое название" }),
      },
      {
        name: "предпросмотр чужой правки",
        method: "GET",
        path: (id) => `/api/edits/${id}`,
        foreignId: foreign.proposedEditId,
      },
      {
        name: "применение чужой правки",
        method: "POST",
        path: (id) => `/api/edits/${id}/apply`,
        foreignId: foreign.proposedEditId,
      },
      {
        name: "отказ по чужой правке",
        method: "POST",
        path: (id) => `/api/edits/${id}/reject`,
        foreignId: foreign.proposedEditId,
      },
      {
        name: "экспорт чужой книги",
        method: "POST",
        path: () => "/api/export",
        foreignId: foreign.book.id,
        body: (id) => ({ scope: "book", targetId: id, format: "markdown" }),
        key: true,
      },
      {
        name: "экспорт чужой главы",
        method: "POST",
        path: () => "/api/export",
        foreignId: foreign.activeChapterId,
        body: (id) => ({ scope: "chapter", targetId: id, format: "docx" }),
        key: true,
      },
    ];
  }

  /**
   * Один проход матрицы: `actorTelegramId` ходит по объектам `foreign` —
   * чужого автора. Обе стороны проверяются одинаково (критерий #1), поэтому
   * проход вызывается для Алисы против Боба и наоборот.
   */
  async function expectForeignMatrix(
    current: IsolationHarness,
    actor: SeededAuthor,
    foreign: SeededAuthor,
  ): Promise<void> {
    const actorTelegramId = actor.author.telegramId;
    const markers = markersOf(foreign);
    const initial = await snapshot(app);
    const documentsBefore = current.messaging.documents.length;
    // Учёт исполнения: направление и каждый пройденный маршрут.
    const direction = `${actorTelegramId}→${foreign.author.telegramId}`;
    const executed = EXECUTED_PASSES.get(direction) ?? new Set<string>();
    EXECUTED_PASSES.set(direction, executed);

    for (const route of matrixRoutes(foreign, actor)) {
      executed.add(route.name);
      const variants = route.uuidOnly
        ? [route.foreignId, randomUUID()]
        : [route.foreignId, randomUUID(), "not-a-uuid"];
      const bodies: string[] = [];
      for (const id of variants) {
        const before = await snapshot(app);
        const response = await api(current.server, route.path(id), {
          method: route.method,
          telegramId: actorTelegramId,
          ...(route.key === true ? { key: randomUUID() } : {}),
          ...(route.body === undefined ? {} : { json: route.body(id) }),
        });
        bodies.push(await expectBody(response, 404, NOT_FOUND_BODY));
        expect(await snapshot(app), `${route.name}: ${id}`).toEqual(before);
      }
      // Чужой, случайный и невалидный id неотличимы по телу ответа.
      expect(new Set(bodies).size, route.name).toBe(1);
      expectNoMarkers(bodies[0] ?? "", markers);
    }

    // Ни файла экспорта, ни сообщения в чужой/свой чат отказ не создал.
    expect(current.messaging.documents).toHaveLength(documentsBefore);
    expect(await readdir(dirs.exportDir)).toEqual([]);
    expect(await snapshot(app)).toEqual(initial);

    // Логи сервера и сервисов не раскрывают данные обоих авторов, инструкции,
    // промпты и тестовый токен.
    const logText = JSON.stringify([
      ...current.logs.entries,
      ...current.server.logs,
    ]);
    const forbiddenLog = new Set([
      // Свой pendingId актора — диагностика его собственной записи; критерий
      // запрещает в логах данные владельца, тексты, названия и промпты.
      ...markersOf(actor).filter((marker) => marker !== actor.pendingId),
      ...markersOf(foreign),
      "замени слово",
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
      TEST_BOT_TOKEN,
      PLAN_EDIT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      FORMAT_TRANSCRIPT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      "Команда автора:",
      "Ниже расшифровка диктовки",
    ]);
    for (const marker of forbiddenLog) {
      if (marker !== "") {
        expect(logText, marker).not.toContain(marker);
      }
    }
  }

  it("матрица: все чужие и несуществующие объекты дают одинаковый 404 без данных (первый автор)", async () => {
    const current = await start();
    await expectForeignMatrix(current, alice, bob);
  });

  it("матрица: те же маршруты от имени второго автора не открывают данные первого", async () => {
    const current = await start();
    await expectForeignMatrix(current, bob, alice);
  });

  it("матрица: покрытие — оба направления и все маршруты исполнены (T-027)", () => {
    // Самопроверка файла: проходы выше должны были исполнить ровно два
    // направления (ALICE по объектам bob и BOB по объектам alice) и все
    // маршруты в каждом. Удаление второго прохода или маршрута краснит эту
    // проверку, а не проходит молча.
    const directions = [`${ALICE}→${BOB}`, `${BOB}→${ALICE}`];
    const routeNames = matrixRoutes(bob, alice)
      .map((route) => route.name)
      .sort();
    expect([...EXECUTED_PASSES.keys()].sort()).toEqual([...directions].sort());
    for (const direction of directions) {
      expect(
        [...(EXECUTED_PASSES.get(direction) ?? [])].sort(),
        direction,
      ).toEqual(routeNames);
    }
  });

  it("матрица: коллекции каждого автора содержат только его данные", async () => {
    const current = await start();

    // Симметрично: те же коллекции запрашиваются и от имени второго автора.
    const directions = [
      { telegramId: ALICE, own: alice, foreign: bob, username: "alice" },
      { telegramId: BOB, own: bob, foreign: alice, username: "bob" },
    ];
    for (const { telegramId, own, foreign, username } of directions) {
      const markers = markersOf(foreign);

      const session = await api(current.server, "/api/session", { telegramId });
      expect(session.status).toBe(200);
      const sessionText = await session.text();
      expectNoMarkers(sessionText, markers);
      const sessionBody = JSON.parse(sessionText) as Record<string, unknown>;
      expect(sessionBody["author"]).toEqual({
        firstName: "Имя",
        username,
      });

      const books = await api(current.server, "/api/books", { telegramId });
      expect(books.status).toBe(200);
      const booksText = await books.text();
      expectNoMarkers(booksText, markers);
      const booksBody = JSON.parse(booksText) as Record<string, unknown>;
      expect(booksBody["books"]).toEqual([
        expect.objectContaining({ id: own.book.id, title: own.book.title }),
      ]);

      const pending = await api(current.server, "/api/dictation/pending", {
        telegramId,
      });
      expect(pending.status).toBe(200);
      const pendingText = await pending.text();
      expectNoMarkers(pendingText, markers);
      expect(JSON.parse(pendingText)).toEqual(
        expect.objectContaining({ kind: "active" }),
      );
      // Состояние отдаёт только TTL, а не сам отложенный текст.
      expect(pendingText).not.toContain(own.pendingText);

      const texts = await api(current.server, "/api/dictation/texts", {
        telegramId,
      });
      expect(texts.status).toBe(200);
      const textsJson = (await texts.json()) as {
        items: { id: string; preview: string }[];
      };
      expect(textsJson.items.map((item) => item.id)).toEqual([
        own.dictationTextId,
      ]);
      expect(textsJson.items[0]?.preview).toBe(own.dictationRawText);
      const textsText = JSON.stringify(textsJson);
      expectNoMarkers(textsText, markers);
    }
  });

  it("ownerId/telegramId/userId в теле не подменяют владельца при создании книги", async () => {
    const current = await start();
    const beforeAlice = await app.repositories.books.list(alice.author.id);
    const beforeBob = await app.repositories.books.list(bob.author.id);

    const response = await api(current.server, "/api/books", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: {
        title: "Книга-инъекция",
        ownerId: bob.author.id,
        telegramId: BOB,
        userId: BOB,
      },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual(
      expect.objectContaining({
        book: expect.objectContaining({ title: "Книга-инъекция" }),
      }),
    );
    expect(JSON.stringify(body)).not.toContain(bob.author.id);

    const aliceBooks = await app.repositories.books.list(alice.author.id);
    const bobBooks = await app.repositories.books.list(bob.author.id);
    expect(aliceBooks).toHaveLength(beforeAlice.length + 1);
    expect(bobBooks).toHaveLength(beforeBob.length);
    expect(aliceBooks.some((book) => book.title === "Книга-инъекция")).toBe(true);
    expect(bobBooks.some((book) => book.title === "Книга-инъекция")).toBe(false);

    const stored = await app.database.pool.query<{ owner_id: string }>(
      "select owner_id from books where title = $1",
      ["Книга-инъекция"],
    );
    expect(stored.rows[0]?.owner_id).toBe(alice.author.id);
  });

  it("ownerId/telegramId/userId в query не подменяют список и активную книгу", async () => {
    const current = await start();
    const query = new URLSearchParams({
      ownerId: bob.author.id,
      telegramId: String(BOB),
      userId: String(BOB),
    });

    const response = await api(
      current.server,
      `/api/books?${query.toString()}`,
      { telegramId: ALICE },
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expectNoMarkers(text, markersOf(bob));
    const body = JSON.parse(text) as { books: { id: string }[] };
    expect(body.books.map((book) => book.id)).toEqual([alice.book.id]);
  });

  it("ownerId в URL и query не открывает чужую книгу, главу и правку", async () => {
    const current = await start();
    const markers = markersOf(bob);

    const requests = [
      `/api/books/${bob.book.id}/chapters?ownerId=${alice.author.id}&telegramId=${ALICE}`,
      `/api/chapters/${bob.activeChapterId}?ownerId=${bob.author.id}`,
      `/api/edits/${bob.proposedEditId}?ownerId=${alice.author.id}`,
      `/api/books/ownerId/chapters`,
    ];
    for (const path of requests) {
      const response = await api(current.server, path, { telegramId: ALICE });
      const text = await expectBody(response, 404, NOT_FOUND_BODY);
      expectNoMarkers(text, markers);
    }

    const activate = await api(
      current.server,
      `/api/books/${bob.book.id}/activate?ownerId=${alice.author.id}`,
      { method: "POST", telegramId: ALICE },
    );
    expectNoMarkers(await expectBody(activate, 404, NOT_FOUND_BODY), markers);

    // Своя книга с чужим ownerId в query остаётся своей и открывается.
    const own = await api(
      current.server,
      `/api/books/${alice.book.id}/chapters?ownerId=${bob.author.id}`,
      { telegramId: ALICE },
    );
    expect(own.status).toBe(200);
    const ownText = await own.text();
    expect(ownText).toContain(ALICE_CHAPTER_TITLE);
    expectNoMarkers(ownText, markers);
  });

  it("диктовка текстом пишет только в активную главу автора из подписи", async () => {
    const current = await start();
    const bobTextBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    const aliceTextBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );

    const response = await api(current.server, "/api/dictation/text", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: {
        text: "Текст-инъекция",
        chapterId: bob.activeChapterId,
        ownerId: bob.author.id,
        telegramId: BOB,
        userId: BOB,
      },
    });

    expect(response.status).toBe(200);
    const aliceTextAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );
    const bobTextAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    expect(aliceTextAfter.rows[0]?.text).toContain("Текст-инъекция");
    expect(aliceTextAfter.rows[0]?.text).not.toBe(aliceTextBefore.rows[0]?.text);
    expect(bobTextAfter.rows[0]?.text).toBe(bobTextBefore.rows[0]?.text);
    expect(bobTextAfter.rows[0]?.text).not.toContain("Текст-инъекция");
  });

  it("pending применяется только к своей главе, даже с чужими id в теле", async () => {
    const current = await start();
    const bobPendingBefore =
      await app.repositories.pendingDictations.findLatestUnconsumed(bob.author.id);
    const response = await api(current.server, "/api/dictation/pending/apply", {
      method: "POST",
      telegramId: ALICE,
      json: {
        chapterId: bob.activeChapterId,
        ownerId: alice.author.id,
        telegramId: ALICE,
      },
    });

    expect(await expectBody(response, 404, NOT_FOUND_BODY)).toBe(
      JSON.stringify(NOT_FOUND_BODY),
    );
    const bobPendingAfter =
      await app.repositories.pendingDictations.findLatestUnconsumed(bob.author.id);
    expect(bobPendingAfter?.id).toBe(bobPendingBefore?.id);
    const alicePending =
      await app.repositories.pendingDictations.findLatestUnconsumed(alice.author.id);
    expect(alicePending?.id).toBe(alice.pendingId);
  });

  it("правка создаётся для владельца из подписи, а не из тела", async () => {
    const current = await start();
    const editsBefore = await countRows(app, "edits");
    const response = await api(current.server, "/api/edits/text", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: {
        instruction: "замени слово",
        ownerId: bob.author.id,
        telegramId: BOB,
        userId: BOB,
      },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body["editId"]).toBe("string");
    const editId = body["editId"];
    if (typeof editId !== "string") {
      throw new Error("нет editId");
    }
    const row = await app.database.pool.query<{
      author_id: string;
      chapter_id: string;
    }>("select author_id, chapter_id from edits where id = $1", [editId]);
    expect(row.rows[0]?.author_id).toBe(alice.author.id);
    expect(row.rows[0]?.chapter_id).toBe(alice.activeChapterId);
    expect(await countRows(app, "edits")).toBe(editsBefore + 1);
  });

  it("правка выбранного абзаца изолирована: чужие ownerId и абзац не меняют главу", async () => {
    const current = await start();
    const markers = markersOf(bob);
    const aliceTextBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );
    const bobTextBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    const editsBefore = await countRows(app, "edits");

    const textResponse = await api(current.server, "/api/edits/text", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: {
        instruction: "замени слово",
        paragraphIndex: 0,
        ownerId: bob.author.id,
        telegramId: BOB,
      },
    });
    expect(textResponse.status).toBe(201);
    const textRaw = await textResponse.text();
    expectNoMarkers(textRaw, markers);
    const textBody = JSON.parse(textRaw) as {
      editId: string;
      fragment: { paragraphIndex: number; before: string };
    };
    expect(textBody.fragment.paragraphIndex).toBe(0);
    expect(textBody.fragment.before).toContain("АЛИСА-ТЕКСТ-СЕКРЕТ");

    const audioResponse = await api(current.server, "/api/edits/audio", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      contentType: "audio/webm",
      durationSec: 10,
      paragraphIndex: 0,
      raw: new TextEncoder().encode("АУДИО-ПРАВКИ"),
    });
    expect(audioResponse.status).toBe(201);
    const audioRaw = await audioResponse.text();
    expectNoMarkers(audioRaw, markers);
    expect(
      (JSON.parse(audioRaw) as { fragment: { paragraphIndex: number } }).fragment
        .paragraphIndex,
    ).toBe(0);

    expect(await countRows(app, "edits")).toBe(editsBefore + 2);
    const rows = await app.database.pool.query<{
      author_id: string;
      chapter_id: string;
    }>("select author_id, chapter_id from edits order by created_at desc limit 2");
    for (const row of rows.rows) {
      expect(row.author_id).toBe(alice.author.id);
      expect(row.chapter_id).toBe(alice.activeChapterId);
    }

    // Чужая правка не читается, а несуществующий абзац не создаёт правку.
    const foreign = await api(
      current.server,
      `/api/edits/${textBody.editId}`,
      { telegramId: BOB },
    );
    expectNoMarkers(await expectBody(foreign, 404, NOT_FOUND_BODY), markers);

    const bobInvalid = await api(current.server, "/api/edits/text", {
      method: "POST",
      telegramId: BOB,
      key: randomUUID(),
      json: { instruction: "замени слово", paragraphIndex: 99 },
    });
    expectNoMarkers(
      await expectBody(bobInvalid, 400, {
        error: {
          code: "invalid_paragraph",
          message:
            "Такого абзаца в главе нет. Обновите главу и выберите абзац заново.",
        },
      }),
      markers,
    );
    expect(await countRows(app, "edits")).toBe(editsBefore + 2);

    const aliceTextAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );
    const bobTextAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    expect(aliceTextAfter.rows[0]?.text).toBe(aliceTextBefore.rows[0]?.text);
    expect(bobTextAfter.rows[0]?.text).toBe(bobTextBefore.rows[0]?.text);
  });

  it("undo с поддельным ownerId отменяет только правку автора из подписи", async () => {
    const current = await start();
    const bobTextBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    const bobEditBefore = await app.repositories.edits.findById(
      bob.author.id,
      bob.appliedEditId,
    );

    const response = await api(current.server, "/api/edits/undo", {
      method: "POST",
      telegramId: ALICE,
      json: { ownerId: bob.author.id, telegramId: BOB, userId: BOB },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["kind"]).toBe("undone");
    expect(JSON.stringify(body)).not.toContain(BOB_TEXT);
    expect(JSON.stringify(body)).not.toContain(bob.author.id);

    const bobEditAfter = await app.repositories.edits.findById(
      bob.author.id,
      bob.appliedEditId,
    );
    expect(bobEditAfter?.status).toBe(bobEditBefore?.status);
    expect(bobEditAfter?.status).toBe("applied");
    const bobTextAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    expect(bobTextAfter.rows[0]?.text).toBe(bobTextBefore.rows[0]?.text);
  });

  it("новые маршруты текстов и черновиков берут владельца только из initData", async () => {
    const current = await start();
    const markers = markersOf(bob);
    const bobTextBefore = await app.database.pool.query<{
      raw_text: string;
      state: string;
      deleted_at: Date | string | null;
    }>("select raw_text, state, deleted_at from dictation_texts where id = $1", [
      bob.dictationTextId,
    ]);
    const bobChapterBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );

    const query = new URLSearchParams({
      ownerId: bob.author.id,
      telegramId: String(BOB),
      userId: String(BOB),
    });
    const list = await api(
      current.server,
      `/api/dictation/texts?${query.toString()}`,
      { telegramId: ALICE },
    );
    expect(list.status).toBe(200);
    const listText = await list.text();
    expectNoMarkers(listText, markers);
    expect(
      (JSON.parse(listText) as { items: { id: string }[] }).items.map(
        (item) => item.id,
      ),
    ).toEqual([alice.dictationTextId]);

    const spoofBody = {
      ownerId: bob.author.id,
      telegramId: BOB,
      userId: BOB,
    };
    const draft = await api(
      current.server,
      `/api/dictation/texts/${alice.dictationTextId}/draft`,
      {
        method: "POST",
        telegramId: ALICE,
        key: randomUUID(),
        json: spoofBody,
      },
    );
    expect(draft.status).toBe(200);
    expectNoMarkers(await draft.text(), markers);
    const aliceDraft = await app.database.pool.query<{ state: string }>(
      "select state from dictation_texts where id = $1",
      [alice.dictationTextId],
    );
    expect(aliceDraft.rows[0]?.state).toBe("draft");

    const confirm = await api(
      current.server,
      `/api/dictation/texts/${alice.dictationTextId}/confirm`,
      {
        method: "POST",
        telegramId: ALICE,
        key: randomUUID(),
        json: { variant: "raw", ...spoofBody },
      },
    );
    expect(confirm.status).toBe(200);
    const confirmText = await confirm.text();
    expectNoMarkers(confirmText, markers);
    expect(JSON.parse(confirmText)).toEqual(
      expect.objectContaining({ kind: "appended" }),
    );
    expect(confirmText).not.toContain(bob.author.id);

    const aliceChapter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );
    expect(aliceChapter.rows[0]?.text).toContain(ALICE_DICTATION_RAW);
    const bobChapterAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    expect(bobChapterAfter.rows[0]?.text).toBe(bobChapterBefore.rows[0]?.text);
    const bobTextAfter = await app.database.pool.query<{
      raw_text: string;
      state: string;
      deleted_at: Date | string | null;
    }>("select raw_text, state, deleted_at from dictation_texts where id = $1", [
      bob.dictationTextId,
    ]);
    expect(bobTextAfter.rows[0]).toEqual(bobTextBefore.rows[0]);
  });

  it("список, поиск q и переименование текстов изолированы по владельцу из initData", async () => {
    const current = await start();
    const aliceTitle = "АЛИСА-НАЗВАНИЕ-ЧЕРНОВИКА";
    const bobTitle = "БОБ-НАЗВАНИЕ-ЧЕРНОВИКА";
    const spoofFor = (owner: SeededAuthor) =>
      new URLSearchParams({
        ownerId: owner.author.id,
        telegramId: String(owner.author.telegramId),
        userId: String(owner.author.telegramId),
      }).toString();
    const spoofBody = (owner: SeededAuthor) => ({
      ownerId: owner.author.id,
      telegramId: owner.author.telegramId,
      userId: owner.author.telegramId,
    });
    const bobMarkers = markersOf(bob);
    const bobTextBefore = await app.database.pool.query<{
      title: string | null;
      raw_text: string;
      state: string;
    }>("select title, raw_text, state from dictation_texts where id = $1", [
      bob.dictationTextId,
    ]);
    const bobChapterBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );

    // Чужое переименование с поддельными ownerId/telegramId/userId — 404 и без изменений.
    const foreignRename = await api(
      current.server,
      `/api/dictation/texts/${bob.dictationTextId}?${spoofFor(bob)}`,
      {
        method: "PATCH",
        telegramId: ALICE,
        json: { title: "ЧУЖОЕ-НАЗВАНИЕ", ...spoofBody(bob) },
      },
    );
    expectNoMarkers(
      await expectBody(foreignRename, 404, NOT_FOUND_BODY),
      bobMarkers,
    );
    const bobAfterForeign = await app.database.pool.query<{
      title: string | null;
      raw_text: string;
      state: string;
    }>("select title, raw_text, state from dictation_texts where id = $1", [
      bob.dictationTextId,
    ]);
    expect(bobAfterForeign.rows[0]).toEqual(bobTextBefore.rows[0]);

    // Своё переименование с чужими id в query/теле меняет только свою запись.
    const aliceRename = await api(
      current.server,
      `/api/dictation/texts/${alice.dictationTextId}?${spoofFor(bob)}`,
      {
        method: "PATCH",
        telegramId: ALICE,
        json: { title: aliceTitle, ...spoofBody(bob) },
      },
    );
    expect(aliceRename.status).toBe(200);
    const aliceRenameText = await aliceRename.text();
    expectNoMarkers(aliceRenameText, bobMarkers);
    const renamed = JSON.parse(aliceRenameText) as {
      text: { id: string; title: string | null; rawText: string };
    };
    expect(renamed.text.id).toBe(alice.dictationTextId);
    expect(renamed.text.title).toBe(aliceTitle);
    expect(renamed.text.rawText).toBe(alice.dictationRawText);
    expect(JSON.stringify(renamed)).not.toContain("ownerId");

    const bobRename = await api(
      current.server,
      `/api/dictation/texts/${bob.dictationTextId}?${spoofFor(alice)}`,
      {
        method: "PATCH",
        telegramId: BOB,
        json: { title: bobTitle, ...spoofBody(alice) },
      },
    );
    expect(bobRename.status).toBe(200);
    const bobRenameText = await bobRename.text();
    expectNoMarkers(bobRenameText, markersOf(alice));
    expect(bobRenameText).toContain(bobTitle);
    expect(bobRenameText).not.toContain(aliceTitle);

    const aliceList = await api(
      current.server,
      `/api/dictation/texts?${spoofFor(bob)}`,
      { telegramId: ALICE },
    );
    expect(aliceList.status).toBe(200);
    const aliceListText = await aliceList.text();
    expectNoMarkers(aliceListText, bobMarkers);
    expect(aliceListText).not.toContain(bobTitle);
    const aliceItems = (
      JSON.parse(aliceListText) as {
        items: { id: string; title: string | null; preview: string }[];
      }
    ).items;
    expect(aliceItems.map((item) => item.id)).toEqual([
      alice.dictationTextId,
    ]);
    expect(aliceItems[0]?.title).toBe(aliceTitle);
    expect(aliceItems[0]?.preview).toBe(alice.dictationRawText);

    const searchPath = (q: string, owner: SeededAuthor): string =>
      `/api/dictation/texts?q=${encodeURIComponent(q)}&${spoofFor(owner)}`;

    const aliceForeignSearch = await api(
      current.server,
      searchPath(bobTitle, bob),
      { telegramId: ALICE },
    );
    expect(aliceForeignSearch.status).toBe(200);
    const aliceForeignText = await aliceForeignSearch.text();
    expectNoMarkers(aliceForeignText, bobMarkers);
    expect(aliceForeignText).not.toContain(bobTitle);
    expect(
      (JSON.parse(aliceForeignText) as { items: unknown[] }).items,
    ).toEqual([]);

    const aliceRawSearch = await api(
      current.server,
      searchPath(bob.dictationRawText, bob),
      { telegramId: ALICE },
    );
    expect(aliceRawSearch.status).toBe(200);
    const aliceRawText = await aliceRawSearch.text();
    expectNoMarkers(aliceRawText, bobMarkers);
    expect((JSON.parse(aliceRawText) as { items: unknown[] }).items).toEqual(
      [],
    );

    const aliceOwnSearch = await api(
      current.server,
      searchPath(aliceTitle.toLowerCase(), bob),
      { telegramId: ALICE },
    );
    expect(aliceOwnSearch.status).toBe(200);
    const aliceOwnText = await aliceOwnSearch.text();
    expectNoMarkers(aliceOwnText, bobMarkers);
    expect(
      (
        JSON.parse(aliceOwnText) as {
          items: { id: string; title: string | null }[];
        }
      ).items.map((item) => [item.id, item.title]),
    ).toEqual([[alice.dictationTextId, aliceTitle]]);

    const bobForeignSearch = await api(
      current.server,
      searchPath(aliceTitle, alice),
      { telegramId: BOB },
    );
    expect(bobForeignSearch.status).toBe(200);
    const bobForeignText = await bobForeignSearch.text();
    expectNoMarkers(bobForeignText, markersOf(alice));
    expect(bobForeignText).not.toContain(aliceTitle);
    expect((JSON.parse(bobForeignText) as { items: unknown[] }).items).toEqual(
      [],
    );

    const bobOwnSearch = await api(
      current.server,
      searchPath(bobTitle.toLowerCase(), alice),
      { telegramId: BOB },
    );
    expect(bobOwnSearch.status).toBe(200);
    const bobOwnText = await bobOwnSearch.text();
    expectNoMarkers(bobOwnText, markersOf(alice));
    expect(
      (
        JSON.parse(bobOwnText) as {
          items: { id: string; title: string | null }[];
        }
      ).items.map((item) => [item.id, item.title]),
    ).toEqual([[bob.dictationTextId, bobTitle]]);

    const bobChapterAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [bob.activeChapterId],
    );
    expect(bobChapterAfter.rows[0]?.text).toBe(bobChapterBefore.rows[0]?.text);
    const bobRowAfter = await app.database.pool.query<{
      title: string | null;
      raw_text: string;
      state: string;
    }>("select title, raw_text, state from dictation_texts where id = $1", [
      bob.dictationTextId,
    ]);
    expect(bobRowAfter.rows[0]).toEqual({
      title: bobTitle,
      raw_text: bobTextBefore.rows[0]?.raw_text,
      state: bobTextBefore.rows[0]?.state,
    });
  });

  it("экспорт с поддельным ownerId отправляет только своё в чат автора", async () => {
    const current = await start();
    const response = await api(current.server, "/api/export", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: {
        scope: "book",
        targetId: alice.book.id,
        format: "markdown",
        ownerId: bob.author.id,
        telegramId: BOB,
        userId: BOB,
      },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["kind"]).toBe("sent");
    expect(current.messaging.documents).toHaveLength(1);
    const document = current.messaging.documents[0]?.document;
    expect(current.messaging.documents[0]?.chatId).toBe(ALICE);
    expect(document?.filename).not.toContain(BOB_TITLE);
    const content = new TextDecoder().decode(document?.data);
    expect(content).toContain(ALICE_TITLE);
    expect(content).toContain(ALICE_CHAPTER_TITLE);
    expect(content).not.toContain(BOB_TITLE);
    expect(content).not.toContain(BOB_TEXT);
    expect(JSON.stringify(body)).not.toContain(bob.author.id);
  });

  it("PATCH книги берёт владельца только из initData и не меняет данные второго автора", async () => {
    const current = await start();
    const aliceBook = await app.books.createBook(
      alice.author.id,
      "АЛИСА-КНИГА-ДО-ПЕРЕИМЕНОВАНИЯ",
    );
    const bobBookBefore = await app.repositories.books.findById(
      bob.author.id,
      bob.book.id,
    );
    const bobChaptersBefore = await app.repositories.chapters.listByBook(
      bob.author.id,
      bob.book.id,
    );
    const query = new URLSearchParams({
      ownerId: bob.author.id,
      telegramId: String(BOB),
      userId: String(BOB),
    }).toString();

    // Своя книга переименовывается с поддельным владельцем в query и теле;
    // данные Боба остаются нетронутыми.
    const renamed = await api(
      current.server,
      `/api/books/${aliceBook.id}?${query}`,
      {
        method: "PATCH",
        telegramId: ALICE,
        json: {
          title: "  АЛИСА-НОВОЕ-НАЗВАНИЕ  ",
          ownerId: bob.author.id,
          telegramId: BOB,
          userId: BOB,
        },
      },
    );
    expect(renamed.status).toBe(200);
    const renamedText = await renamed.text();
    const body = JSON.parse(renamedText) as {
      book: { id: string; title: string; isActive: boolean };
    };
    expect(body.book).toEqual(
      expect.objectContaining({
        id: aliceBook.id,
        title: "АЛИСА-НОВОЕ-НАЗВАНИЕ",
        isActive: true,
      }),
    );
    expect(renamedText).not.toContain(bob.author.id);
    expect(renamedText).not.toContain("ownerId");
    expectNoMarkers(renamedText, markersOf(bob));
    expect(
      await app.repositories.books.findById(alice.author.id, aliceBook.id),
    ).toMatchObject({ title: "АЛИСА-НОВОЕ-НАЗВАНИЕ" });
    expect(
      await app.repositories.books.findById(bob.author.id, bob.book.id),
    ).toEqual(bobBookBefore);
    expect(
      await app.repositories.chapters.listByBook(bob.author.id, bob.book.id),
    ).toEqual(bobChaptersBefore);

    // Чужая книга даже с ownerId Боба в query/теле — тот же 404 без данных Боба.
    const foreign = await api(
      current.server,
      `/api/books/${bob.book.id}?${query}`,
      {
        method: "PATCH",
        telegramId: ALICE,
        json: {
          title: "ПОДМЕНА-БОБА",
          ownerId: bob.author.id,
          telegramId: BOB,
          userId: BOB,
        },
      },
    );
    const foreignText = await expectBody(foreign, 404, NOT_FOUND_BODY);
    expectNoMarkers(foreignText, markersOf(bob));
    expect(foreignText).not.toContain("ПОДМЕНА-БОБА");
    expect(
      await app.repositories.books.findById(bob.author.id, bob.book.id),
    ).toEqual(bobBookBefore);
  });

  it("DELETE книги и главы берёт владельца только из initData, а не из query", async () => {
    const current = await start();
    const aliceBook = await app.books.createBook(
      alice.author.id,
      "АЛИСА-УДАЛЕНИЕ-КНИГА",
    );
    const added = await app.chapters.addChapter(alice.author.id, {
      title: "АЛИСА-УДАЛЕНИЕ-ГЛАВА",
      bookId: aliceBook.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава для удаления не создана");
    }
    const bobBookBefore = await app.repositories.books.findById(
      bob.author.id,
      bob.book.id,
    );
    const bobChapterBefore = await app.repositories.chapters.findById(
      bob.author.id,
      bob.activeChapterId,
    );
    const query = new URLSearchParams({
      ownerId: bob.author.id,
      telegramId: String(BOB),
      userId: String(BOB),
    }).toString();

    // Своя глава удаляется, хотя в query указан владелец Боб; Боб не затронут.
    const chapterDelete = await api(
      current.server,
      `/api/chapters/${added.chapter.id}?${query}`,
      { method: "DELETE", telegramId: ALICE },
    );
    expect(chapterDelete.status).toBe(204);
    expect(await chapterDelete.text()).toBe("");
    expect(
      await app.repositories.chapters.findById(alice.author.id, added.chapter.id),
    ).toBeNull();
    expect(
      await app.repositories.chapters.findById(bob.author.id, bob.activeChapterId),
    ).toEqual(bobChapterBefore);

    // Чужая книга/глава даже с ownerId Боба в query дают тот же 404.
    const foreignBook = await api(
      current.server,
      `/api/books/${bob.book.id}?${query}`,
      { method: "DELETE", telegramId: ALICE },
    );
    expectNoMarkers(
      await expectBody(foreignBook, 404, NOT_FOUND_BODY),
      markersOf(bob),
    );
    const foreignChapter = await api(
      current.server,
      `/api/chapters/${bob.activeChapterId}?${query}`,
      { method: "DELETE", telegramId: ALICE },
    );
    expectNoMarkers(
      await expectBody(foreignChapter, 404, NOT_FOUND_BODY),
      markersOf(bob),
    );
    expect(
      await app.repositories.books.findById(bob.author.id, bob.book.id),
    ).toEqual(bobBookBefore);
    expect(
      await app.repositories.chapters.findById(bob.author.id, bob.activeChapterId),
    ).toEqual(bobChapterBefore);

    // Своя книга удаляется с поддельным query, данные Боба по-прежнему целы.
    const bookDelete = await api(
      current.server,
      `/api/books/${aliceBook.id}?${query}`,
      { method: "DELETE", telegramId: ALICE },
    );
    expect(bookDelete.status).toBe(204);
    expect(await bookDelete.text()).toBe("");
    expect(
      await app.repositories.books.findById(alice.author.id, aliceBook.id),
    ).toBeNull();
    expect(
      await app.repositories.books.findById(bob.author.id, bob.book.id),
    ).toEqual(bobBookBefore);
  });
});
