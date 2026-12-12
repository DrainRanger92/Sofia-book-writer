/**
 * HTTP API решения по правке TMA (T-012, specs/003-tma/plan.md §4.2–§4.3):
 * `POST /api/edits/:editId/apply`, `POST /api/edits/:editId/reject` и
 * `POST /api/edits/undo`.
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem`, фейковых LLM/часах и
 * `initData`: сеть наружу, реальные токены, Telegram и `.env` не нужны.
 *
 * Проверяются: применение с обновлённой главой и объёмом, повтор и решение уже
 * принятой правки (`409 edit_already_decided`), устаревший `base_hash`
 * (`409 edit_stale`) без потери нового текста, чужая правка (`404 not_found`),
 * правка не от активной главы (`409 edit_not_active_chapter`) и отсутствие
 * активной главы (`409 no_active_chapter`), отказ без изменения текста, отмена
 * с `restoredWords` и `409 nothing_to_undo`/`chapter_changed`, откат при ошибке
 * БД (на `pg-mem` проверяется текст; настоящий откат — opt-in live-тест), ответы
 * без лишнего текста рукописи и отсутствие решения и текста в логах.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  editApplyResponseSchema,
  editPreviewResponseSchema,
  editRejectResponseSchema,
  editUndoResponseSchema,
} from "../src/api/contracts.js";
import { splitParagraphs } from "../src/domain/edit-plan.js";
import type { Author, Chapter, EditOperation, EditPlan } from "../src/domain/types.js";
import { countWords } from "../src/domain/word-count.js";
import { createEditRoutes } from "../src/http/api/handlers/edits.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { ChapterService } from "../src/services/chapters.js";
import type { EditService } from "../src/services/edits.js";
import type { ApiRoute } from "../src/http/api/router.js";
import { createFakeLlm, type FakeLlm } from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import { TEST_PUBLIC_URL, buildSignedInitData } from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_830_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 850_001;
const BOB = 850_002;

const INSTRUCTION = "удали последний";
const CHAPTER_TEXT = "Первый абзац.\n\nВторой абзац длинный.\n\nТретий абзац.";
const AFTER_DELETE = "Первый абзац.\n\nВторой абзац длинный.";
const DICTATED = "Новая диктовка после правки.";

interface EditRow {
  status: string;
  after_text: string | null;
  before_text: string;
  undone_at: Date | string | null;
}

interface Harness {
  app: TestApp;
  logs: ReturnType<typeof createCapturingLogger>;
  llm: FakeLlm;
  edits: EditService;
  uploadDir: string;
}

/** План так, как его возвращает порт LLM: хеш и предпросмотр считает сервис. */
function modelPlan(operations: EditOperation[]): EditPlan {
  return {
    summary: "Удаляет последний абзац.",
    operations,
    previewText: "",
    baseHash: "",
  };
}

function planner(operations: EditOperation[] = [{ type: "delete_last" }]): FakeLlm {
  return createFakeLlm(
    async (text) => text,
    async () => modelPlan(operations),
  );
}

function initDataFor(telegramId = ALICE): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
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

