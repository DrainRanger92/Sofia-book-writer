/**
 * Общая обвязка матрицы изоляции T-019: два полных автора, HTTP-запрос с
 * типовыми заголовками, стабильный снимок таблиц и сервер на `pg-mem`.
 *
 * Сеть наружу, токены и живой Telegram не нужны: `initData` подписана тестовым
 * токеном, ASR/LLM и `MessagingPort` — фейки, аудиохранилище в памяти.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { createFileExportStorage } from "../../src/adapters/export/store.js";
import type { Config } from "../../src/config.js";
import { buildEditPlan } from "../../src/domain/edit-plan.js";
import type { EditOperation } from "../../src/domain/types.js";
import { createExportService } from "../../src/services/export.js";
import {
  createMemoryAudioStorage,
  type MemoryAudioStorage,
} from "./audio.js";
import { createFakeLlm, createTestDictation } from "./dictation.js";
import { createTestEditService } from "./edits.js";
import { TEST_PUBLIC_URL, buildSignedInitData } from "./init-data.js";
import { startTestServer, type TestServer } from "./http.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type CapturingLogger,
  type FakeMessagingPort,
} from "./messaging.js";
import { createAuthor, type TestApp } from "./services.js";

export const NOW_MS = 1_850_000_000_000;
export const NOW_SEC = Math.floor(NOW_MS / 1000);
export const ALICE = 850_001;
export const BOB = 850_002;
export const FIXED_NOW = new Date(NOW_MS);

export const ALICE_TITLE = "АЛИСА-КНИГА-СЕКРЕТ";
export const ALICE_CHAPTER_TITLE = "АЛИСА-ГЛАВА-СЕКРЕТ";
export const ALICE_TEXT = "Первый абзац АЛИСА-ТЕКСТ-СЕКРЕТ.\n\nВторой абзац Алисы.";
export const ALICE_PENDING = "АЛИСА-ОТЛОЖЕННЫЙ-ТЕКСТ";
export const ALICE_EDIT_SUMMARY = "АЛИСА-СВОДКА-ПРАВКИ";
export const ALICE_AUDIO_PATH = "/memory/audio/alice-secret.webm";
export const ALICE_DICTATION_RAW = "АЛИСА-ТЕКСТ-ДИКТОВКИ-СЕКРЕТ";

export const BOB_TITLE = "БОБ-КНИГА-СЕКРЕТ";
export const BOB_CHAPTER_TITLE = "БОБ-ГЛАВА-СЕКРЕТ";
export const BOB_TEXT = "Первый абзац БОБ-ТЕКСТ-СЕКРЕТ.\n\nВторой абзац Боба.";
export const BOB_PENDING = "БОБ-ОТЛОЖЕННЫЙ-ТЕКСТ";
export const BOB_EDIT_SUMMARY = "БОБ-СВОДКА-ПРАВКИ";
export const BOB_AUDIO_PATH = "/memory/audio/bob-secret.webm";
export const BOB_DICTATION_RAW = "БОБ-ТЕКСТ-ДИКТОВКИ-СЕКРЕТ";

export const AUDIO_BYTES = new TextEncoder().encode("АУДИО-СЕКРЕТ-БАЙТЫ");

/**
 * Ответ фейкового ASR диктовки. Экспортируется, чтобы тест логов проверял
 * именно тот текст, который попадает в главу, а не его копию в тесте.
 */
export const DICTATION_ASR_TEXT = "голосовая расшифровка";

export const NOT_FOUND_BODY = {
  error: { code: "not_found", message: "Не найдено." },
} as const;

export const UNAUTHORIZED_BODY = {
  error: { code: "unauthorized", message: "Откройте мини-приложение из бота." },
} as const;

export const FORBIDDEN_ORIGIN_BODY = {
  error: { code: "forbidden_origin", message: "Запрос отклонён." },
} as const;

export const PAYLOAD_TOO_LARGE_BODY = {
  error: { code: "payload_too_large", message: "Слишком большой запрос." },
} as const;

/** Таблицы, которые матрица снимает после каждого шага. */
const SNAPSHOT_TABLES = [
  "authors",
  "books",
  "chapters",
  "author_settings",
  "book_settings",
  "audio_files",
  "fragments",
  "edits",
  "pending_dictations",
  "dictation_runs",
  "api_requests",
  "dictation_texts",
] as const;

