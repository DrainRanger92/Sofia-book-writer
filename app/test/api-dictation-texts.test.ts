/**
 * HTTP API не подтверждённых текстов и черновиков (specs/007-dictation-drafts/
 * plan.md §6.2, T-004): список, детали, форматирование, черновик, подтверждение
 * и удаление поверх `DictationTextService`.
 *
 * Тесты идут на настоящем сервере в loopback, `pg-mem`, фейковой `initData` и
 * без сети/токенов: проверяются превью и полный текст только в деталях,
 * обязательный `Idempotency-Key` для мутирующих POST и повтор без дублей,
 * `202`/`200`/`204`, `409 format_not_ready`/`chapter_busy`, `404` для чужой
 * записи и чужой явной главы, `draft_saved` при удалённой цели, изоляция двух
 * авторов, `503 tma_unavailable` и отсутствие текста/`initData` в логах.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_FORMAT_NOT_READY_MESSAGE,
  dictationTextConfirmResponseSchema,
  dictationTextDetailResponseSchema,
  dictationTextsListResponseSchema,
} from "../src/api/contracts.js";
import { DRAFT_SAVED_MESSAGE } from "../src/domain/dictation-texts.js";
import { ChapterBusyError } from "../src/domain/errors.js";
import type { ChapterService } from "../src/services/chapters.js";
import {
  createDictationTextService,
  type DictationTextService,
} from "../src/services/dictation-texts.js";
import type { FormattingQueue } from "../src/services/formatting-queue.js";
import { NOT_FOUND_MESSAGE } from "../src/http/api/errors.js";
import type { Logger } from "../src/logging.js";
import { TEST_PUBLIC_URL, buildSignedInitData } from "./helpers/init-data.js";
import {
  createCapturingLogger,
  type CapturingLogger,
} from "./helpers/messaging.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import {
  createAuthor,
  createTestApp,
  type TestApp,
} from "./helpers/services.js";

const NOW_MS = 1_820_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 970_001;
const BOB = 970_002;
const RAW_SECRET = "СЕКРЕТНЫЙ СЫРОЙ ТЕКСТ ДИКТОВКИ";
const FORMATTED_SECRET = "СЕКРЕТНЫЙ ОТФОРМАТИРОВАННЫЙ ТЕКСТ";

function initDataFor(telegramId: number): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
  });
}

interface RequestOptions {
  method?: string;
  userId?: number;
  key?: string;
  body?: unknown;
}

interface SeededAuthor {
  authorId: string;
  bookId: string;
  chapterId: string;
}

describe("HTTP API не подтверждённых текстов и черновиков (T-004)", () => {
  let app: TestApp;
  let server: TestServer | undefined;
  const servers: TestServer[] = [];

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    for (const item of servers.splice(0)) {
      await item.close();
    }
    server = undefined;
    await app.close();
  });

  function service(options: {
    chapters?: ChapterService;
    logger?: Logger;
    onFormatRequested?: () => void;
  } = {}): DictationTextService {
    return createDictationTextService({
      texts: app.repositories.dictationTexts,
      chapters: options.chapters ?? app.chapters,
      logger: options.logger ?? createCapturingLogger(),
      now: () => new Date(NOW_MS),
      ...(options.onFormatRequested === undefined
        ? {}
        : { onFormatRequested: options.onFormatRequested }),
    });
  }

  async function start(options: {
    dictationTexts?: DictationTextService;
    formattingQueue?: FormattingQueue;
    chapters?: ChapterService;
    logger?: Logger;
  } = {}): Promise<TestServer> {
    const dictationTexts = options.dictationTexts ?? service({
      ...(options.chapters === undefined ? {} : { chapters: options.chapters }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    const started = await startTestServer({
      app,
      config: testConfig(),
      now: () => NOW_MS,
      dictationTexts,
      ...(options.chapters === undefined ? {} : { chapters: options.chapters }),
      ...(options.formattingQueue === undefined
        ? {}
        : { formattingQueue: options.formattingQueue }),
    });
    servers.push(started);
    server = started;
    return started;
  }

  async function seedAuthor(
    telegramId: number,
    options: { withChapter?: boolean; bookTitle?: string; chapterTitle?: string } = {},
  ): Promise<SeededAuthor> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(
      author.id,
      options.bookTitle ?? "Роман",
    );
    if (options.withChapter === false) {
      return { authorId: author.id, bookId: book.id, chapterId: "" };
    }
    const added = await app.chapters.addChapter(author.id, {
      title: options.chapterTitle ?? "Глава 1",
    });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    return { authorId: author.id, bookId: book.id, chapterId: added.chapter.id };
  }

  function call(
    path: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    if (server === undefined) {
      throw new Error("тестовый сервер не запущен");
    }
    const headers: Record<string, string> = {
      "x-telegram-init-data": initDataFor(options.userId ?? ALICE),
      origin: TEST_PUBLIC_URL,
    };
    if (options.key !== undefined) {
      headers["idempotency-key"] = options.key;
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    return fetch(`${server.baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body }),
    });
  }

  async function jsonOf(response: Response): Promise<Record<string, unknown>> {
    return (await response.json()) as Record<string, unknown>;
  }

  function errorCodeOf(body: Record<string, unknown>): unknown {
    const error = body["error"];
    return typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)["code"]
      : undefined;
  }

  function errorMessageOf(body: Record<string, unknown>): unknown {
    const error = body["error"];
    return typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)["message"]
      : undefined;
  }

  async function chapterText(authorId: string, chapterId: string): Promise<string> {
    const chapter = await app.repositories.chapters.findById(authorId, chapterId);
    if (chapter === null) {
      throw new Error("глава не найдена");
    }
    return chapter.text;
  }

  async function setFormatted(
    authorId: string,
    textId: string,
    formattedText: string,
  ): Promise<void> {
    const at = (offset: number): Date => new Date(NOW_MS + offset * 1000);
    await app.repositories.dictationTexts.requestFormat(authorId, textId, at(1));
    await app.repositories.dictationTexts.claimFormatTask(authorId, textId, at(2));
    await app.repositories.dictationTexts.finishFormatReady(
      authorId,
      textId,
      formattedText,
      at(3),
    );
  }

  async function countApiRequests(): Promise<number> {
    const result = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from api_requests",
    );
    return result.rows[0]?.n ?? 0;
  }

  it("список отдаёт обрезанное превью и цель, полный текст — только в деталях", async () => {
    const alice = await seedAuthor(ALICE);
    const bob = await seedAuthor(BOB, { withChapter: false });
    const raw = `${"я".repeat(240)}-КОНЕЦ`;
    const aliceService = service();
    const created = await aliceService.createFromAsr(alice.authorId, raw);
    const bobText = await aliceService.createFromAsr(bob.authorId, "Текст Боба.");
    await start({ dictationTexts: aliceService });

    const listResponse = await call("/api/dictation/texts");
    expect(listResponse.status).toBe(200);
    const listJson = await jsonOf(listResponse);
    const list = dictationTextsListResponseSchema.parse(listJson);
    expect(list.items).toHaveLength(1);
    const item = list.items[0];
    expect(item?.id).toBe(created.id);
    expect(item?.state).toBe("unconfirmed");
    expect(item?.formatStatus).toBe("idle");
    expect(item?.preview).toHaveLength(200);
    expect(item?.preview).toBe([...raw].slice(0, 200).join(""));
    expect(item?.preview).not.toBe(raw);
    expect(item?.hasFormatted).toBe(false);
    expect(item?.target).toEqual({
      bookId: alice.bookId,
      bookTitle: "Роман",
      chapterId: alice.chapterId,
      chapterTitle: "Глава 1",
    });
    expect(typeof item?.createdAt).toBe("string");
    const listSerialized = JSON.stringify(listJson);
    expect(listSerialized).not.toContain(raw);
    expect(listSerialized).not.toContain("ownerId");
    expect(listSerialized).not.toContain("rawText");
    expect(listSerialized).not.toContain("formattedText");
    expect(listSerialized).not.toContain("formatAttempts");

    const detailResponse = await call(`/api/dictation/texts/${created.id}`);
    expect(detailResponse.status).toBe(200);
    const detailJson = await jsonOf(detailResponse);
    const detail = dictationTextDetailResponseSchema.parse(detailJson);
    expect(detail.text.rawText).toBe(raw);
    expect(detail.text.formattedText).toBeNull();
    expect(detail.text.target).toEqual(item?.target);
    const detailSerialized = JSON.stringify(detailJson);
    expect(detailSerialized).not.toContain("ownerId");
    expect(detailSerialized).not.toContain("targetBookId");
    expect(detailSerialized).not.toContain("formatAttempts");
    expect(detailSerialized).not.toContain("deletedAt");

    // Без активной главы цель `null`, чужая запись в список не попадает.
    const bobList = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts", { userId: BOB })),
    );
    expect(bobList.items).toHaveLength(1);
    expect(bobList.items[0]?.id).toBe(bobText.id);
    expect(bobList.items[0]?.target).toBeNull();
    expect(await countApiRequests()).toBe(0);
  });

  it("мутирующие POST требуют Idempotency-Key и дают 400 с русским текстом", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, "Текст для проверки ключа.");
    await start();

    const routes: { path: string; body?: unknown }[] = [
      { path: `/api/dictation/texts/${created.id}/format` },
      { path: `/api/dictation/texts/${created.id}/draft` },
      {
        path: `/api/dictation/texts/${created.id}/confirm`,
        body: { variant: "raw" },
      },
    ];

    for (const route of routes) {
      const missing = await call(route.path, {
        method: "POST",
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      expect(missing.status, `без ключа ${route.path}`).toBe(400);
      const missingBody = await jsonOf(missing);
      expect(errorCodeOf(missingBody), route.path).toBe("validation_error");
      expect(String(errorMessageOf(missingBody))).toMatch(/[А-Яа-яЁё]/u);

      const invalid = await call(route.path, {
        method: "POST",
        key: "not-a-uuid",
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      expect(invalid.status, `невалидный ключ ${route.path}`).toBe(400);
      expect(errorCodeOf(await jsonOf(invalid))).toBe("validation_error");
    }

    const detail = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(detail.text.state).toBe("unconfirmed");
    expect(detail.text.formatStatus).toBe("idle");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
    expect(await countApiRequests()).toBe(0);
  });

  it("постановка форматирования: 202, идемпотентный повтор, requeue после ready и wake очереди", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    const queue = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      wake: vi.fn(),
      processNext: vi.fn(async () => null),
    } as unknown as FormattingQueue;
    await start({ formattingQueue: queue });

    const key = randomUUID();
    const first = await call(`/api/dictation/texts/${created.id}/format`, {
      method: "POST",
      key,
    });
    expect(first.status).toBe(202);
    const firstBody = await jsonOf(first);
    const parsedFirst = dictationTextDetailResponseSchema.parse(firstBody);
    expect(parsedFirst.text.id).toBe(created.id);
    expect(parsedFirst.text.formatStatus).toBe("queued");
    expect(parsedFirst.text.rawText).toBe(RAW_SECRET);
    expect(parsedFirst.text.state).toBe("unconfirmed");
    expect(parsedFirst.text.target?.chapterId).toBe(alice.chapterId);
    expect(vi.mocked(queue.wake)).toHaveBeenCalledTimes(1);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    // Повтор с тем же ключом возвращает сохранённый ответ и не создаёт задачу.
    const replay = await call(`/api/dictation/texts/${created.id}/format`, {
      method: "POST",
      key,
    });
    expect(replay.status).toBe(202);
    expect(await jsonOf(replay)).toEqual(firstBody);
    expect(vi.mocked(queue.wake)).toHaveBeenCalledTimes(1);

    // Другой ключ для уже поставленной задачи возвращает текущее `queued` без дубля.
    const repeated = await call(`/api/dictation/texts/${created.id}/format`, {
      method: "POST",
      key: randomUUID(),
    });
    expect(repeated.status).toBe(202);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(repeated)).text
        .formatStatus,
    ).toBe("queued");
    const storedQueued = await app.repositories.dictationTexts.findById(
      alice.authorId,
      created.id,
    );
    expect(storedQueued?.formatAttempts).toBe(0);

    // Повтор после `ready` снова ставит задачу, не меняя сырой текст и главу.
    await setFormatted(alice.authorId, created.id, FORMATTED_SECRET);
    const requeue = await call(`/api/dictation/texts/${created.id}/format`, {
      method: "POST",
      key: randomUUID(),
    });
    expect(requeue.status).toBe(202);
    const requeued = dictationTextDetailResponseSchema.parse(await jsonOf(requeue));
    expect(requeued.text.formatStatus).toBe("queued");
    expect(requeued.text.rawText).toBe(RAW_SECRET);
    expect(requeued.text.formattedText).toBe(FORMATTED_SECRET);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
    expect(vi.mocked(queue.wake)).toHaveBeenCalledTimes(3);
  });

  it("перевод в черновик: 200 draft, повтор идемпотентен и не меняет главу", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const key = randomUUID();
    const first = await call(`/api/dictation/texts/${created.id}/draft`, {
      method: "POST",
      key,
    });
    expect(first.status).toBe(200);
    const firstBody = await jsonOf(first);
    const parsed = dictationTextDetailResponseSchema.parse(firstBody);
    expect(parsed.text.state).toBe("draft");
    expect(parsed.text.rawText).toBe(RAW_SECRET);
    expect(parsed.text.formatStatus).toBe("idle");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    const replay = await call(`/api/dictation/texts/${created.id}/draft`, {
      method: "POST",
      key,
    });
    expect(replay.status).toBe(200);
    expect(await jsonOf(replay)).toEqual(firstBody);

    const anotherKey = await call(`/api/dictation/texts/${created.id}/draft`, {
      method: "POST",
      key: randomUUID(),
    });
    expect(anotherKey.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(anotherKey)).text.state,
    ).toBe("draft");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items[0]?.state).toBe("draft");
  });

  it("подтверждение raw: запись в главу, повтор с тем же и другим ключом без дубля", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const key = randomUUID();
    const first = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "raw" },
    });
    expect(first.status).toBe(200);
    const firstBody = await jsonOf(first);
    const appended = dictationTextConfirmResponseSchema.parse(firstBody);
    expect(appended.kind).toBe("appended");
    if (appended.kind !== "appended") {
      throw new Error("ожидался appended");
    }
    expect(appended.textId).toBe(created.id);
    expect(appended.chapter.id).toBe(alice.chapterId);
    expect(appended.chapter.text).toBe(RAW_SECRET);
    expect(appended.addedWords).toBe(4);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe(RAW_SECRET);

    // Запись исчезла из активного списка и из деталей.
    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items).toHaveLength(0);
    expect((await call(`/api/dictation/texts/${created.id}`)).status).toBe(404);

    // Повтор с тем же ключом возвращает сохранённый ответ.
    const replay = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "raw" },
    });
    expect(replay.status).toBe(200);
    expect(await jsonOf(replay)).toEqual(firstBody);

    // Другой ключ и другой запрос не добавляют текст второй раз.
    const anotherKey = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key: randomUUID(),
      body: { variant: "raw" },
    });
    expect(anotherKey.status).toBe(200);
    const secondBody = dictationTextConfirmResponseSchema.parse(
      await jsonOf(anotherKey),
    );
    expect(secondBody.kind).toBe("appended");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe(RAW_SECRET);
  });

  it("подтверждение formatted: 409 format_not_ready до ready и запись выбранного варианта в явную главу", async () => {
    const alice = await seedAuthor(ALICE);
    const secondChapter = await app.chapters.addChapter(alice.authorId, {
      title: "Глава 2",
    });
    if (secondChapter.kind !== "created") {
      throw new Error("вторая глава не создана");
    }
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const key = randomUUID();
    const notReady = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "formatted" },
    });
    expect(notReady.status).toBe(409);
    const notReadyBody = await jsonOf(notReady);
    expect(errorCodeOf(notReadyBody)).toBe("format_not_ready");
    expect(errorMessageOf(notReadyBody)).toBe(
      DICTATION_FORMAT_NOT_READY_MESSAGE,
    );
    expect(String(errorMessageOf(notReadyBody))).toMatch(/[А-Яа-яЁё]/u);
    expect(JSON.stringify(notReadyBody)).not.toContain(RAW_SECRET);

    // Ошибка не кэшируется и не меняет запись/главу.
    expect(
      dictationTextsListResponseSchema.parse(
        await jsonOf(await call("/api/dictation/texts")),
      ).items,
    ).toHaveLength(1);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    await setFormatted(alice.authorId, created.id, FORMATTED_SECRET);
    const detail = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(detail.text.formatStatus).toBe("ready");
    expect(detail.text.formattedText).toBe(FORMATTED_SECRET);

    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items[0]?.hasFormatted).toBe(true);

    // Тот же ключ после снятия 409 снова свободен; явная своя глава выбирается.
    const confirmed = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "formatted", chapterId: secondChapter.chapter.id },
    });
    expect(confirmed.status).toBe(200);
    const outcome = dictationTextConfirmResponseSchema.parse(
      await jsonOf(confirmed),
    );
    expect(outcome.kind).toBe("appended");
    if (outcome.kind !== "appended") {
      throw new Error("ожидался appended");
    }
    expect(outcome.chapter.id).toBe(secondChapter.chapter.id);
    expect(outcome.chapter.text).toBe(FORMATTED_SECRET);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
  });

  it("удалённая целевая глава даёт draft_saved и не меняет главы", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();
    await app.chapters.deleteChapter(alice.authorId, alice.chapterId);

    const key = randomUUID();
    const saved = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "raw" },
    });
    expect(saved.status).toBe(200);
    const savedBody = await jsonOf(saved);
    const outcome = dictationTextConfirmResponseSchema.parse(savedBody);
    expect(outcome.kind).toBe("draft_saved");
    if (outcome.kind !== "draft_saved") {
      throw new Error("ожидался draft_saved");
    }
    expect(outcome.textId).toBe(created.id);
    expect(outcome.message).toBe(DRAFT_SAVED_MESSAGE);
    expect(outcome.text.state).toBe("draft");
    expect(outcome.text.rawText).toBe(RAW_SECRET);
    expect(outcome.text.target).toBeNull();

    const chapters = await app.repositories.chapters.listByBook(
      alice.authorId,
      alice.bookId,
    );
    expect(chapters).toHaveLength(0);

    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.state).toBe("draft");
    expect(list.items[0]?.target).toBeNull();

    // Повтор с другим ключом по-прежнему безопасен: глава не появляется.
    const replay = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key: randomUUID(),
      body: { variant: "raw" },
    });
    expect(replay.status).toBe(200);
    expect(
      dictationTextConfirmResponseSchema.parse(await jsonOf(replay)).kind,
    ).toBe("draft_saved");
  });

  it("409 chapter_busy оставляет текст активным и позволяет повторить", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    let busy = true;
    const chapters: ChapterService = {
      ...app.chapters,
      appendToChapter: async (ownerId, chapterId, addition) => {
        if (busy) {
          busy = false;
          throw new ChapterBusyError();
        }
        return app.chapters.appendToChapter(ownerId, chapterId, addition);
      },
    };
    await start({
      dictationTexts: service({ chapters }),
      chapters: app.chapters,
    });

    const key = randomUUID();
    const busyResponse = await call(
      `/api/dictation/texts/${created.id}/confirm`,
      { method: "POST", key, body: { variant: "raw" } },
    );
    expect(busyResponse.status).toBe(409);
    const busyBody = await jsonOf(busyResponse);
    expect(errorCodeOf(busyBody)).toBe("chapter_busy");
    expect(String(errorMessageOf(busyBody))).toMatch(/[А-Яа-яЁё]/u);
    expect(JSON.stringify(busyBody)).not.toContain(RAW_SECRET);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.id).toBe(created.id);

    // Ключ освобождён после 409: повтор с тем же ключом дописывает текст.
    const retried = await call(`/api/dictation/texts/${created.id}/confirm`, {
      method: "POST",
      key,
      body: { variant: "raw" },
    });
    expect(retried.status).toBe(200);
    expect(
      dictationTextConfirmResponseSchema.parse(await jsonOf(retried)).kind,
    ).toBe("appended");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe(RAW_SECRET);
  });

  it("404 одинаков для чужой записи, несуществующей записи и чужой явной главы", async () => {
    const alice = await seedAuthor(ALICE, { bookTitle: "Книга Алисы" });
    const bob = await seedAuthor(BOB, {
      bookTitle: "СЕКРЕТНАЯ КНИГА БОБА",
      chapterTitle: "СЕКРЕТНАЯ ГЛАВА БОБА",
    });
    const aliceService = service();
    const aliceText = await aliceService.createFromAsr(alice.authorId, RAW_SECRET);
    const bobService = service();
    const bobSecret = "СЕКРЕТНЫЙ ТЕКСТ БОБА";
    const bobText = await bobService.createFromAsr(bob.authorId, bobSecret);
    await start({ dictationTexts: aliceService });

    const missingId = randomUUID();
    const missing = await call(`/api/dictation/texts/${missingId}`);
    expect(missing.status).toBe(404);
    const baseline = await jsonOf(missing);
    expect(baseline).toEqual({
      error: { code: "not_found", message: NOT_FOUND_MESSAGE },
    });

    const foreignKeys = new Set<string>();
    const foreignGet = await call(`/api/dictation/texts/${bobText.id}`);
    expect(foreignGet.status).toBe(404);
    const foreignGetBody = await jsonOf(foreignGet);
    expect(foreignGetBody).toEqual(baseline);
    foreignKeys.add(JSON.stringify(foreignGetBody));

    for (const route of [
      { path: `/api/dictation/texts/${bobText.id}/format` },
      { path: `/api/dictation/texts/${bobText.id}/draft` },
      {
        path: `/api/dictation/texts/${bobText.id}/confirm`,
        body: { variant: "raw" },
      },
    ]) {
      const response = await call(route.path, {
        method: "POST",
        key: randomUUID(),
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      expect(response.status, route.path).toBe(404);
      const body = await jsonOf(response);
      expect(body, route.path).toEqual(baseline);
      foreignKeys.add(JSON.stringify(body));
    }

    const foreignDelete = await call(`/api/dictation/texts/${bobText.id}`, {
      method: "DELETE",
    });
    expect(foreignDelete.status).toBe(404);
    const foreignDeleteBody = await jsonOf(foreignDelete);
    expect(foreignDeleteBody).toEqual(baseline);

    // Явная чужая глава — тот же 404 и тот же конверт без названий/id/текста.
    const foreignChapter = await call(
      `/api/dictation/texts/${aliceText.id}/confirm`,
      {
        method: "POST",
        key: randomUUID(),
        body: { variant: "raw", chapterId: bob.chapterId },
      },
    );
    expect(foreignChapter.status).toBe(404);
    const foreignChapterBody = await jsonOf(foreignChapter);
    expect(foreignChapterBody).toEqual(baseline);

    const serialized = JSON.stringify([...foreignKeys, foreignChapterBody]);
    expect(serialized).not.toContain(bobText.id);
    expect(serialized).not.toContain(bob.chapterId);
    expect(serialized).not.toContain("СЕКРЕТНАЯ");
    expect(serialized).not.toContain(bobSecret);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
    expect(await chapterText(bob.authorId, bob.chapterId)).toBe("");

    // Изоляция списков: каждый автор видит только свои записи целиком.
    const aliceList = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(aliceList.items.map((item) => item.id)).toEqual([aliceText.id]);
    const bobList = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts", { userId: BOB })),
    );
    expect(bobList.items.map((item) => item.id)).toEqual([bobText.id]);
  });

  it("ownerId/telegramId/userId в query и теле не подменяют владельца новых маршрутов", async () => {
    const alice = await seedAuthor(ALICE, { bookTitle: "Книга Алисы" });
    const bob = await seedAuthor(BOB, {
      bookTitle: "СЕКРЕТНАЯ КНИГА БОБА",
      chapterTitle: "СЕКРЕТНАЯ ГЛАВА БОБА",
    });
    const bobSecret = "СЕКРЕТНЫЙ ТЕКСТ ДИКТОВКИ БОБА";
    const texts = service();
    const aliceText = await texts.createFromAsr(alice.authorId, RAW_SECRET);
    const bobText = await texts.createFromAsr(bob.authorId, bobSecret);
    await start({ dictationTexts: texts });

    const query = new URLSearchParams({
      ownerId: bob.authorId,
      telegramId: String(BOB),
      userId: String(BOB),
    });
    const list = await call(`/api/dictation/texts?${query.toString()}`);
    expect(list.status).toBe(200);
    const listJson = dictationTextsListResponseSchema.parse(await jsonOf(list));
    expect(listJson.items.map((item) => item.id)).toEqual([aliceText.id]);
    expect(JSON.stringify(listJson)).not.toContain(bobSecret);

    const spoofBody = {
      ownerId: bob.authorId,
      telegramId: BOB,
      userId: BOB,
    };
    const draft = await call(`/api/dictation/texts/${aliceText.id}/draft`, {
      method: "POST",
      key: randomUUID(),
      body: spoofBody,
    });
    expect(draft.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(draft)).text.state,
    ).toBe("draft");

    const confirm = await call(
      `/api/dictation/texts/${aliceText.id}/confirm`,
      {
        method: "POST",
        key: randomUUID(),
        body: { variant: "raw", ...spoofBody },
      },
    );
    expect(confirm.status).toBe(200);
    const confirmBody = await jsonOf(confirm);
    expect(confirmBody["kind"]).toBe("appended");
    expect(JSON.stringify(confirmBody)).not.toContain(bob.authorId);
    expect(JSON.stringify(confirmBody)).not.toContain(bobSecret);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe(RAW_SECRET);
    expect(await chapterText(bob.authorId, bob.chapterId)).toBe("");
    const bobRow = await app.repositories.dictationTexts.findById(
      bob.authorId,
      bobText.id,
    );
    expect(bobRow).toMatchObject({
      rawText: bobSecret,
      state: "unconfirmed",
      formatStatus: "idle",
    });
  });

  it("невалидные UUID и вариант — 400 validation_error с русским текстом", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const invalidIdRequests: { path: string; method: string; body?: unknown }[] = [
      { path: "/api/dictation/texts/not-a-uuid", method: "GET" },
      { path: "/api/dictation/texts/not-a-uuid", method: "DELETE" },
      { path: "/api/dictation/texts/not-a-uuid/format", method: "POST" },
      { path: "/api/dictation/texts/not-a-uuid/draft", method: "POST" },
      {
        path: "/api/dictation/texts/not-a-uuid/confirm",
        method: "POST",
        body: { variant: "raw" },
      },
    ];
    for (const item of invalidIdRequests) {
      const response = await call(item.path, {
        method: item.method,
        ...(item.method === "POST" ? { key: randomUUID() } : {}),
        ...(item.body === undefined ? {} : { body: item.body }),
      });
      expect(response.status, `${item.method} ${item.path}`).toBe(400);
      const body = await jsonOf(response);
      expect(errorCodeOf(body), item.path).toBe("validation_error");
      expect(String(errorMessageOf(body))).toMatch(/[А-Яа-яЁё]/u);
    }

    const badVariant = await call(
      `/api/dictation/texts/${created.id}/confirm`,
      {
        method: "POST",
        key: randomUUID(),
        body: { variant: "other" },
      },
    );
    expect(badVariant.status).toBe(400);
    const badVariantBody = await jsonOf(badVariant);
    expect(errorCodeOf(badVariantBody)).toBe("validation_error");
    expect(String(errorMessageOf(badVariantBody))).toMatch(/[А-Яа-яЁё]/u);

    const badChapter = await call(
      `/api/dictation/texts/${created.id}/confirm`,
      {
        method: "POST",
        key: randomUUID(),
        body: { variant: "raw", chapterId: "not-a-uuid" },
      },
    );
    expect(badChapter.status).toBe(400);
    expect(errorCodeOf(await jsonOf(badChapter))).toBe("validation_error");

    const detail = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(detail.text.rawText).toBe(RAW_SECRET);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
  });

  it("DELETE идемпотентен для своей записи (204) и даёт 404 для чужой/несуществующей", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const first = await call(`/api/dictation/texts/${created.id}`, {
      method: "DELETE",
    });
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");

    const second = await call(`/api/dictation/texts/${created.id}`, {
      method: "DELETE",
    });
    expect(second.status).toBe(204);
    expect(await second.text()).toBe("");

    const row = await app.database.pool.query<{
      raw_text: string;
      deleted_at: Date | string | null;
    }>(
      "select raw_text, deleted_at from dictation_texts where id = $1",
      [created.id],
    );
    expect(row.rows[0]?.raw_text).toBe("");
    expect(row.rows[0]?.deleted_at).not.toBeNull();

    expect((await call(`/api/dictation/texts/${created.id}`)).status).toBe(404);
    expect(
      dictationTextsListResponseSchema.parse(
        await jsonOf(await call("/api/dictation/texts")),
      ).items,
    ).toHaveLength(0);

    const foreign = await call(`/api/dictation/texts/${randomUUID()}`, {
      method: "DELETE",
    });
    expect(foreign.status).toBe(404);
    expect(errorCodeOf(await jsonOf(foreign))).toBe("not_found");
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
  });

  it("без сервиса/базы все новые маршруты отвечают 503 tma_unavailable", async () => {
    const started = await startTestServer({
      config: testConfig(),
      now: () => NOW_MS,
    });
    servers.push(started);
    server = started;
    const textId = randomUUID();
    const requests: { path: string; method: string; body?: unknown }[] = [
      { path: "/api/dictation/texts", method: "GET" },
      { path: `/api/dictation/texts/${textId}`, method: "GET" },
      { path: `/api/dictation/texts/${textId}/format`, method: "POST" },
      { path: `/api/dictation/texts/${textId}/draft`, method: "POST" },
      {
        path: `/api/dictation/texts/${textId}/confirm`,
        method: "POST",
        body: { variant: "raw" },
      },
      { path: `/api/dictation/texts/${textId}`, method: "DELETE" },
    ];
    for (const item of requests) {
      const response = await call(item.path, {
        method: item.method,
        ...(item.method === "POST" ? { key: randomUUID() } : {}),
        ...(item.body === undefined ? {} : { body: item.body }),
      });
      expect(response.status, `${item.method} ${item.path}`).toBe(503);
      const body = await jsonOf(response);
      expect(errorCodeOf(body), item.path).toBe("tma_unavailable");
      expect(String(errorMessageOf(body))).toMatch(/[А-Яа-яЁё]/u);
    }
  });

  it("логи не содержат текста, initData, ключа и id в шаблоне пути", async () => {
    const alice = await seedAuthor(ALICE);
    const serviceLogs: CapturingLogger = createCapturingLogger();
    const textService = service({ logger: serviceLogs });
    const created = await textService.createFromAsr(alice.authorId, RAW_SECRET);
    await setFormatted(alice.authorId, created.id, FORMATTED_SECRET);
    const started = await start({ dictationTexts: textService });
    const key = randomUUID();

    const detail = await call(`/api/dictation/texts/${created.id}`);
    expect(detail.status).toBe(200);
    const formatted = await call(
      `/api/dictation/texts/${created.id}/confirm`,
      {
        method: "POST",
        key,
        body: { variant: "formatted" },
      },
    );
    expect(formatted.status).toBe(200);

    const dump = JSON.stringify([serviceLogs.entries, started.logs]);
    expect(dump).not.toContain(RAW_SECRET);
    expect(dump).not.toContain(FORMATTED_SECRET);
    expect(dump).not.toContain(initDataFor(ALICE));
    expect(dump).not.toContain(key);
    // Access-лог пишет шаблон маршрута, а не id записи.
    const routes = started.logs
      .filter((entry) => entry.message === "http-запрос")
      .map((entry) => entry.fields["route"]);
    expect(routes).toContain("/api/dictation/texts/:textId");
    expect(routes).toContain("/api/dictation/texts/:textId/confirm");
    expect(
      routes.every(
        (route) => typeof route !== "string" || !route.includes(created.id),
      ),
    ).toBe(true);
  });
});
