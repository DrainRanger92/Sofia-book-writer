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
  DICTATION_SEARCH_QUERY_TOO_LONG_MESSAGE,
  DICTATION_TITLE_MAX_LENGTH,
  DICTATION_TITLE_TOO_LONG_MESSAGE,
  dictationTextConfirmResponseSchema,
  dictationTextDetailResponseSchema,
  dictationTextsListResponseSchema,
} from "../src/api/contracts.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
} from "../src/adapters/llm-prompts.js";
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
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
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
    expect(item?.title).toBeNull();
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
    expect(detail.text.title).toBeNull();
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
      { path: "/api/dictation/texts?q=море", method: "GET" },
      { path: `/api/dictation/texts/${textId}`, method: "GET" },
      {
        path: `/api/dictation/texts/${textId}`,
        method: "PATCH",
        body: { title: "Новое название" },
      },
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

  it("PATCH переименовывает свой текст идемпотентно без ключа, null и пробелы очищают название", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();
    expect(await countApiRequests()).toBe(0);

    const before = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(before.text.title).toBeNull();

    const first = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: "  Название черновика  " },
    });
    expect(first.status).toBe(200);
    const firstJson = await jsonOf(first);
    const renamed = dictationTextDetailResponseSchema.parse(firstJson);
    expect(renamed.text.title).toBe("Название черновика");
    expect(renamed.text.rawText).toBe(RAW_SECRET);
    expect(renamed.text.state).toBe("unconfirmed");
    expect(renamed.text.formatStatus).toBe("idle");
    const serialized = JSON.stringify(firstJson);
    expect(serialized).not.toContain("ownerId");
    expect(serialized).not.toContain(alice.authorId);
    expect(await countApiRequests()).toBe(0);

    const list = dictationTextsListResponseSchema.parse(
      await jsonOf(await call("/api/dictation/texts")),
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.id).toBe(created.id);
    expect(list.items[0]?.title).toBe("Название черновика");

    // Повтор без ключа идемпотентен и не пишет строку идемпотентности.
    const repeated = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: "Название черновика" },
    });
    expect(repeated.status).toBe(200);
    expect(await jsonOf(repeated)).toEqual(firstJson);
    expect(await countApiRequests()).toBe(0);

    const cleared = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: null },
    });
    expect(cleared.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(cleared)).text.title,
    ).toBeNull();
    expect(
      dictationTextsListResponseSchema.parse(
        await jsonOf(await call("/api/dictation/texts")),
      ).items[0]?.title,
    ).toBeNull();

    const setAgain = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: "Снова название" },
    });
    expect(setAgain.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(setAgain)).text
        .title,
    ).toBe("Снова название");
    for (const blank of ["", "   \n\t  "]) {
      const response = await call(`/api/dictation/texts/${created.id}`, {
        method: "PATCH",
        body: { title: blank },
      });
      expect(response.status).toBe(200);
      expect(
        dictationTextDetailResponseSchema.parse(await jsonOf(response)).text
          .title,
      ).toBeNull();
    }
    const row = await app.database.pool.query<{ title: string | null }>(
      "select title from dictation_texts where id = $1",
      [created.id],
    );
    expect(row.rows[0]?.title).toBeNull();
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");
  });

  it("PATCH: отсутствие/неверный тип title — 400 validation_error, >200 — 400 title_too_long без потери текста", async () => {
    const alice = await seedAuthor(ALICE);
    const created = await service().createFromAsr(alice.authorId, RAW_SECRET);
    await start();

    const invalidBodies: unknown[] = [
      {},
      { title: 42 },
      { title: ["Название"] },
      { title: { value: "Название" } },
      { title: true },
      [],
      "Название",
    ];
    for (const body of invalidBodies) {
      const response = await call(`/api/dictation/texts/${created.id}`, {
        method: "PATCH",
        body,
      });
      expect(response.status, JSON.stringify(body)).toBe(400);
      const parsed = await jsonOf(response);
      expect(errorCodeOf(parsed), JSON.stringify(body)).toBe("validation_error");
      expect(String(errorMessageOf(parsed)), JSON.stringify(body)).toMatch(
        /[А-Яа-яЁё]/u,
      );
    }

    const intact = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(intact.text.title).toBeNull();
    expect(intact.text.rawText).toBe(RAW_SECRET);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    const tooLong = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: "я".repeat(DICTATION_TITLE_MAX_LENGTH + 1) },
    });
    expect(tooLong.status).toBe(400);
    const tooLongJson = await jsonOf(tooLong);
    expect(errorCodeOf(tooLongJson)).toBe("title_too_long");
    expect(errorMessageOf(tooLongJson)).toBe(DICTATION_TITLE_TOO_LONG_MESSAGE);
    expect(String(errorMessageOf(tooLongJson))).toMatch(/[А-Яа-яЁё]/u);
    expect(JSON.stringify(tooLongJson)).not.toContain(RAW_SECRET);

    const afterTooLong = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${created.id}`)),
    );
    expect(afterTooLong.text.title).toBeNull();
    expect(afterTooLong.text.rawText).toBe(RAW_SECRET);
    expect(
      dictationTextsListResponseSchema.parse(
        await jsonOf(await call("/api/dictation/texts")),
      ).items.map((item) => item.id),
    ).toEqual([created.id]);
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    const maxTitle = "я".repeat(DICTATION_TITLE_MAX_LENGTH);
    const accepted = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: maxTitle },
    });
    expect(accepted.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(accepted)).text.title,
    ).toBe(maxTitle);
  });

  it("PATCH: чужой, несуществующий, удалённый, подтверждённый и невалидный id дают одинаковый 404", async () => {
    const alice = await seedAuthor(ALICE, { bookTitle: "Книга Алисы" });
    const bob = await seedAuthor(BOB, {
      bookTitle: "СЕКРЕТНАЯ КНИГА БОБА",
      chapterTitle: "СЕКРЕТНАЯ ГЛАВА БОБА",
    });
    const texts = service();
    const aliceText = await texts.createFromAsr(alice.authorId, RAW_SECRET);
    const bobSecret = "СЕКРЕТНЫЙ ТЕКСТ БОБА";
    const bobText = await texts.createFromAsr(bob.authorId, bobSecret);
    const toDelete = await texts.createFromAsr(alice.authorId, "Удаляемый текст.");
    const toConfirm = await texts.createFromAsr(
      alice.authorId,
      "Подтверждаемый текст.",
    );
    await start({ dictationTexts: texts });

    const nonexistent = await call(`/api/dictation/texts/${randomUUID()}`, {
      method: "PATCH",
      body: { title: "Новое название" },
    });
    expect(nonexistent.status).toBe(404);
    const baseline = await jsonOf(nonexistent);
    expect(baseline).toEqual({
      error: { code: "not_found", message: NOT_FOUND_MESSAGE },
    });

    const bodies: Record<string, unknown>[] = [baseline];
    const expectSameNotFound = async (response: Response, label: string) => {
      expect(response.status, label).toBe(404);
      const body = await jsonOf(response);
      expect(body, label).toEqual(baseline);
      bodies.push(body);
    };

    await expectSameNotFound(
      await call(`/api/dictation/texts/${bobText.id}`, {
        method: "PATCH",
        body: { title: "Чужое название" },
      }),
      "чужой текст",
    );
    await expectSameNotFound(
      await call("/api/dictation/texts/not-a-uuid", {
        method: "PATCH",
        body: { title: "Новое название" },
      }),
      "невалидный id",
    );
    // Невалидный id отсекается до схемы тела и до SQL: ответ тот же 404.
    await expectSameNotFound(
      await call("/api/dictation/texts/not-a-uuid", {
        method: "PATCH",
        body: {},
      }),
      "невалидный id с неверным телом",
    );

    const deleted = await call(`/api/dictation/texts/${toDelete.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    await expectSameNotFound(
      await call(`/api/dictation/texts/${toDelete.id}`, {
        method: "PATCH",
        body: { title: "После удаления" },
      }),
      "удалённый текст",
    );

    const confirmed = await call(
      `/api/dictation/texts/${toConfirm.id}/confirm`,
      {
        method: "POST",
        key: randomUUID(),
        body: { variant: "raw" },
      },
    );
    expect(confirmed.status).toBe(200);
    const chapterBefore = await chapterText(alice.authorId, alice.chapterId);
    await expectSameNotFound(
      await call(`/api/dictation/texts/${toConfirm.id}`, {
        method: "PATCH",
        body: { title: "После подтверждения" },
      }),
      "подтверждённый текст",
    );
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe(chapterBefore);

    const serialized = JSON.stringify(bodies);
    expect(serialized).not.toContain(bobText.id);
    expect(serialized).not.toContain(bob.authorId);
    expect(serialized).not.toContain(bobSecret);
    expect(serialized).not.toContain("СЕКРЕТНАЯ");
    expect(serialized).not.toContain("Чужое название");
    expect(serialized).not.toContain("ownerId");

    const own = dictationTextDetailResponseSchema.parse(
      await jsonOf(await call(`/api/dictation/texts/${aliceText.id}`)),
    );
    expect(own.text.title).toBeNull();
    expect(own.text.rawText).toBe(RAW_SECRET);
    const bobRow = await app.repositories.dictationTexts.findById(
      bob.authorId,
      bobText.id,
    );
    expect(bobRow).toMatchObject({ title: null, rawText: bobSecret });
  });

  it("GET ?q=… ищет по названию и тексту без учёта регистра среди unconfirmed и draft", async () => {
    const alice = await seedAuthor(ALICE, { bookTitle: "Книга Алисы" });
    const bob = await seedAuthor(BOB, {
      bookTitle: "СЕКРЕТНАЯ КНИГА БОБА",
      chapterTitle: "СЕКРЕТНАЯ ГЛАВА БОБА",
    });
    const texts = service();
    const byTitle = await texts.createFromAsr(alice.authorId, "Первый сырой.");
    await texts.rename(alice.authorId, byTitle.id, "Повесть о Море");
    const byRaw = await texts.createFromAsr(
      alice.authorId,
      "На море шумели ВОЛНЫ.",
    );
    const draftByTitle = await texts.createFromAsr(
      alice.authorId,
      "Тихий текст.",
    );
    await texts.rename(alice.authorId, draftByTitle.id, "Черновик о Море");
    await texts.saveDraft(alice.authorId, draftByTitle.id);
    const draftByRaw = await texts.createFromAsr(
      alice.authorId,
      "В черновике тоже море шумит.",
    );
    await texts.saveDraft(alice.authorId, draftByRaw.id);
    const other = await texts.createFromAsr(alice.authorId, "Лес и деревья.");
    await texts.rename(alice.authorId, other.id, "Лесная история");
    const bobSecret = "ЧУЖОЕ МОРЕ";
    const bobText = await texts.createFromAsr(bob.authorId, bobSecret);
    await texts.rename(bob.authorId, bobText.id, "Чужое море");
    await start({ dictationTexts: texts });

    const ownIds = [
      byTitle.id,
      byRaw.id,
      draftByTitle.id,
      draftByRaw.id,
      other.id,
    ];
    const searchPath = (q: string): string =>
      `/api/dictation/texts?q=${encodeURIComponent(q)}`;
    const listOf = async (path: string) =>
      dictationTextsListResponseSchema.parse(
        await jsonOf(await call(path)),
      );

    const all = await listOf("/api/dictation/texts");
    expect(new Set(all.items.map((item) => item.id))).toEqual(new Set(ownIds));
    const titles = new Map(all.items.map((item) => [item.id, item.title]));
    expect(titles.get(byTitle.id)).toBe("Повесть о Море");
    expect(titles.get(byRaw.id)).toBeNull();
    expect(titles.get(draftByTitle.id)).toBe("Черновик о Море");
    expect(titles.get(draftByRaw.id)).toBeNull();
    expect(titles.get(other.id)).toBe("Лесная история");
    const allIds = all.items.map((item) => item.id);

    // Пустой/пробельный q и отсутствие q отдают весь активный список в том же порядке.
    for (const path of [
      "/api/dictation/texts",
      searchPath(""),
      searchPath("   "),
      searchPath("\n\t "),
    ]) {
      const list = await listOf(path);
      expect(list.items.map((item) => item.id), path).toEqual(allIds);
      const text = JSON.stringify(list);
      expect(text).not.toContain(bobSecret);
      expect(text).not.toContain(bobText.id);
      expect(text).not.toContain(bob.authorId);
    }

    const expectSearch = async (
      query: string,
      expectedIds: readonly string[],
    ): Promise<void> => {
      const list = await listOf(searchPath(query));
      const expectedInListOrder = allIds.filter((id) =>
        expectedIds.includes(id),
      );
      expect(list.items.map((item) => item.id), query).toEqual(
        expectedInListOrder,
      );
      const text = JSON.stringify(list);
      expect(text, query).not.toContain(bobSecret);
      expect(text, query).not.toContain("Чужое море");
      expect(text, query).not.toContain(bobText.id);
    };

    await expectSearch("море", [
      byTitle.id,
      byRaw.id,
      draftByTitle.id,
      draftByRaw.id,
    ]);
    await expectSearch("МОРЕ", [
      byTitle.id,
      byRaw.id,
      draftByTitle.id,
      draftByRaw.id,
    ]);
    await expectSearch("повесть", [byTitle.id]);
    await expectSearch("ПОВЕСТЬ", [byTitle.id]);
    await expectSearch("волны", [byRaw.id]);
    await expectSearch("ВОЛНЫ", [byRaw.id]);
    await expectSearch("ЧЕРНОВИК О МОРЕ", [draftByTitle.id]);
    await expectSearch("черновике", [draftByRaw.id]);
    await expectSearch("лесная", [other.id]);
    await expectSearch("чужое", []);

    // Поиск не меняет статусы, названия и тексты записей и не трогает главу.
    for (const [id, state, title] of [
      [byTitle.id, "unconfirmed", "Повесть о Море"],
      [byRaw.id, "unconfirmed", null],
      [draftByTitle.id, "draft", "Черновик о Море"],
      [draftByRaw.id, "draft", null],
      [other.id, "unconfirmed", "Лесная история"],
    ] as const) {
      const detail = dictationTextDetailResponseSchema.parse(
        await jsonOf(await call(`/api/dictation/texts/${id}`)),
      );
      expect(detail.text.state).toBe(state);
      expect(detail.text.formatStatus).toBe("idle");
      expect(detail.text.title).toBe(title);
    }
    expect(await chapterText(alice.authorId, alice.chapterId)).toBe("");

    // q длиннее 200 символов — русская ошибка 400, ровно 200 допустимо.
    const tooLong = await call(searchPath("я".repeat(DICTATION_TITLE_MAX_LENGTH + 1)));
    expect(tooLong.status).toBe(400);
    const tooLongBody = await jsonOf(tooLong);
    expect(errorCodeOf(tooLongBody)).toBe("validation_error");
    expect(errorMessageOf(tooLongBody)).toBe(
      DICTATION_SEARCH_QUERY_TOO_LONG_MESSAGE,
    );
    expect(errorMessageOf(tooLongBody)).toBe(
      "Строка поиска не длиннее 200 символов.",
    );
    const maxQuery = await listOf(searchPath("я".repeat(DICTATION_TITLE_MAX_LENGTH)));
    expect(maxQuery.items).toEqual([]);
  });

  it("неподдерживаемый метод на текстах отвечает 405 с Allow, включая PATCH", async () => {
    await seedAuthor(ALICE);
    await start();

    const listPut = await call("/api/dictation/texts", { method: "PUT" });
    expect(listPut.status).toBe(405);
    expect(listPut.headers.get("allow")).toBe("GET");
    expect(errorCodeOf(await jsonOf(listPut))).toBe("method_not_allowed");

    const detailPut = await call(`/api/dictation/texts/${randomUUID()}`, {
      method: "PUT",
    });
    expect(detailPut.status).toBe(405);
    expect(detailPut.headers.get("allow")).toBe("GET, PATCH, DELETE");
    const body = await jsonOf(detailPut);
    expect(errorCodeOf(body)).toBe("method_not_allowed");
    expect(String(errorMessageOf(body))).toMatch(/[А-Яа-яЁё]/u);
  });

  it("логи не содержат текста, названий, initData, ключа и id в шаблоне пути", async () => {
    const alice = await seedAuthor(ALICE);
    const serviceLogs: CapturingLogger = createCapturingLogger();
    const textService = service({ logger: serviceLogs });
    const created = await textService.createFromAsr(alice.authorId, RAW_SECRET);
    await setFormatted(alice.authorId, created.id, FORMATTED_SECRET);
    const started = await start({ dictationTexts: textService });
    const key = randomUUID();
    const titleSecret = "СЕКРЕТНОЕ-НАЗВАНИЕ-ЧЕРНОВИКА";
    const querySecret = "СЕКРЕТНЫЙ-ПОИСКОВЫЙ-ЗАПРОС";

    const detail = await call(`/api/dictation/texts/${created.id}`);
    expect(detail.status).toBe(200);
    const renamed = await call(`/api/dictation/texts/${created.id}`, {
      method: "PATCH",
      body: { title: titleSecret },
    });
    expect(renamed.status).toBe(200);
    expect(
      dictationTextDetailResponseSchema.parse(await jsonOf(renamed)).text.title,
    ).toBe(titleSecret);
    const search = await call(
      `/api/dictation/texts?q=${encodeURIComponent(querySecret)}`,
    );
    expect(search.status).toBe(200);
    expect(
      dictationTextsListResponseSchema.parse(await jsonOf(search)).items,
    ).toEqual([]);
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
    expect(dump).not.toContain(titleSecret);
    expect(dump).not.toContain(querySecret);
    expect(dump).not.toContain(initDataFor(ALICE));
    expect(dump).not.toContain(key);
    expect(dump).not.toContain("ownerId");
    expect(dump).not.toContain(alice.authorId);
    expect(dump).not.toContain(TEST_BOT_TOKEN);
    for (const promptMarker of [
      PLAN_EDIT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      FORMAT_TRANSCRIPT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      "Команда автора:",
      "Ниже расшифровка диктовки",
    ]) {
      if (promptMarker !== "") {
        expect(dump).not.toContain(promptMarker);
      }
    }
    // Access-лог пишет шаблон маршрута, а не id записи и не query.
    const routes = started.logs
      .filter((entry) => entry.message === "http-запрос")
      .map((entry) => entry.fields["route"]);
    expect(routes).toContain("/api/dictation/texts");
    expect(routes).toContain("/api/dictation/texts/:textId");
    expect(routes).toContain("/api/dictation/texts/:textId/confirm");
    expect(
      routes.every(
        (route) => typeof route !== "string" || !route.includes(created.id),
      ),
    ).toBe(true);
  });
});