export interface SeededAuthor {
  author: { id: string; telegramId: number };
  book: { id: string; title: string };
  chapters: { id: string; title: string }[];
  activeChapterId: string;
  proposedEditId: string;
  appliedEditId: string;
  pendingId: string;
  audioFileId: string;
  text: string;
  pendingText: string;
  editSummary: string;
  audioPath: string;
  /** Не подтверждённый голосовой текст владельца (007/T-008). */
  dictationTextId: string;
  dictationRawText: string;
}

export interface IsolationHarness {
  app: TestApp;
  server: TestServer;
  logs: CapturingLogger;
  /** Диктовка с аудиохранилищем в памяти: тест проверяет, что файлов нет. */
  dictation: Omit<ReturnType<typeof createTestDictation>, "storage"> & {
    storage: MemoryAudioStorage;
  };
  edits: ReturnType<typeof createTestEditService>;
  messaging: FakeMessagingPort;
  uploadDir: string;
  exportDir: string;
}

const AUTHOR_PROFILES: Record<number, { firstName: string; username: string }> = {
  [ALICE]: { firstName: "Имя", username: "alice" },
  [BOB]: { firstName: "Имя", username: "bob" },
};

/** `initData` с корректной подписью тестового бота. */
export function initDataFor(
  telegramId = ALICE,
  overrides: Parameters<typeof buildSignedInitData>[0] = {},
): string {
  const profile = AUTHOR_PROFILES[telegramId] ?? {
    firstName: "София",
    username: "sofia",
  };
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    ...profile,
    ...overrides,
  });
}

export interface RequestOptions {
  method?: string;
  telegramId?: number;
  /** `undefined` — заголовок Origin TMA; `null` — без Origin. */
  origin?: string | null;
  key?: string;
  json?: unknown;
  raw?: Uint8Array;
  contentType?: string;
  durationSec?: number;
  /** Заголовок `X-Edit-Paragraph-Index` голосовой правки. */
  paragraphIndex?: string | number;
  /** Готовая (в том числе поддельная) строка `initData`; `null` — без заголовка. */
  initData?: string | null;
}

/** Запрос к API с типовыми заголовками; тело JSON или сырое аудио. */
export function api(
  server: TestServer,
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.initData !== null) {
    headers["x-telegram-init-data"] =
      options.initData ?? initDataFor(options.telegramId ?? ALICE);
  }
  const origin = options.origin === undefined ? TEST_PUBLIC_URL : options.origin;
  if (origin !== null) {
    headers["origin"] = origin;
  }
  if (options.key !== undefined) {
    headers["idempotency-key"] = options.key;
  }
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (options.contentType !== undefined) {
    headers["content-type"] = options.contentType;
  }
  if (options.durationSec !== undefined) {
    headers["x-audio-duration-sec"] = String(options.durationSec);
  }
  if (options.paragraphIndex !== undefined) {
    headers["x-edit-paragraph-index"] = String(options.paragraphIndex);
  }

  const body =
    options.json !== undefined
      ? JSON.stringify(options.json)
      : options.raw === undefined
        ? undefined
        : options.raw;

  return fetch(`${server.baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

/** Читает тело, проверяет статус, JSON-тип и точный конверт ответа. */
export async function expectBody(
  response: Response,
  status: number,
  expected: unknown,
): Promise<string> {
  const text = await response.text();
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(JSON.parse(text)).toEqual(expected);
  return text;
}

export function expectNoMarkers(text: string, markers: readonly string[]): void {
  for (const marker of markers) {
    expect(text, marker).not.toContain(marker);
  }
}

/**
 * Стабильный снимок всех таблиц: порядок строк и колонок не зависит от SQL.
 * `authors.updated_at` обновляется на каждом запросе (`ensureAuthor`), поэтому в
 * снимке данных он не участвует.
 */
export async function snapshot(app: TestApp): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    const rows = await app.database.pool.query<Record<string, unknown>>(
      `select * from ${table}`,
    );
    result[table] = rows.rows
      .map((row) => {
        const stable =
          table === "authors"
            ? Object.fromEntries(
                Object.entries(row).filter(([key]) => key !== "updated_at"),
              )
            : row;
        return JSON.stringify(
          Object.fromEntries(
            Object.keys(stable)
              .sort()
              .map((key) => [key, stable[key]]),
          ),
        );
      })
      .sort();
  }
  return result;
}

export async function countRows(app: TestApp, table: string): Promise<number> {
  const result = await app.database.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table}`,
  );
  return result.rows[0]?.n ?? 0;
}

