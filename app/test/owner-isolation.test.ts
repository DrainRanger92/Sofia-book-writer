/**
 * Аудит изоляции данных по владельцу (T-015).
 *
 * Тестовая матрица создаёт двух авторов с полным набором данных: книги, главы
 * с текстом, применённую и предложенную правки, аудио, фрагмент, отложенную
 * расшифровку и метрику диктовки. Дальше второй автор (гость) прогоняет id
 * первого через все команды, callback-кнопки, меню экспорта, правку, отмену и
 * публичные методы репозиториев.
 *
 * Инвариант каждого шага:
 * 1. ответ — «не найдено»/пустое состояние, без названий, текста и id владельца;
 * 2. данные владельца после шага побайтово те же (снимок всех его таблиц);
 * 3. временных файлов экспорта не осталось, чужие документы не отправлены.
 *
 * Сети, токенов, `.env` и живого Postgres не нужно: `pg-mem`, фейковые
 * `MessagingPort`/ASR/LLM и временный каталог экспорта.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import {
  EXPORT_CANCEL,
  MENU_BOOKS,
  MENU_CHAPTER_NEW,
  MENU_CHAPTERS,
  MENU_EDIT,
  MENU_EXPORT,
  MENU_HELP,
  MENU_NEW,
  MENU_STRUCTURE,
  bookSwitchCallback,
  chapterMoveCallback,
  chapterSelectCallback,
  editCancelCallback,
  editConfirmCallback,
  exportBookCallback,
  exportChapterCallback,
  exportChapterListCallback,
  exportFormatCallback,
  exportWholeBookCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  BOOK_NOT_FOUND,
  CALLBACK_OUTDATED,
  CHAPTER_NOT_FOUND,
  EDIT_NOT_FOUND,
  EXPORT_CANCELLED,
} from "../src/adapters/telegram/texts.js";
import { buildEditPlan } from "../src/domain/edit-plan.js";
import { NotFoundError } from "../src/domain/errors.js";
import type { Author, AuthorProfile, IncomingEvent } from "../src/domain/types.js";
import type { ExportFormat } from "../src/adapters/export/renderers.js";
import { createAudioService, type AudioService } from "../src/services/audio.js";
import {
  createExportService,
  type ExportService,
} from "../src/services/export.js";
import { createRouter, type Router } from "../src/services/router.js";
import { createMemoryAudioStorage } from "./helpers/audio.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
} from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type CapturingLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 1_440_001;
const OWNER_TELEGRAM_ID = 1_440_101;
const STRANGER_TELEGRAM_ID = 1_440_102;
/** Метки в названиях и тексте: по ним ловится утечка чужих данных. */
const OWNER_LABEL = "владельца";
const STRANGER_LABEL = "гостя";
const NOW = new Date("2026-02-14T10:00:00.000Z");
const CHAPTER_TEXT = (label: string): string =>
  `Первый абзац ${label}.\n\nВторой абзац ${label}.`;

/** Автор вместе со всеми своими объектами, которые нужны матрице. */
interface SeededAuthor {
  author: Author;
  profile: AuthorProfile;
  bookId: string;
  /** Две главы: вторая активная, на ней построены правки. */
  chapterIds: [string, string];
  appliedEditId: string;
  proposedEditId: string;
  audioFileId: string;
  pendingId: string;
}

type Rows = Record<string, unknown>[];

/** Все данные владельца: снимок до и после шага матрицы. */
type OwnerSnapshot = Record<string, unknown>;

interface OutputCursor {
  sent: number;
  edited: number;
  answered: number;
  documents: number;
}

interface Output {
  texts: string[];
  buttonTexts: string[];
  callbackData: string[];
  documentNames: string[];
}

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

function callbackEvent(author: AuthorProfile, data: string): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: null,
    callback: { id: `cb-${randomUUID()}`, data, messageId: 11 },
  };
}

function cursorOf(messaging: FakeMessagingPort): OutputCursor {
  return {
    sent: messaging.sent.length,
    edited: messaging.edited.length,
    answered: messaging.answered.length,
    documents: messaging.documents.length,
  };
}