describe("HTTP API применения, отказа и отмены правки (T-012)", () => {
  let app: TestApp;
  let uploadDir: string;
  let servers: TestServer[];

  async function createHarness(
    options: { chapters?: ChapterService; llm?: LlmPort } = {},
  ): Promise<Harness> {
    const logs = createCapturingLogger();
    const llm = (options.llm ?? planner()) as FakeLlm;
    const edits = createTestEditService({
      app,
      messaging: createFakeMessagingPort(),
      logger: logs,
      llm,
      ...(options.chapters === undefined ? {} : { chapters: options.chapters }),
      now: () => new Date(NOW_MS),
      clockMs: () => NOW_MS,
    }).service;
    return { app, logs, llm, edits, uploadDir };
  }

  async function startServer(harness: Harness): Promise<TestServer> {
    const server = await startTestServer({
      app: harness.app,
      edits: harness.edits,
      uploadTmpDir: harness.uploadDir,
      now: () => NOW_MS,
    });
    servers.push(server);
    return server;
  }

  /** Автор с активной главой из трёх абзацев. */
  async function seedActiveChapter(
    telegramId: number,
    text = CHAPTER_TEXT,
  ): Promise<{ author: Author; chapter: Chapter }> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, {
      title: "Глава первая",
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    for (const paragraph of splitParagraphs(text)) {
      await app.chapters.appendToChapter(author.id, added.chapter.id, paragraph);
    }
    return { author, chapter: added.chapter };
  }

  function postDecision(
    server: TestServer,
    path: string,
    telegramId = ALICE,
  ): Promise<Response> {
    // Заголовка `Idempotency-Key` нет: решение идемпотентно естественно.
    return fetch(`${server.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "x-telegram-init-data": initDataFor(telegramId),
        origin: TEST_PUBLIC_URL,
      },
    });
  }

  function postInstruction(server: TestServer, telegramId = ALICE): Promise<Response> {
    return fetch(`${server.baseUrl}/api/edits/text`, {
      method: "POST",
      headers: {
        "x-telegram-init-data": initDataFor(telegramId),
        origin: TEST_PUBLIC_URL,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({ instruction: INSTRUCTION }),
    });
  }

  async function propose(server: TestServer, telegramId = ALICE): Promise<string> {
    const response = await postInstruction(server, telegramId);
    expect(response.status).toBe(201);
    return editPreviewResponseSchema.parse(await response.json()).editId;
  }

  async function editRows(): Promise<EditRow[]> {
    const result = await app.database.pool.query<EditRow>(
      "select status, after_text, before_text, undone_at from edits order by created_at asc",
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

  async function countRows(table: string): Promise<number> {
    const result = await app.database.pool.query<{ n: number }>(
      `select count(*)::int as n from ${table}`,
    );
    return result.rows[0]?.n ?? 0;
  }

  beforeEach(async () => {
    app = await createTestApp();
    uploadDir = await mkdtemp(join(tmpdir(), "sofia-edit-decision-"));
    servers = [];
  });

  afterEach(async () => {
    for (const server of servers) {
      await server.close();
    }
    await app.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  it("apply возвращает обновлённую главу, повтор — 409 edit_already_decided", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);
    // Ключ есть только у предложения правки; само решение его не требует.
    expect(await countRows("api_requests")).toBe(1);

    const response = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(response.status).toBe(200);
    const body = editApplyResponseSchema.parse(await response.json());
    expect(body.kind).toBe("applied");
    expect(body.chapter.id).toBe(chapter.id);
    expect(body.chapter.title).toBe("Глава первая");
    expect(body.chapter.text).toBe(AFTER_DELETE);
    expect(body.chapter.wordCount).toBe(countWords(AFTER_DELETE));
    // Ответ — только решение и обновлённая глава владельца; плана, сводки и
    // инструкции в нём нет.
    expect(Object.keys(body).sort()).toEqual(["chapter", "kind"]);
    expect(Object.keys(body.chapter).sort()).toEqual([
      "id",
      "position",
      "text",
      "title",
      "wordCount",
    ]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(INSTRUCTION);
    expect(raw).not.toContain("Удаляет последний абзац.");

    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect(await editRows()).toEqual([
      expect.objectContaining({ status: "applied", after_text: AFTER_DELETE }),
    ]);
    // Решение не резервирует свой ключ: счётчик остался прежним.
    expect(await countRows("api_requests")).toBe(1);

    // Повторное подтверждение: решение уже принято, текст не переписывается.
    const repeated = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(repeated.status).toBe(409);
    expect(errorCodeOf(await jsonOf(repeated))).toBe("edit_already_decided");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect((await editRows())[0]?.status).toBe("applied");

    // Отказ после применения тоже не перезаписывает решение.
    const rejectedAfterApply = await postDecision(
      server,
      `/api/edits/${editId}/reject`,
    );
    expect(rejectedAfterApply.status).toBe(409);
    expect(errorCodeOf(await jsonOf(rejectedAfterApply))).toBe(
      "edit_already_decided",
    );
    expect((await editRows())[0]?.status).toBe("applied");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
  });

  it("изменённая после плана глава: 409 edit_stale, новый текст остаётся", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);

    // После плана пришла диктовка: `base_hash` больше не совпадает.
    await app.repositories.chapters.appendText(author.id, chapter.id, DICTATED);
    const changed = `${CHAPTER_TEXT}\n\n${DICTATED}`;
    expect(await chapterText(chapter.id)).toBe(changed);

    const response = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(response.status).toBe(409);
    const body = await jsonOf(response);
    expect(errorCodeOf(body)).toBe("edit_stale");
    // Ошибка не раскрывает ни старый, ни новый текст рукописи.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("Первый абзац.");
    expect(raw).not.toContain(DICTATED);

    expect(await chapterText(chapter.id)).toBe(changed);
    const row = (await editRows())[0];
    expect(row?.status).toBe("proposed");
    expect(row?.after_text).toBeNull();
  });

  it("чужая, несуществующая и не-UUID правка дают одинаковый 404 not_found", async () => {
    const harness = await createHarness();
    const alice = await seedActiveChapter(ALICE);
    await seedActiveChapter(BOB, "Первый абзац Боба.\n\nВторой абзац Боба.");
    const server = await startServer(harness);
    const editId = await propose(server, ALICE);

    const responses = [
      await postDecision(server, `/api/edits/${editId}/apply`, BOB),
      await postDecision(server, `/api/edits/${randomUUID()}/apply`, BOB),
      await postDecision(server, "/api/edits/not-a-uuid/apply", BOB),
    ];
    const bodies: Record<string, unknown>[] = [];
    for (const response of responses) {
      expect(response.status).toBe(404);
      const body = await jsonOf(response);
      bodies.push(body);
      expect(errorCodeOf(body)).toBe("not_found");
      expect(JSON.stringify(body)).not.toContain("Глава первая");
      expect(JSON.stringify(body)).not.toContain(editId);
    }
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[2]).toEqual(bodies[1]);

    // Чужой отказ — тот же 404; правка и текст владельца не меняются.
    const foreignReject = await postDecision(
      server,
      `/api/edits/${editId}/reject`,
      BOB,
    );
    expect(foreignReject.status).toBe(404);
    expect(errorCodeOf(await jsonOf(foreignReject))).toBe("not_found");

    expect((await editRows()).map((row) => row.status)).toEqual(["proposed"]);
    expect(await chapterText(alice.chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("правка не от активной главы — 409 edit_not_active_chapter, без активной — no_active_chapter", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);

    // Активной стала другая глава: план не переносится на неё.
    const second = await app.chapters.addChapter(author.id, { title: "Глава вторая" });
    if (second.kind !== "created") {
      throw new Error("вторая глава не создана");
    }

    const notActive = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(notActive.status).toBe(409);
    expect(errorCodeOf(await jsonOf(notActive))).toBe("edit_not_active_chapter");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("proposed");

    // Активной главы нет вовсе: тот же отказ до применения плана.
    await app.repositories.books.setActiveBookId(author.id, null);
    const noActive = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(noActive.status).toBe(409);
    expect(errorCodeOf(await jsonOf(noActive))).toBe("no_active_chapter");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect(await chapterText(second.chapter.id)).toBe("");
  });

  it("reject переводит правку в rejected, текст прежний, повтор не перезаписывает", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);

    const response = await postDecision(server, `/api/edits/${editId}/reject`);
    expect(response.status).toBe(200);
    const body = editRejectResponseSchema.parse(await response.json());
    expect(body).toEqual({ kind: "rejected" });
    // Отказ не отдаёт текст рукописи вообще.
    expect(JSON.stringify(body)).not.toContain("Первый абзац.");

    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("rejected");

    // Повторный отказ видит принятое решение и не меняет ни статус, ни текст.
    const repeated = await postDecision(server, `/api/edits/${editId}/reject`);
    expect(repeated.status).toBe(409);
    expect(errorCodeOf(await jsonOf(repeated))).toBe("edit_already_decided");
    expect((await editRows())[0]?.status).toBe("rejected");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);

    // Подтверждение отклонённой правки тоже ничего не применяет.
    const applied = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(applied.status).toBe(409);
    expect(errorCodeOf(await jsonOf(applied))).toBe("edit_already_decided");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("undo восстанавливает before_text и restoredWords, повтор — 409 nothing_to_undo", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);
    expect((await postDecision(server, `/api/edits/${editId}/apply`)).status).toBe(200);

    const response = await postDecision(server, "/api/edits/undo");
    expect(response.status).toBe(200);
    const body = editUndoResponseSchema.parse(await response.json());
    expect(body.kind).toBe("undone");
    expect(body.chapter.id).toBe(chapter.id);
    expect(body.chapter.text).toBe(CHAPTER_TEXT);
    expect(body.chapter.wordCount).toBe(countWords(CHAPTER_TEXT));
    expect(body.restoredWords).toBe(countWords(CHAPTER_TEXT));
    expect(Object.keys(body).sort()).toEqual(["chapter", "kind", "restoredWords"]);

    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    const row = (await editRows())[0];
    expect(row?.status).toBe("undone");
    expect(row?.undone_at).not.toBeNull();

    // Повторная отмена: нечего отменять, текст остаётся восстановленным.
    const repeated = await postDecision(server, "/api/edits/undo");
    expect(repeated.status).toBe(409);
    expect(errorCodeOf(await jsonOf(repeated))).toBe("nothing_to_undo");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("undone");
  });

  it("undo после изменения главы — 409 chapter_changed, новый текст остаётся", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);
    expect((await postDecision(server, `/api/edits/${editId}/apply`)).status).toBe(200);

    await app.repositories.chapters.appendText(author.id, chapter.id, DICTATED);
    const changed = `${AFTER_DELETE}\n\n${DICTATED}`;
    expect(await chapterText(chapter.id)).toBe(changed);

    const response = await postDecision(server, "/api/edits/undo");
    expect(response.status).toBe(409);
    const body = await jsonOf(response);
    expect(errorCodeOf(body)).toBe("chapter_changed");
    expect(JSON.stringify(body)).not.toContain(DICTATED);
    expect(JSON.stringify(body)).not.toContain("Первый абзац.");

    expect(await chapterText(chapter.id)).toBe(changed);
    // Правка остаётся применённой: отмена не состоялась.
    const row = (await editRows())[0];
    expect(row?.status).toBe("applied");
    expect(row?.undone_at).toBeNull();
  });

  it("undo без активной главы — 409 no_active_chapter, без правки — nothing_to_undo", async () => {
    const harness = await createHarness();
    const alice = await seedActiveChapter(ALICE);
    const bob = await seedActiveChapter(BOB, "Абзац Боба.");
    const server = await startServer(harness);
    const editId = await propose(server, ALICE);
    expect((await postDecision(server, `/api/edits/${editId}/apply`)).status).toBe(200);

    // У Боба активная глава есть, но применённых правок нет.
    const bobUndo = await postDecision(server, "/api/edits/undo", BOB);
    expect(bobUndo.status).toBe(409);
    expect(errorCodeOf(await jsonOf(bobUndo))).toBe("nothing_to_undo");
    expect(await chapterText(bob.chapter.id)).toBe("Абзац Боба.");

    // Без активной главы отменять нечего и некуда восстанавливать текст.
    await app.repositories.books.setActiveBookId(alice.author.id, null);
    const noActive = await postDecision(server, "/api/edits/undo");
    expect(noActive.status).toBe(409);
    expect(errorCodeOf(await jsonOf(noActive))).toBe("no_active_chapter");
    expect(await chapterText(alice.chapter.id)).toBe(AFTER_DELETE);
    expect((await editRows())[0]?.status).toBe("applied");
  });

  it("ошибка БД при записи текста: 500 без текста, глава остаётся прежней", async () => {
    // `pg-mem` не воспроизводит настоящий откат, поэтому здесь проверяется
    // ответ и неизменность главы; откат статуса — в opt-in live-тесте.
    const broken: ChapterService = {
      ...app.chapters,
      async replaceTextIfCurrent() {
        throw new Error("db-error");
      },
    };
    const harness = await createHarness({ chapters: broken });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);

    const response = await postDecision(server, `/api/edits/${editId}/apply`);
    expect(response.status).toBe(500);
    const body = await jsonOf(response);
    expect(errorCodeOf(body)).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("Первый абзац.");
    expect(JSON.stringify(body)).not.toContain("db-error");

    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);

    // Конфликт версии: compare-and-set не нашёл прежний текст (глава успела
    // измениться) — ответ тот же 500, текст главы не подменяется.
    const stale: ChapterService = {
      ...app.chapters,
      async replaceTextIfCurrent() {
        return null;
      },
    };
    const staleHarness = await createHarness({ chapters: stale });
    const staleServer = await startServer(staleHarness);
    const staleEditId = await propose(staleServer);
    const staleResponse = await postDecision(
      staleServer,
      `/api/edits/${staleEditId}/apply`,
    );
    expect(staleResponse.status).toBe(500);
    expect(errorCodeOf(await jsonOf(staleResponse))).toBe("internal_error");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("без сервиса правок apply, reject и undo отвечают 503 tma_unavailable", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startTestServer({
      app: harness.app,
      uploadTmpDir: harness.uploadDir,
      now: () => NOW_MS,
    });
    servers.push(server);

    const paths = [
      `/api/edits/${randomUUID()}/apply`,
      `/api/edits/${randomUUID()}/reject`,
      "/api/edits/undo",
    ];
    for (const path of paths) {
      const response = await postDecision(server, path);
      expect(response.status, path).toBe(503);
      expect(errorCodeOf(await jsonOf(response)), path).toBe("tma_unavailable");
    }
    expect(await countRows("edits")).toBe(0);
  });

  it("логи не содержат текста рукописи, инструкции и initData", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);
    expect((await postDecision(server, `/api/edits/${editId}/apply`)).status).toBe(200);
    expect((await postDecision(server, "/api/edits/undo")).status).toBe(200);

    const dump = JSON.stringify([harness.logs.entries, server.logs]);
    expect(dump).not.toContain(INSTRUCTION);
    expect(dump).not.toContain(CHAPTER_TEXT);
    expect(dump).not.toContain("Первый абзац.");
    expect(dump).not.toContain(AFTER_DELETE);
    expect(dump).not.toContain(initDataFor(ALICE));
    // Диагностика осталась: статусы, объёмы и шаблоны маршрутов.
    expect(dump).toContain('"status":"applied"');
    expect(dump).toContain('"status":"undone"');
    expect(dump).toContain("/api/edits/:editId/apply");
    expect(dump).toContain("/api/edits/undo");
  });

  it("маршруты решения: apply/reject по id и undo без id, POST без Origin — 403", async () => {
    const routes: ApiRoute[] = createEditRoutes({ edits: undefined });
    expect(
      routes
        .filter((route) => route.pattern.includes("apply") || route.pattern.includes("reject") || route.pattern.includes("undo"))
        .map((route) => `${route.method} ${route.pattern}`),
    ).toEqual([
      "POST /api/edits/undo",
      "POST /api/edits/:editId/apply",
      "POST /api/edits/:editId/reject",
    ]);

    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const editId = await propose(server);

    const noOrigin = await fetch(`${server.baseUrl}/api/edits/${editId}/apply`, {
      method: "POST",
      headers: { "x-telegram-init-data": initDataFor(ALICE) },
    });
    expect(noOrigin.status).toBe(403);
    expect(errorCodeOf(await jsonOf(noOrigin))).toBe("forbidden_origin");
    expect((await editRows())[0]?.status).toBe("proposed");
  });
});