/** Полный автор: книга, две главы с текстом, proposed/applied правки, pending, аудио. */
export async function seedAuthor(
  app: TestApp,
  telegramId: number,
  label: "alice" | "bob",
): Promise<SeededAuthor> {
  const title = label === "alice" ? ALICE_TITLE : BOB_TITLE;
  const chapterTitle = label === "alice" ? ALICE_CHAPTER_TITLE : BOB_CHAPTER_TITLE;
  const text = label === "alice" ? ALICE_TEXT : BOB_TEXT;
  const pendingText = label === "alice" ? ALICE_PENDING : BOB_PENDING;
  const summary = label === "alice" ? ALICE_EDIT_SUMMARY : BOB_EDIT_SUMMARY;
  const audioPath = label === "alice" ? ALICE_AUDIO_PATH : BOB_AUDIO_PATH;
  const dictationRawText =
    label === "alice" ? ALICE_DICTATION_RAW : BOB_DICTATION_RAW;

  const author = await createAuthor(app, telegramId, label);
  const book = await app.books.createBook(author.id, title);
  const first = await app.chapters.addChapter(author.id, {
    title: chapterTitle,
    bookId: book.id,
  });
  if (first.kind !== "created") {
    throw new Error(`глава ${label} не создана`);
  }
  await app.chapters.appendToChapter(author.id, first.chapter.id, text);

  const second = await app.chapters.addChapter(author.id, {
    title: `${chapterTitle} вторая`,
    bookId: book.id,
  });
  if (second.kind !== "created") {
    throw new Error(`вторая глава ${label} не создана`);
  }
  await app.chapters.setActiveChapter(author.id, first.chapter.id);

  const chapterText = await app.repositories.chapters.findById(
    author.id,
    first.chapter.id,
  );
  if (chapterText === null) {
    throw new Error(`текст главы ${label} не прочитан`);
  }

  const planFor = (source: string, find: string, replace: string) =>
    buildEditPlan({
      summary,
      operations: [{ type: "replace_text", find, replace }],
      chapterText: source,
    });

  const appliedAfter = chapterText.text.replace("Второй", "Изменённый");
  const appliedPlan = planFor(chapterText.text, "Второй", "Изменённый");
  const applied = await app.repositories.edits.create(author.id, {
    chapterId: first.chapter.id,
    instruction: `правка ${label}`,
    plan: appliedPlan,
    beforeText: chapterText.text,
    baseHash: appliedPlan.baseHash,
  });
  if (applied === null) {
    throw new Error(`applied-правка ${label} не создана`);
  }
  const marked = await app.repositories.edits.markApplied(
    author.id,
    applied.id,
    appliedAfter,
    FIXED_NOW,
  );
  if (marked === null) {
    throw new Error(`applied-правка ${label} не применена`);
  }
  await app.database.pool.query("update chapters set text = $1 where id = $2", [
    appliedAfter,
    first.chapter.id,
  ]);

  // `beforeText` и `baseHash` — от одного и того же текста главы: уже
  // применённая выше правка изменила текст, поэтому план строится по
  // `appliedAfter`, иначе будущее применение дало бы ложный `edit_stale`.
  const proposedPlan = planFor(appliedAfter, "Первый", "Новый");
  const proposed = await app.repositories.edits.create(author.id, {
    chapterId: first.chapter.id,
    instruction: `предпросмотр ${label}`,
    plan: proposedPlan,
    beforeText: appliedAfter,
    baseHash: proposedPlan.baseHash,
  });
  if (proposed === null) {
    throw new Error(`proposed-правка ${label} не создана`);
  }

  const pending = await app.repositories.pendingDictations.create(author.id, {
    text: pendingText,
    createdAt: FIXED_NOW,
    expiresAt: new Date(NOW_MS + 3_600_000),
  });
  const audio = await app.repositories.audioFiles.create(author.id, {
    telegramFileId: null,
    path: audioPath,
    mimeType: "audio/webm",
    durationSec: 10,
    sizeBytes: 100,
    createdAt: FIXED_NOW,
    expiresAt: new Date(NOW_MS + 86_400_000),
  });
  const dictationText = await app.repositories.dictationTexts.create(author.id, {
    rawText: dictationRawText,
    targetBookId: book.id,
    targetChapterId: first.chapter.id,
    createdAt: FIXED_NOW,
  });

  return {
    author,
    book,
    chapters: [
      { id: first.chapter.id, title: first.chapter.title },
      { id: second.chapter.id, title: second.chapter.title },
    ],
    activeChapterId: first.chapter.id,
    proposedEditId: proposed.id,
    appliedEditId: applied.id,
    pendingId: pending.id,
    audioFileId: audio.id,
    text: appliedAfter,
    pendingText,
    editSummary: summary,
    audioPath,
    dictationTextId: dictationText.id,
    dictationRawText,
  };
}