/** Собирает всё, что бот успел отправить после снимка курсора. */
function outputSince(messaging: FakeMessagingPort, cursor: OutputCursor): Output {
  const sent = messaging.sent.slice(cursor.sent);
  const edited = messaging.edited.slice(cursor.edited);
  const answered = messaging.answered.slice(cursor.answered);
  const documents = messaging.documents.slice(cursor.documents);

  const keyboards = [...sent, ...edited].flatMap((message) => message.keyboard ?? []);
  return {
    texts: [
      ...sent.map((message) => message.text),
      ...edited.map((message) => message.text),
      ...answered.flatMap((answer) => (answer.text === undefined ? [] : [answer.text])),
    ],
    buttonTexts: keyboards.flat().map((button) => button.text),
    callbackData: keyboards.flat().map((button) => button.data),
    documentNames: documents.map(({ document }) => document.filename),
  };
}

describe("аудит изоляции данных по владельцу (T-015)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: CapturingLogger;
  let exportDirectory: string;
  let router: Router;
  let exporter: ExportService;
  let audioService: AudioService;
  let dictation: ReturnType<typeof createTestDictation>["service"];
  let editor: ReturnType<typeof createTestEditService>["service"];
  let owner: SeededAuthor;
  let stranger: SeededAuthor;

  async function rows(sql: string, params: unknown[] = []): Promise<Rows> {
    const result = await app.database.pool.query<Record<string, unknown>>(sql, params);
    return result.rows;
  }

  /**
   * Снимок всех строк владельца во всех таблицах. Сравнивается целиком, поэтому
   * тест поймает и изменение текста, и смену статуса правки, и новую запись.
   */
  async function snapshotOf(authorId: string): Promise<OwnerSnapshot> {
    return {
      books: await rows(
        "select id, title from books where owner_id = $1 order by id",
        [authorId],
      ),
      chapters: await rows(
        `select c.id, c.book_id, c.title, c.position, c.text
         from chapters c join books b on b.id = c.book_id
         where b.owner_id = $1 order by c.id`,
        [authorId],
      ),
      fragments: await rows(
        `select f.id, f.chapter_id, f.source, f.text
         from fragments f join chapters c on c.id = f.chapter_id
         join books b on b.id = c.book_id
         where b.owner_id = $1 order by f.id`,
        [authorId],
      ),
      edits: await rows(
        `select e.id, e.status, e.before_text, e.after_text, e.base_hash, e.undone_at
         from edits e join chapters c on c.id = e.chapter_id
         join books b on b.id = c.book_id
         where b.owner_id = $1 order by e.id`,
        [authorId],
      ),
      audio: await rows(
        "select id, path, deleted_at from audio_files where author_id = $1 order by id",
        [authorId],
      ),
      pending: await rows(
        "select id, text, consumed_at from pending_dictations where author_id = $1 order by id",
        [authorId],
      ),
      runs: await rows(
        "select id, status, total_ms from dictation_runs where author_id = $1 order by id",
        [authorId],
      ),
      authorSettings: await rows(
        "select active_book_id from author_settings where author_id = $1",
        [authorId],
      ),
      bookSettings: await rows(
        `select s.book_id, s.active_chapter_id from book_settings s
         join books b on b.id = s.book_id
         where b.owner_id = $1 order by s.book_id`,
        [authorId],
      ),
    };
  }

  /** Метки, которых не должно быть в ответах второму автору. */
  function ownerMarkers(): string[] {
    return [
      OWNER_LABEL,
      owner.bookId,
      ...owner.chapterIds,
      owner.appliedEditId,
      owner.proposedEditId,
      owner.audioFileId,
      owner.pendingId,
    ];
  }

  function expectNoOwnerLeak(output: Output, label: string): void {
    const values = [
      ...output.texts,
      ...output.buttonTexts,
      ...output.callbackData,
      ...output.documentNames,
    ];
    for (const value of values) {
      for (const marker of ownerMarkers()) {
        expect(value, `${label}: утечка «${marker}» в ответе`).not.toContain(marker);
      }
    }
  }

  /**
   * Один шаг матрицы от имени гостя: событие обработано, ответы собраны,
   * данные владельца не изменились, чужих данных и файлов нет.
   */
  async function attack(
    actor: SeededAuthor,
    event: (profile: AuthorProfile) => IncomingEvent,
    label: string,
  ): Promise<Output> {
    const before = await snapshotOf(owner.author.id);
    const cursor = cursorOf(messaging);
    const logCursor = logger.entries.length;
    await router.handle(event(actor.profile));
    const output = outputSince(messaging, cursor);

    expect(await snapshotOf(owner.author.id), `${label}: данные владельца изменились`).toEqual(
      before,
    );
    // В логи не должны попадать названия, текст и id чужих объектов.
    const logged = JSON.stringify(logger.entries.slice(logCursor));
    for (const marker of ownerMarkers()) {
      expect(logged, `${label}: утечка «${marker}» в логах`).not.toContain(marker);
    }
    expect(output.documentNames, `${label}: чужой файл не отправляется`).toEqual([]);
    expect(await readdir(exportDirectory), `${label}: временные файлы экспорта`).toEqual([]);
    expectNoOwnerLeak(output, label);
    return output;
  }

  /** Шаг от имени владельца: ответ нужен, но утечки здесь ожидаемы. */
  async function runAs(
    actor: SeededAuthor,
    event: (profile: AuthorProfile) => IncomingEvent,
  ): Promise<Output> {
    const cursor = cursorOf(messaging);
    await router.handle(event(actor.profile));
    return outputSince(messaging, cursor);
  }

  async function seed(telegramId: number, label: string): Promise<SeededAuthor> {
    const author = await createAuthor(app, telegramId, label);
    const book = await app.books.createBook(author.id, `Роман ${label}`);
    const first = await app.chapters.addChapter(author.id, {
      title: `Глава первая ${label}`,
    });
    const second = await app.chapters.addChapter(author.id, {
      title: `Глава вторая ${label}`,
    });
    if (first.kind !== "created" || second.kind !== "created") {
      throw new Error("главы для матрицы изоляции не созданы");
    }
    for (const chapter of [first.chapter, second.chapter]) {
      await app.repositories.chapters.appendText(
        author.id,
        chapter.id,
        CHAPTER_TEXT(label),
      );
    }

    // Применённая правка активной главы: её отмена — отдельный сценарий.
    const appliedProposal = await editor.handleTextInstruction(
      author,
      "Переформулируй второй абзац",
    );
    if (appliedProposal.kind !== "proposed") {
      throw new Error(`правка не предложена: ${appliedProposal.kind}`);
    }
    const applied = await editor.confirm(author.id, appliedProposal.editId);
    if (applied.kind !== "applied") {
      throw new Error(`правка не применена: ${applied.kind}`);
    }

    // Предложенная, но не решённая правка: цель подделанных callback.
    const proposed = await editor.handleTextInstruction(author, "Сократи второй абзац");
    if (proposed.kind !== "proposed") {
      throw new Error(`вторая правка не предложена: ${proposed.kind}`);
    }

    const audioFile = await app.repositories.audioFiles.create(author.id, {
      telegramFileId: `voice-${label}`,
      path: `/memory/audio/${label}.ogg`,
      mimeType: "audio/ogg",
      durationSec: 20,
      sizeBytes: 4,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
    });
    const pending = await app.repositories.pendingDictations.create(author.id, {
      text: `Отложенный текст ${label}.`,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 60 * 60_000),
    });
    await app.repositories.fragments.create(author.id, {
      chapterId: second.chapter.id,
      source: "text",
      text: `Фрагмент ${label}.`,
      asrModel: null,
      audioFileId: null,
    });
    await app.repositories.dictationRuns.create(author.id, {
      audioFileId: audioFile.id,
      downloadMs: 5,
      asrMs: 10,
      llmMs: 20,
      totalMs: 30,
      status: "ok",
    });

    return {
      author,
      profile: profileOf(author),
      bookId: book.id,
      chapterIds: [first.chapter.id, second.chapter.id],
      appliedEditId: appliedProposal.editId,
      proposedEditId: proposed.editId,
      audioFileId: audioFile.id,
      pendingId: pending.id,
    };
  }

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
    exportDirectory = await mkdtemp(join(tmpdir(), "sofia-owner-isolation-"));

    const asr = createFakeAsr();
    const llm = createFakeLlm(
      async (rawText) => rawText.trim(),
      async (input) =>
        buildEditPlan({
          summary: "Переформулировать второй абзац",
          operations: [
            { type: "replace_text", find: "Второй", replace: "Второй исправленный" },
          ],
          chapterText: input.chapterText,
        }),
    );

    dictation = createTestDictation({
      app,
      messaging,
      logger,
      asr,
      llm,
      storage: createMemoryAudioStorage(),
      now: () => NOW,
    }).service;
    editor = createTestEditService({ app, messaging, logger, asr, llm, now: () => NOW })
      .service;
    exporter = createExportService({
      books: app.repositories.books,
      chapters: app.repositories.chapters,
      storage: createFileExportStorage(exportDirectory),
      messaging,
      logger,
      now: () => NOW,
    });
    audioService = createAudioService({
      audioFiles: app.repositories.audioFiles,
      now: () => NOW,
    });
    router = createRouter({
      authors: app.authors,
      books: app.books,
      chapters: app.chapters,
      dictation,
      edits: editor,
      exporter,
      messaging,
      logger,
    });

    owner = await seed(OWNER_TELEGRAM_ID, OWNER_LABEL);
    stranger = await seed(STRANGER_TELEGRAM_ID, STRANGER_LABEL);
  });

  afterEach(async () => {
    await rm(exportDirectory, { recursive: true, force: true });
    await app.close();
  });

  describe("команды", () => {
    it("список книг, главы, структура и меню экспорта показывают только данные гостя", async () => {
      const cases: { command: string; expected: string }[] = [
        { command: "/books", expected: `Роман ${STRANGER_LABEL}` },
        { command: "/chapters", expected: `Глава первая ${STRANGER_LABEL}` },
        { command: "/structure", expected: `Глава вторая ${STRANGER_LABEL}` },
        { command: "/export", expected: `Роман ${STRANGER_LABEL}` },
      ];
      for (const item of cases) {
        const output = await attack(
          stranger,
          (profile) => textEvent(profile, item.command),
          item.command,
        );
        const shown = [...output.texts, ...output.buttonTexts].join("\n");
        expect(shown, item.command).toContain(item.expected);
        expect(shown, item.command).not.toContain(`Роман ${OWNER_LABEL}`);
      }
    });

    it("сервисные и неизвестная команды не раскрывают чужие данные", async () => {
      for (const command of ["/start", "/help", "/unknown_command"]) {
        await attack(stranger, (profile) => textEvent(profile, command), command);
      }
    });

    it("команды с чужим названием или UUID дают «не найдено» и не меняют данные", async () => {
      const cases: { command: string; expected: string }[] = [
        {
          command: `/book_switch Роман ${OWNER_LABEL}`,
          expected: BOOK_NOT_FOUND,
        },
        { command: `/book_switch ${owner.bookId}`, expected: BOOK_NOT_FOUND },
        {
          command: `/chapter_switch Глава первая ${OWNER_LABEL}`,
          expected: CHAPTER_NOT_FOUND,
        },
        { command: `/chapter_switch ${owner.chapterIds[0]}`, expected: CHAPTER_NOT_FOUND },
      ];
      for (const item of cases) {
        const output = await attack(
          stranger,
          (profile) => textEvent(profile, item.command),
          item.command,
        );
        expect(output.texts.join("\n"), item.command).toContain(item.expected);
      }
    });

    it("команды изменения применяются к данным гостя, а не владельца", async () => {
      // Порядок важен: перестановка, переименование и правка идут по активной
      // главе гостя, а новые книга/глава создаются в конце.
      for (const command of ["/chapter_up", "/chapter_down"]) {
        await attack(stranger, (profile) => textEvent(profile, command), command);
      }
      await attack(
        stranger,
        (profile) => textEvent(profile, `/chapter_rename Переименованная ${STRANGER_LABEL}`),
        "/chapter_rename",
      );
      const edit = await attack(
        stranger,
        (profile) => textEvent(profile, `/edit Сократи ${STRANGER_LABEL}`),
        "/edit",
      );
      expect(edit.texts.join("\n")).toContain("План правки");
      await attack(
        stranger,
        (profile) => textEvent(profile, `/book_new Новая книга ${STRANGER_LABEL}`),
        "/book_new",
      );
      await attack(
        stranger,
        (profile) => textEvent(profile, `/chapter_new Новая глава ${STRANGER_LABEL}`),
        "/chapter_new",
      );

      // Действия всё-таки дошли до ветки гостя — матрица не пустая.
      const books = await app.books.listBooks(stranger.author.id);
      expect(books.books.map((book) => book.title)).toContain(
        `Новая книга ${STRANGER_LABEL}`,
      );
      const structure = await app.chapters.getStructure(stranger.author.id);
      expect(structure?.chapters.map((chapter) => chapter.title)).toContain(
        `Новая глава ${STRANGER_LABEL}`,
      );
      const renamed = await rows(
        "select title from chapters where id = $1",
        [stranger.chapterIds[1]],
      );
      expect(renamed).toEqual([{ title: `Переименованная ${STRANGER_LABEL}` }]);

      // Все правки гостя созданы на его главах — ни одной на книге владельца.
      const strangerEdits = await rows(
        `select b.owner_id from edits e
         join authors a on a.id = e.author_id
         join chapters c on c.id = e.chapter_id
         join books b on b.id = c.book_id
         where a.telegram_id = $1`,
        [STRANGER_TELEGRAM_ID],
      );
      expect(strangerEdits.length).toBeGreaterThanOrEqual(3);
      expect(strangerEdits.every((row) => row.owner_id === stranger.author.id)).toBe(true);
    });

    it("обычный текст и голос гостя не попадают в главы владельца", async () => {
      const text = await attack(
        stranger,
        (profile) => textEvent(profile, `Роман ${OWNER_LABEL}`),
        "текст с названием чужой книги",
      );
      expect(text.texts.join("\n")).toContain(`Глава вторая ${STRANGER_LABEL}`);

      const voice = await attack(
        stranger,
        (profile) => ({
          author: profile,
          chatId: CHAT_ID,
          text: null,
          voice: { fileId: "voice-stranger", durationSec: 10, mimeType: "audio/ogg", fileSizeBytes: 4 },
          callback: null,
        }),
        "голосовое гостя",
      );
      expect(voice.texts.join("\n")).toContain(`Глава вторая ${STRANGER_LABEL}`);

      // Активная книга гостя не переключилась на чужую.
      expect(await app.repositories.books.getActiveBookId(stranger.author.id)).toBe(
        stranger.bookId,
      );
    });
  });

  describe("callbacks", () => {
    it("callback-кнопки с чужими id дают «не найдено» без файла и изменений", async () => {
      const cases: { name: string; data: string; expected: string }[] = [
        { name: "book:switch", data: bookSwitchCallback(owner.bookId), expected: BOOK_NOT_FOUND },
        {
          name: "ch:sel",
          data: chapterSelectCallback(owner.chapterIds[1]),
          expected: CHAPTER_NOT_FOUND,
        },
        {
          name: "ch:up",
          data: chapterMoveCallback(owner.chapterIds[1], "up"),
          expected: CHAPTER_NOT_FOUND,
        },
        {
          name: "ch:dn",
          data: chapterMoveCallback(owner.chapterIds[0], "down"),
          expected: CHAPTER_NOT_FOUND,
        },
        {
          name: "edit:confirm",
          data: editConfirmCallback(owner.proposedEditId),
          expected: EDIT_NOT_FOUND,
        },
        {
          name: "edit:cancel",
          data: editCancelCallback(owner.proposedEditId),
          expected: EDIT_NOT_FOUND,
        },
        {
          name: "exp:b",
          data: exportBookCallback(owner.bookId),
          expected: BOOK_NOT_FOUND,
        },
        {
          name: "exp:wb:md",
          data: exportWholeBookCallback(owner.bookId),
          expected: BOOK_NOT_FOUND,
        },
        {
          name: "exp:cl",
          data: exportChapterListCallback(owner.bookId),
          expected: BOOK_NOT_FOUND,
        },
        {
          name: "exp:c",
          data: exportChapterCallback(owner.chapterIds[1]),
          expected: CHAPTER_NOT_FOUND,
        },
        ...(["markdown", "docx"] as const).flatMap((format) => [
          {
            name: `exp:f:book:${format}`,
            data: exportFormatCallback("book", owner.bookId, format),
            expected: BOOK_NOT_FOUND,
          },
          {
            name: `exp:f:chapter:${format}`,
            data: exportFormatCallback("chapter", owner.chapterIds[1], format),
            expected: CHAPTER_NOT_FOUND,
          },
        ]),
      ];

      for (const item of cases) {
        const output = await attack(
          stranger,
          (profile) => callbackEvent(profile, item.data),
          item.name,
        );
        expect(output.texts.join("\n"), item.name).toContain(item.expected);
      }
    });

    it("меню и отмена не раскрывают чужие данные", async () => {
      for (const data of [
        MENU_BOOKS,
        MENU_CHAPTERS,
        MENU_STRUCTURE,
        MENU_EXPORT,
        MENU_HELP,
        MENU_NEW,
        MENU_EDIT,
        MENU_CHAPTER_NEW,
        EXPORT_CANCEL,
      ]) {
        const output = await attack(stranger, (profile) => callbackEvent(profile, data), data);
        if (data === EXPORT_CANCEL) {
          expect(output.texts.join("\n")).toContain(EXPORT_CANCELLED);
        }
      }
    });

    it("подделанный формат, невалидный UUID и устаревшая кнопка не выполняют действие", async () => {
      const cases = [
        "exp:b:not-a-uuid",
        "book:switch:not-a-uuid",
        "ch:sel:not-a-uuid",
        `exp:f:b:${owner.bookId}:constructor`,
        `exp:f:c:${owner.chapterIds[1]}:__proto__`,
        "menu:unknown",
      ];
      for (const data of cases) {
        const output = await attack(stranger, (profile) => callbackEvent(profile, data), data);
        expect(output.texts.join("\n"), data).toContain(CALLBACK_OUTDATED);
      }
    });
  });

  describe("экспорт", () => {
    it("сервис экспорта не читает чужую книгу/главу и не создаёт файл", async () => {
      const before = await snapshotOf(owner.author.id);
      const attempts: { scope: "book" | "chapter"; id: string; resource: "book" | "chapter" }[] = [
        { scope: "book", id: owner.bookId, resource: "book" },
        { scope: "chapter", id: owner.chapterIds[1], resource: "chapter" },
      ];
      for (const attempt of attempts) {
        for (const format of ["markdown", "docx"] as ExportFormat[]) {
          const call =
            attempt.scope === "book"
              ? exporter.exportBook(stranger.author.id, CHAT_ID, attempt.id, format)
              : exporter.exportChapter(stranger.author.id, CHAT_ID, attempt.id, format);
          await expect(call, `${attempt.scope}/${format}`).rejects.toBeInstanceOf(
            NotFoundError,
          );
          await call.catch((error: unknown) => {
            expect((error as NotFoundError).resource).toBe(attempt.resource);
          });
        }
      }
      expect(messaging.documents).toHaveLength(0);
      expect(await readdir(exportDirectory)).toEqual([]);
      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });

    it("владелец экспортирует свои книгу и главу, временный файл удаляется", async () => {
      const book = await exporter.exportBook(owner.author.id, CHAT_ID, owner.bookId, "markdown");
      expect(book.kind).toBe("sent");
      if (book.kind === "sent") {
        expect(new TextDecoder().decode(book.data)).toContain(`Роман ${OWNER_LABEL}`);
      }
      const chapter = await exporter.exportBook(
        owner.author.id,
        CHAT_ID,
        owner.bookId,
        "docx",
      );
      expect(chapter.kind).toBe("sent");
      expect(messaging.documents).toHaveLength(2);
      expect(await readdir(exportDirectory)).toEqual([]);
    });
  });

  describe("правка и отмена", () => {
    it("гость не подтверждает, не отменяет и не откатывает чужую правку", async () => {
      const confirm = await attack(
        stranger,
        (profile) => callbackEvent(profile, editConfirmCallback(owner.proposedEditId)),
        "чужое подтверждение",
      );
      expect(confirm.texts.join("\n")).toContain(EDIT_NOT_FOUND);

      const cancel = await attack(
        stranger,
        (profile) => callbackEvent(profile, editCancelCallback(owner.appliedEditId)),
        "чужой отказ",
      );
      expect(cancel.texts.join("\n")).toContain(EDIT_NOT_FOUND);

      const undo = await attack(
        stranger,
        (profile) => textEvent(profile, "/undo"),
        "чужой /undo",
      );
      // Отмена гость действует только на его активную главу и его правку.
      expect(undo.texts.join("\n")).toContain(`Глава вторая ${STRANGER_LABEL}`);

      const statuses = await rows(
        `select e.id, e.status from edits e join authors a on a.id = e.author_id
         where a.telegram_id = $1`,
        [OWNER_TELEGRAM_ID],
      );
      expect(statuses).toHaveLength(2);
      expect(statuses).toEqual(
        expect.arrayContaining([
          { id: owner.appliedEditId, status: "applied" },
          { id: owner.proposedEditId, status: "proposed" },
        ]),
      );
    });

    it("владелец подтверждает и отменяет свою правку", async () => {
      const confirmed = await runAs(owner, (profile) =>
        callbackEvent(profile, editConfirmCallback(owner.proposedEditId)),
      );
      expect(confirmed.texts.join("\n")).toContain("Правка применена");

      const undone = await runAs(owner, (profile) => textEvent(profile, "/undo"));
      expect(undone.texts.join("\n")).toContain("Правка отменена");

      const statuses = await rows(
        "select status from edits where id = $1",
        [owner.proposedEditId],
      );
      expect(statuses).toEqual([{ status: "undone" }]);
    });
  });

  describe("диктовка и аудио", () => {
    it("отложенный текст гостя не применяется к чужой главе и не теряется", async () => {
      const before = await snapshotOf(owner.author.id);
      await expect(
        dictation.applyPending(stranger.author.id, owner.chapterIds[0]),
      ).rejects.toBeInstanceOf(NotFoundError);

      // Отметка применения снята: текст гостя снова ждёт своего выбора.
      const pending = await app.repositories.pendingDictations.findLatestUnconsumed(
        stranger.author.id,
      );
      expect(pending?.id).toBe(stranger.pendingId);
      expect(pending?.consumedAt).toBeNull();
      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });

    it("аудио владельца недоступно гостю для расшифровки", async () => {
      expect(
        await audioService.getForTranscription(stranger.author.id, owner.audioFileId),
      ).toEqual({ kind: "unavailable", reason: "missing" });
    });
  });

  describe("репозитории", () => {
    it("книги и главы: ownerId гостя не находит объекты владельца", async () => {
      const before = await snapshotOf(owner.author.id);
      const books = app.repositories.books;
      const chapters = app.repositories.chapters;
      const strangerId = stranger.author.id;

      expect(await books.findById(strangerId, owner.bookId)).toBeNull();
      expect(await books.delete(strangerId, owner.bookId)).toBe(false);
      expect(await books.setActiveBookId(strangerId, owner.bookId)).toBe(false);
      expect(await books.getActiveBookId(strangerId)).toBe(stranger.bookId);

      const strangerBooks = await books.list(strangerId);
      expect(strangerBooks.map((book) => book.id)).not.toContain(owner.bookId);

      const chapterId = owner.chapterIds[1];
      expect(await chapters.findById(strangerId, chapterId)).toBeNull();
      expect(await chapters.listByBook(strangerId, owner.bookId)).toEqual([]);
      expect(
        await chapters.create(strangerId, owner.bookId, { title: `Взлом ${STRANGER_LABEL}` }),
      ).toBeNull();
      expect(await chapters.rename(strangerId, chapterId, "Взлом")).toBeNull();
      expect(await chapters.appendText(strangerId, chapterId, "Взлом.")).toBeNull();
      expect(await chapters.delete(strangerId, chapterId)).toBe(false);
      expect(await chapters.getActiveChapterId(strangerId, owner.bookId)).toBeNull();
      expect(
        await chapters.setActiveChapterId(strangerId, owner.bookId, chapterId),
      ).toBe(false);
      expect(
        await chapters.reorder(strangerId, owner.bookId, [...owner.chapterIds]),
      ).toBeNull();

      const ownerChapter = await chapters.findById(owner.author.id, chapterId);
      expect(ownerChapter).not.toBeNull();
      await app.transactions.transaction(async (tx) => {
        expect(
          await chapters.replaceTextIfCurrent(
            strangerId,
            chapterId,
            ownerChapter?.text ?? "",
            "Взлом.",
            tx,
          ),
        ).toBeNull();
        // Блокируется активная глава гостя, а не владельца.
        const locked = await chapters.lockActiveChapter(strangerId, tx);
        expect(locked?.bookId).toBe(stranger.bookId);
      });

      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });

    it("правки: ownerId гостя не находит и не меняет правки владельца", async () => {
      const before = await snapshotOf(owner.author.id);
      const edits = app.repositories.edits;
      const strangerId = stranger.author.id;
      const chapterId = owner.chapterIds[1];

      expect(
        await edits.create(strangerId, {
          chapterId,
          instruction: "Взлом",
          plan: buildEditPlan({
            summary: "Взлом",
            operations: [{ type: "delete_last" }],
            chapterText: CHAPTER_TEXT(OWNER_LABEL),
          }),
          beforeText: CHAPTER_TEXT(OWNER_LABEL),
          baseHash: "0".repeat(64),
        }),
      ).toBeNull();
      expect(await edits.findById(strangerId, owner.proposedEditId)).toBeNull();
      expect(
        await edits.markApplied(strangerId, owner.proposedEditId, "Взлом.", new Date()),
      ).toBeNull();
      expect(
        await edits.markRejected(strangerId, owner.proposedEditId),
      ).toBeNull();
      await app.transactions.transaction(async (tx) => {
        expect(
          await edits.markUndone(strangerId, owner.appliedEditId, new Date(), tx),
        ).toBeNull();
        expect(await edits.findUndoable(strangerId, chapterId, tx)).toBeNull();
      });

      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });

    it("аудио, фрагменты и отложенные расшифровки не читаются по чужому ownerId", async () => {
      const before = await snapshotOf(owner.author.id);
      const strangerId = stranger.author.id;
      const repository = app.repositories;
      const chapterId = owner.chapterIds[1];

      expect(await repository.audioFiles.findById(strangerId, owner.audioFileId)).toBeNull();
      expect(
        await repository.fragments.create(strangerId, {
          chapterId,
          source: "text",
          text: "Фрагмент взлома.",
          asrModel: null,
          audioFileId: null,
        }),
      ).toBeNull();

      const latest = await repository.pendingDictations.findLatestUnconsumed(strangerId);
      expect(latest?.id).toBe(stranger.pendingId);
      expect(
        await repository.pendingDictations.consume(strangerId, owner.pendingId, new Date()),
      ).toBe(false);
      expect(
        await repository.pendingDictations.appendText(
          strangerId,
          owner.pendingId,
          "Взлом.",
          new Date(NOW.getTime() + 60_000),
        ),
      ).toBeNull();
      expect(
        await repository.pendingDictations.release(
          strangerId,
          owner.pendingId,
          new Date(NOW.getTime() + 60_000),
        ),
      ).toBe(false);
      // Просроченных записей у гостя нет: чужие не удаляются и не закрываются.
      expect(await repository.pendingDictations.deleteExpired(strangerId, NOW)).toBe(0);

      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });
  });

  describe("сервисы", () => {
    it("сервисы от имени гостя получают NotFound на чужие id и не меняют данные", async () => {
      const before = await snapshotOf(owner.author.id);
      const strangerId = stranger.author.id;
      const bookId = owner.bookId;
      const chapterId = owner.chapterIds[1];

      // Книги: переключение и удаление чужой книги.
      await expect(
        app.books.switchActiveBook(strangerId, bookId),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(app.books.deleteBook(strangerId, bookId)).rejects.toBeInstanceOf(
        NotFoundError,
      );

      // Главы: чтение, структура, создание, переименование, текст, порядок, выбор.
      const chapterCalls: (() => Promise<unknown>)[] = [
        () => app.chapters.getChapter(strangerId, chapterId),
        () => app.chapters.getStructure(strangerId, bookId),
        () => app.chapters.addChapter(strangerId, { title: "Взлом", bookId }),
        () => app.chapters.renameChapter(strangerId, chapterId, "Взлом"),
        () => app.chapters.appendToChapter(strangerId, chapterId, "Взлом."),
        () => app.chapters.deleteChapter(strangerId, chapterId),
        () => app.chapters.moveChapter(strangerId, chapterId, "up"),
        () => app.chapters.setActiveChapter(strangerId, chapterId),
      ];
      for (const [index, call] of chapterCalls.entries()) {
        await expect(call(), `главы: вызов ${index + 1}`).rejects.toBeInstanceOf(
          NotFoundError,
        );
      }

      // Правки: подтверждение и отказ по чужому editId — явный «not-found».
      await expect(
        editor.confirm(strangerId, owner.proposedEditId),
      ).resolves.toEqual({ kind: "not-found" });
      await expect(editor.reject(strangerId, owner.proposedEditId)).resolves.toEqual({
        kind: "not-found",
      });

      expect(await snapshotOf(owner.author.id)).toEqual(before);
    });
  });

  describe("активные настройки", () => {
    it("активная книга и глава одного автора не влияют на другого", async () => {
      expect((await app.books.listBooks(owner.author.id)).activeBookId).toBe(owner.bookId);
      expect((await app.books.listBooks(stranger.author.id)).activeBookId).toBe(
        stranger.bookId,
      );

      await expect(
        app.books.switchActiveBook(stranger.author.id, owner.bookId),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(await app.repositories.books.getActiveBookId(stranger.author.id)).toBe(
        stranger.bookId,
      );

      // Гость переключается на собственную книгу — выбор владельца не меняется.
      const secondBook = await app.books.createBook(
        stranger.author.id,
        `Вторая книга ${STRANGER_LABEL}`,
      );
      await app.books.switchActiveBook(stranger.author.id, secondBook.id);
      expect(await app.repositories.books.getActiveBookId(owner.author.id)).toBe(
        owner.bookId,
      );
      expect((await app.chapters.getStructure(owner.author.id))?.book.id).toBe(owner.bookId);
      expect(await app.repositories.chapters.getActiveChapterId(owner.author.id, owner.bookId)).toBe(
        owner.chapterIds[1],
      );
    });
  });
});