/** Маркеры автора, которых не должно быть ни в ответах, ни в логах. */
export function markersOf(seeded: SeededAuthor): string[] {
  return [
    seeded.book.title,
    ...seeded.chapters.map((chapter) => chapter.title),
    seeded.author.id,
    seeded.book.id,
    ...seeded.chapters.map((chapter) => chapter.id),
    seeded.proposedEditId,
    seeded.appliedEditId,
    seeded.pendingId,
    seeded.audioFileId,
    String(seeded.author.telegramId),
    seeded.text,
    seeded.pendingText,
    seeded.editSummary,
    seeded.audioPath,
    seeded.dictationTextId,
    seeded.dictationRawText,
  ];
}

/** Временные каталоги одной матрицы и серверы, которые надо закрыть. */
export interface IsolationDirs {
  uploadDir: string;
  exportDir: string;
}

export async function createIsolationDirs(): Promise<IsolationDirs> {
  return {
    uploadDir: await mkdtemp(join(tmpdir(), "sofia-t019-upload-")),
    exportDir: await mkdtemp(join(tmpdir(), "sofia-t019-export-")),
  };
}

export async function removeIsolationDirs(dirs: IsolationDirs): Promise<void> {
  await rm(dirs.uploadDir, { recursive: true, force: true });
  await rm(dirs.exportDir, { recursive: true, force: true });
}

/**
 * Поднимает сервер со всеми сервисами TMA поверх готового `pg-mem`. Настоящая
 * миграция уже применена в `createTestApp`; фейки — только порты ASR/LLM/Telegram.
 */
export async function startIsolationHarness(options: {
  app: TestApp;
  dirs: IsolationDirs;
  config?: Config;
}): Promise<IsolationHarness> {
  const { app, dirs } = options;
  const logs = createCapturingLogger();
  const messaging = createFakeMessagingPort();
  const storage = createMemoryAudioStorage();
  const dictation = createTestDictation({
    app,
    logger: logs,
    storage,
    asr: {
      async transcribe() {
        return { text: DICTATION_ASR_TEXT, model: "fake-asr" };
      },
    },
    llm: createFakeLlm(async (raw) => raw),
    now: () => FIXED_NOW,
    clockMs: () => 0,
  });
  const edits = createTestEditService({
    app,
    logger: logs,
    asr: {
      async transcribe() {
        return { text: "замени слово", model: "fake-asr" };
      },
    },
    llm: createFakeLlm(
      async (raw) => raw.trim(),
      async () => ({
        summary: "Сводка правки",
        operations: [
          { type: "replace_text", find: "Первый", replace: "Новый" },
        ] satisfies EditOperation[],
        previewText: "",
        baseHash: "",
      }),
    ),
    now: () => FIXED_NOW,
  });
  const exporter = createExportService({
    books: app.repositories.books,
    chapters: app.repositories.chapters,
    storage: createFileExportStorage(dirs.exportDir),
    messaging,
    logger: logs,
    now: () => FIXED_NOW,
  });
  const server = await startTestServer({
    app,
    dictation: dictation.service,
    dictationTexts: dictation.dictationTexts,
    edits: edits.service,
    exporter,
    uploadTmpDir: dirs.uploadDir,
    now: () => NOW_MS,
    ...(options.config === undefined ? {} : { config: options.config }),
  });

  return {
    app,
    server,
    logs,
    dictation: { ...dictation, storage },
    edits,
    messaging,
    uploadDir: dirs.uploadDir,
    exportDir: dirs.exportDir,
  };
}
