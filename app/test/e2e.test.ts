/**
 * Сквозной сценарий MVP на моках (T-016, specs/002-mvp/plan.md §5).
 *
 * Один in-process прогон пути автора: `/start` → книга → главы → три голосовых
 * диктовки и одна текстовая (в сумме 10 минут звука) → текст в активной главе →
 * правка с подтверждением → правка с отменой → экспорт Markdown и DOCX через
 * меню `/export`. Затем второй автор проверяет изоляцию: чужие книги, главы,
 * правки и экспорт ему недоступны, ответы — «не найдено» без названий и id.
 *
 * Всё внешнее заменено: `pg-mem` вместо Postgres, фейковый `MessagingPort`
 * вместо Telegram, фейковые ASR/LLM, временные каталоги для аудио и экспорта.
 * Сети, токенов, `.env` и живого Postgres тест не использует. Метрики пишутся в
 * `dictation_runs` (скачивание, ASR, LLM, общее время), по ним же проверяется
 * отчёт p50/p95 и цель 60 с. Логи и отчёт не содержат текста рукописи и данных
 * автора.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileAudioStorage } from "../src/adapters/audio/store.js";
import { DOCX_MIME_TYPE } from "../src/adapters/export/docx.js";
import { MARKDOWN_MIME_TYPE } from "../src/adapters/export/markdown.js";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import {
  bookSwitchCallback,
  chapterSelectCallback,
  editCancelCallback,
  editConfirmCallback,
  exportBookCallback,
  exportChapterCallback,
  exportChapterListCallback,
  exportFormatCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  BOOKS_EMPTY,
  BOOK_NOT_FOUND,
  CHAPTERS_NO_ACTIVE_BOOK,
  CHAPTER_NOT_FOUND,
  EDIT_NOTHING_TO_UNDO,
  EDIT_NOT_FOUND,
  EDIT_REJECTED,
  EXPORT_NO_BOOKS,
  editAppliedText,
} from "../src/adapters/telegram/texts.js";
import { buildEditPlan } from "../src/domain/edit-plan.js";
import { NotFoundError } from "../src/domain/errors.js";
import type { Author, AuthorProfile, IncomingEvent } from "../src/domain/types.js";
import { countWords } from "../src/domain/word-count.js";
import {
  formatLatencyReport,
  latencySampleFromRow,
  summarizeLatency,
  type LatencyRunRow,
  type LatencySample,
} from "../src/metrics/latency.js";
import { createAudioService } from "../src/services/audio.js";
import { createDictationService } from "../src/services/dictation.js";
import { createEditService } from "../src/services/edits.js";
import { createExportService } from "../src/services/export.js";
import { createIntakeService } from "../src/services/intake.js";
import { createRouter, type Router } from "../src/services/router.js";
import { createFakeAsr, createFakeLlm } from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type CapturingLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";
import { docxParagraphs, readZipText } from "./helpers/zip.js";

const FIXED_NOW = new Date("2026-12-12T10:00:00.000Z");
const CHAT_FIRST = 981_001;
const CHAT_SECOND = 981_002;

/** Скачивание, ASR и LLM в управляемых миллисекундах: p95 = 25,2 с < 60 с. */
const DOWNLOAD_MS = 1_200;
const ASR_MS = 15_000;
const LLM_MS = 9_000;
const TOTAL_MS = DOWNLOAD_MS + ASR_MS + LLM_MS;

/**
 * 180 + 240 + 180 = 600 секунд звука: пять–десять минут диктовки, каждое
 * голосовое в пределах лимита 600 с.
 */
const VOICE_DURATIONS = [180, 240, 180] as const;

const RAW_FIRST = "сырая расшифровка первая";
const RAW_SECOND = "сырая расшифровка вторая";
const RAW_THIRD = "сырая расшифровка третья";
const RAW_TEXT = "текст автора дельта";

const FORMATTED_FIRST = "Первая часть рукописи. МАРКЕР-РУКОПИСИ-АЛЬФА.";
const FORMATTED_SECOND = "Вторая часть рукописи. МАРКЕР-РУКОПИСИ-БЕТА.";
const FORMATTED_THIRD = "Третья часть рукописи. МАРКЕР-РУКОПИСИ-ГАММА.";
const FORMATTED_TEXT = "Текстовая часть. МАРКЕР-РУКОПИСИ-ДЕЛЬТА.";

const CONFIRMED_FRAGMENT = "ИСПРАВЛЕННЫЙ-ФРАГМЕНТ";
const CANCELLED_FRAGMENT = "ОТМЕНЁННЫЙ-ФРАГМЕНТ";

const BOOK_TITLE = "Роман о Софии";
const CHAPTER_TITLES = ["Начало", "Середина", "Финал"] as const;

/** Маркеры рукописи и данных автора, которых не должно быть в логах/отчёте. */
const MANUSCRIPT_MARKERS = [
  "МАРКЕР-РУКОПИСИ",
  "сырая расшифровка",
  "текст автора",
  CONFIRMED_FRAGMENT,
  CANCELLED_FRAGMENT,
  "Сократи",
  "Отмени",
  BOOK_TITLE,
];

interface Fixture {
  app: TestApp;
  messaging: FakeMessagingPort;
  logger: CapturingLogger;
  router: Router;
  exporter: ReturnType<typeof createExportService>;
  audioDirectory: string;
  exportDirectory: string;
}

let fixture: Fixture | undefined;

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function textEvent(author: AuthorProfile, chatId: number, text: string): IncomingEvent {
  return { author, chatId, text, voice: null, callback: null };
}

function voiceEvent(
  author: AuthorProfile,
  chatId: number,
  durationSec: number,
  index: number,
): IncomingEvent {
  return {
    author,
    chatId,
    text: null,
    voice: {
      fileId: `e2e-voice-${index}`,
      durationSec,
      mimeType: "audio/ogg",
      fileSizeBytes: 1024,
    },
    callback: null,
  };
}

let callbackSequence = 0;

function callbackEvent(
  author: AuthorProfile,
  chatId: number,
  data: string,
): IncomingEvent {
  callbackSequence += 1;
  return {
    author,
    chatId,
    text: null,
    voice: null,
    callback: { id: `e2e-callback-${callbackSequence}`, data, messageId: 42 },
  };
}

/** Текст последнего сообщения бота: по нему проверяются ответы сценария. */
function lastText(messaging: FakeMessagingPort): string {
  return messaging.lastMessage()?.text ?? "";
}

/** Данные inline-кнопок последнего сообщения: e2e идёт по реальному меню. */
function lastKeyboardData(messaging: FakeMessagingPort): string[] {
  return (messaging.lastMessage()?.keyboard ?? []).flat().map((button) => button.data);
}

function findButton(messaging: FakeMessagingPort, prefix: string): string {
  const data = lastKeyboardData(messaging).find((value) => value.startsWith(prefix));
  if (data === undefined) {
    throw new Error(`в меню нет кнопки с префиксом ${prefix}`);
  }
  return data;
}

/** id правки из callback-кнопки: `edit:confirm:<uuid>` / `edit:cancel:<uuid>`. */
function editIdFromCallback(data: string): string {
  const id = data.split(":").at(-1);
  if (id === undefined || id === "") {
    throw new Error("в callback правки нет id");
  }
  return id;
}

async function createFixture(): Promise<Fixture> {
  const app = await createTestApp();
  const clock = {
    value: 0,
    now(): number {
      return this.value;
    },
    advance(ms: number): void {
      this.value += ms;
    },
  };
  const messaging = createFakeMessagingPort({
    download: async () => {
      clock.advance(DOWNLOAD_MS);
      return { data: new TextEncoder().encode("OggS e2e"), mimeType: "audio/ogg" };
    },
  });
  const logger = createCapturingLogger();
  const audioDirectory = await mkdtemp(join(tmpdir(), "sofia-e2e-audio-"));
  const exportDirectory = await mkdtemp(join(tmpdir(), "sofia-e2e-export-"));

  const formatted = new Map([
    [RAW_FIRST, FORMATTED_FIRST],
    [RAW_SECOND, FORMATTED_SECOND],
    [RAW_THIRD, FORMATTED_THIRD],
    [RAW_TEXT, FORMATTED_TEXT],
  ]);

  // Скриптованные расшифровки: ровно три голосовых в сценарии.
  const transcripts = [RAW_FIRST, RAW_SECOND, RAW_THIRD];
  let transcriptIndex = 0;
  const asr = createFakeAsr(async () => {
    clock.advance(ASR_MS);
    const text = transcripts[transcriptIndex] ?? `сырая расшифровка ${transcriptIndex}`;
    transcriptIndex += 1;
    return { text, model: "fake-asr" };
  });

  const llm = createFakeLlm(
    async (rawText) => {
      clock.advance(LLM_MS);
      return formatted.get(rawText) ?? rawText.trim();
    },
    async (input) =>
      input.instruction.includes("Отмени")
        ? buildEditPlan({
            summary: "Заменить исправленный фрагмент",
            operations: [
              { type: "replace_text", find: CONFIRMED_FRAGMENT, replace: CANCELLED_FRAGMENT },
            ],
            chapterText: input.chapterText,
          })
        : buildEditPlan({
            summary: "Заменить первый маркер",
            operations: [
              {
                type: "replace_text",
                find: "МАРКЕР-РУКОПИСИ-АЛЬФА",
                replace: CONFIRMED_FRAGMENT,
              },
            ],
            chapterText: input.chapterText,
          }),
  );

  const intake = createIntakeService({
    audioFiles: app.repositories.audioFiles,
    storage: createFileAudioStorage(audioDirectory),
    messaging,
    logger,
    audioTtlHours: 24,
    now: () => FIXED_NOW,
    clockMs: () => clock.now(),
  });
  const audio = createAudioService({
    audioFiles: app.repositories.audioFiles,
    now: () => FIXED_NOW,
  });

  const dictation = createDictationService({
    intake,
    audio,
    asr,
    llm,
    chapters: app.chapters,
    fragments: app.repositories.fragments,
    runs: app.repositories.dictationRuns,
    pending: app.repositories.pendingDictations,
    pendingTtlMinutes: 60,
    logger,
    clockMs: () => clock.now(),
    now: () => FIXED_NOW,
  });
  const edits = createEditService({
    intake,
    audio,
    asr,
    llm,
    chapters: app.chapters,
    edits: app.repositories.edits,
    transactions: app.transactions,
    logger,
    now: () => FIXED_NOW,
    clockMs: () => clock.now(),
  });
  const exporter = createExportService({
    books: app.repositories.books,
    chapters: app.repositories.chapters,
    storage: createFileExportStorage(exportDirectory),
    messaging,
    logger,
    now: () => FIXED_NOW,
  });

  const router = createRouter({
    authors: app.authors,
    books: app.books,
    chapters: app.chapters,
    dictation,
    edits,
    exporter,
    messaging,
    logger,
  });

  return {
    app,
    messaging,
    logger,
    router,
    exporter,
    audioDirectory,
    exportDirectory,
  };
}

async function activeChapterText(app: TestApp, authorId: string): Promise<string> {
  const chapter = await app.chapters.getActiveChapter(authorId);
  return chapter?.text ?? "";
}

describe("e2e MVP на моках: путь автора и изоляция (T-016)", () => {
  beforeEach(async () => {
    callbackSequence = 0;
    fixture = await createFixture();
  });

  afterEach(async () => {
    if (fixture === undefined) {
      return;
    }
    // Пул pg-mem закрывается, временные каталоги удаляются: open handles нет.
    await fixture.app.close();
    await rm(fixture.audioDirectory, { recursive: true, force: true });
    await rm(fixture.exportDirectory, { recursive: true, force: true });
    fixture = undefined;
  });

  it("проходит от книги до экспорта Markdown и DOCX; второй автор не видит данные первого", async () => {
    if (fixture === undefined) {
      throw new Error("фикстура не создана");
    }
    const { app, messaging, logger, router, exporter, audioDirectory, exportDirectory } =
      fixture;

    const first = await app.authors.ensureAuthor({
      telegramId: CHAT_FIRST,
      username: "sofia_e2e",
      firstName: "Анна",
    });
    const firstProfile = profileOf(first);

    // 1. Автор создаёт книгу и три главы; активной становится последняя.
    await router.handle(textEvent(firstProfile, CHAT_FIRST, "/start"));
    expect(lastText(messaging)).toContain(first.firstName ?? "Имя");

    await router.handle(textEvent(firstProfile, CHAT_FIRST, `/book_new ${BOOK_TITLE}`));
    const book = await app.books.getActiveBook(first.id);
    if (book === null) {
      throw new Error("книга не создана");
    }
    expect(book.title).toBe(BOOK_TITLE);

    for (const title of CHAPTER_TITLES) {
      await router.handle(textEvent(firstProfile, CHAT_FIRST, `/chapter_new ${title}`));
    }
    const structure = await app.chapters.getStructure(first.id);
    expect(structure?.chapters.map((chapter) => chapter.title)).toEqual([
      ...CHAPTER_TITLES,
    ]);

    // Диктуем в первую главу: переключаемся на неё названием.
    await router.handle(textEvent(firstProfile, CHAT_FIRST, "/chapter_switch Начало"));
    const active = await app.chapters.getActiveChapter(first.id);
    if (active === null) {
      throw new Error("активная глава не выбрана");
    }
    expect(active.title).toBe("Начало");

    // 2. Диктовка: три голосовых на 600 секунд суммарно и один текст.
    const voiceSeconds = VOICE_DURATIONS.reduce((sum, value) => sum + value, 0);
    expect(voiceSeconds).toBeGreaterThanOrEqual(300);
    expect(voiceSeconds).toBeLessThanOrEqual(600);
    for (const [index, duration] of VOICE_DURATIONS.entries()) {
      await router.handle(voiceEvent(firstProfile, CHAT_FIRST, duration, index));
      expect(lastText(messaging)).toContain("«Начало»");
    }
    await router.handle(textEvent(firstProfile, CHAT_FIRST, RAW_TEXT));
    expect(lastText(messaging)).toContain("«Начало»");

    // Текст всех диктовок — в активной главе, абзацы разделены пустой строкой.
    const afterDictation = [FORMATTED_FIRST, FORMATTED_SECOND, FORMATTED_THIRD, FORMATTED_TEXT].join(
      "\n\n",
    );
    expect(await activeChapterText(app, first.id)).toBe(afterDictation);
    const counted = await app.chapters.getStructure(first.id);
    const activeSummary = counted?.chapters.find((chapter) => chapter.id === active.id);
    expect(activeSummary?.wordCount).toBe(countWords(afterDictation));
    // Остальные главы не получили текст случайно.
    expect(counted?.chapters.filter((chapter) => chapter.id !== active.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Середина", wordCount: 0 }),
        expect.objectContaining({ title: "Финал", wordCount: 0 }),
      ]),
    );

    // 3. Правка с подтверждением: до нажатия «Подтвердить» текст не меняется.
    await router.handle(
      textEvent(firstProfile, CHAT_FIRST, "/edit Сократи первый абзац"),
    );
    const proposal = lastText(messaging);
    expect(proposal).toContain("План правки главы «Начало»");
    expect(proposal).toContain("МАРКЕР-РУКОПИСИ-АЛЬФА");
    const confirmData = findButton(messaging, "edit:confirm:");
    const confirmedEditId = editIdFromCallback(confirmData);
    expect(await activeChapterText(app, first.id)).toBe(afterDictation);

    await router.handle(callbackEvent(firstProfile, CHAT_FIRST, confirmData));
    const afterConfirm = afterDictation.replace(
      "МАРКЕР-РУКОПИСИ-АЛЬФА",
      CONFIRMED_FRAGMENT,
    );
    expect(await activeChapterText(app, first.id)).toBe(afterConfirm);
    expect(lastText(messaging)).toBe(
      editAppliedText("Начало", countWords(afterDictation), countWords(afterConfirm)),
    );
    const appliedEdit = await app.repositories.edits.findById(first.id, confirmedEditId);
    expect(appliedEdit?.status).toBe("applied");

    // 4. Правка с отменой: план показан, но текст остаётся прежним.
    await router.handle(
      textEvent(firstProfile, CHAT_FIRST, "/edit Отмени исправленный фрагмент"),
    );
    expect(lastText(messaging)).toContain(CONFIRMED_FRAGMENT);
    const cancelData = findButton(messaging, "edit:cancel:");
    const cancelledEditId = editIdFromCallback(cancelData);
    await router.handle(callbackEvent(firstProfile, CHAT_FIRST, cancelData));
    expect(lastText(messaging)).toBe(EDIT_REJECTED);
    expect(await activeChapterText(app, first.id)).toBe(afterConfirm);
    const rejectedEdit = await app.repositories.edits.findById(first.id, cancelledEditId);
    expect(rejectedEdit?.status).toBe("rejected");

    // 5. Экспорт Markdown: путь через кнопки реального меню `/export`.
    await router.handle(textEvent(firstProfile, CHAT_FIRST, "/export"));
    await router.handle(
      callbackEvent(firstProfile, CHAT_FIRST, findButton(messaging, `exp:b:${book.id}`)),
    );
    await router.handle(
      callbackEvent(firstProfile, CHAT_FIRST, findButton(messaging, "exp:wb:")),
    );
    const markdownFormat = findButton(messaging, `exp:f:b:${book.id.toLowerCase()}:md`);
    await router.handle(callbackEvent(firstProfile, CHAT_FIRST, markdownFormat));

    const markdownDocument = messaging.documents.at(-1)?.document;
    if (markdownDocument === undefined) {
      throw new Error("Markdown-файл не отправлен");
    }
    expect(markdownDocument.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(markdownDocument.filename).toBe("roman-o-sofii-2026-12-12.md");
    const markdown = new TextDecoder("utf-8").decode(markdownDocument.data);
    expect(markdown).toBe(
      `# ${BOOK_TITLE}\n\n## Начало\n\n${afterConfirm}\n\n## Середина\n\n## Финал\n`,
    );

    // 6. Экспорт DOCX: книга целиком, тот же актуальный текст.
    await router.handle(textEvent(firstProfile, CHAT_FIRST, "/export"));
    await router.handle(
      callbackEvent(firstProfile, CHAT_FIRST, findButton(messaging, `exp:b:${book.id}`)),
    );
    await router.handle(
      callbackEvent(firstProfile, CHAT_FIRST, findButton(messaging, "exp:wb:")),
    );
    const docxFormat = findButton(messaging, `exp:f:b:${book.id.toLowerCase()}:docx`);
    await router.handle(callbackEvent(firstProfile, CHAT_FIRST, docxFormat));

    const docxDocument = messaging.documents.at(-1)?.document;
    if (docxDocument === undefined) {
      throw new Error("DOCX-файл не отправлен");
    }
    expect(docxDocument.mimeType).toBe(DOCX_MIME_TYPE);
    expect(docxDocument.filename).toBe("roman-o-sofii-2026-12-12.docx");
    const paragraphs = docxParagraphs(
      readZipText(docxDocument.data, "word/document.xml"),
    );
    expect(paragraphs[0]).toEqual({ style: "Heading1", text: BOOK_TITLE });
    expect(paragraphs[1]).toEqual({ style: "Heading2", text: "Начало" });
    expect(paragraphs.map((paragraph) => paragraph.text)).toEqual([
      BOOK_TITLE,
      "Начало",
      ...afterConfirm.split("\n\n"),
      "Середина",
      "Финал",
    ]);
    // Временные файлы экспорта удалены в finally после отправки.
    expect(await readdir(exportDirectory)).toEqual([]);

    // 7. Метрики покрывают скачивание, ASR, LLM и общее время.
    const runRows = await app.database.pool.query<LatencyRunRow>(
      `select status, download_ms, asr_ms, llm_ms, total_ms
       from dictation_runs where author_id = $1`,
      [first.id],
    );
    const samples = runRows.rows.map(latencySampleFromRow);
    expect(samples).toHaveLength(4);
    const voiceSamples = samples.filter((sample: LatencySample) => sample.downloadMs !== null);
    expect(voiceSamples).toHaveLength(VOICE_DURATIONS.length);
    for (const sample of voiceSamples) {
      expect(sample).toEqual({
        status: "ok",
        downloadMs: DOWNLOAD_MS,
        asrMs: ASR_MS,
        llmMs: LLM_MS,
        totalMs: TOTAL_MS,
      });
    }
    expect(samples.filter((sample) => sample.downloadMs === null)).toEqual([
      {
        status: "ok",
        downloadMs: null,
        asrMs: null,
        llmMs: LLM_MS,
        totalMs: LLM_MS,
      },
    ]);

    const summary = summarizeLatency(samples);
    expect(summary.records).toBe(4);
    expect(summary.ok).toBe(4);
    expect(summary.total?.p95).toBe(TOTAL_MS);
    expect(summary.withinGoal).toBe(true);
    expect(summary.headroomMs).toBe(60_000 - TOTAL_MS);
    const report = formatLatencyReport(summary);
    expect(report).toContain("Записей: 4, успешных: 4, неуспешных: 0");
    expect(report).toContain(`Общее время: n=4, p50=${TOTAL_MS} мс, p95=${TOTAL_MS} мс`);
    expect(report).toContain("Цель: p95 ≤ 60 с");
    expect(report).toContain(`Запас: ${60_000 - TOTAL_MS} мс`);

    // 8. Логи и отчёт без текста рукописи и данных автора.
    // Сначала убеждаемся, что логи действительно писались: пустой массив не
    // должен давать «зелёную» проверку приватности.
    expect(logger.entries.length).toBeGreaterThan(0);
    expect(
      logger.entries.some((entry) => entry.message === "диктовка добавлена в главу"),
    ).toBe(true);
    expect(logger.entries.some((entry) => entry.message === "экспорт отправлен")).toBe(
      true,
    );
    const logText = JSON.stringify(logger.entries);
    const authorMarkers = [
      first.username ?? "",
      first.firstName ?? "",
      String(first.telegramId),
    ];
    for (const marker of [...MANUSCRIPT_MARKERS, ...authorMarkers]) {
      expect(logText).not.toContain(marker);
      expect(report).not.toContain(marker);
    }

    // 9. Второй автор: своих данных ещё нет — пустые состояния, а не чужие.
    const second = await createAuthor(app, CHAT_SECOND, "guest_e2e");
    const secondProfile = profileOf(second);
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/start"));
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/books"));
    expect(lastText(messaging)).toBe(BOOKS_EMPTY);
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/structure"));
    expect(lastText(messaging)).toBe(CHAPTERS_NO_ACTIVE_BOOK);
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/export"));
    expect(lastText(messaging)).toBe(EXPORT_NO_BOOKS);

    // У второго автора появляется своя книга и глава — изоляция проверяется
    // на непустых данных, а не на пустом аккаунте.
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/book_new Личный дневник"));
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/chapter_new Запись"));
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/books"));
    expect(lastText(messaging)).toContain("Личный дневник");
    expect(lastText(messaging)).not.toContain(BOOK_TITLE);
    const secondBook = await app.books.getActiveBook(second.id);
    if (secondBook === null) {
      throw new Error("вторая книга не создана");
    }
    expect(secondBook.id).not.toBe(book.id);

    const firstTextBefore = await activeChapterText(app, first.id);
    const firstStructureBefore = await app.chapters.getStructure(first.id);
    const documentsToSecondBefore = messaging.documents.filter(
      (entry) => entry.chatId === CHAT_SECOND,
    ).length;

    // Подделанные id первого автора: все команды и callbacks отвечают «не найдено».
    const forged: { data: string; expected: string }[] = [
      { data: bookSwitchCallback(book.id), expected: BOOK_NOT_FOUND },
      { data: chapterSelectCallback(active.id), expected: CHAPTER_NOT_FOUND },
      { data: exportBookCallback(book.id), expected: BOOK_NOT_FOUND },
      { data: exportChapterListCallback(book.id), expected: BOOK_NOT_FOUND },
      { data: exportChapterCallback(active.id), expected: CHAPTER_NOT_FOUND },
      {
        data: exportFormatCallback("book", book.id, "markdown"),
        expected: BOOK_NOT_FOUND,
      },
      {
        data: exportFormatCallback("chapter", active.id, "docx"),
        expected: CHAPTER_NOT_FOUND,
      },
      { data: editConfirmCallback(confirmedEditId), expected: EDIT_NOT_FOUND },
      { data: editCancelCallback(cancelledEditId), expected: EDIT_NOT_FOUND },
    ];
    for (const step of forged) {
      await router.handle(callbackEvent(secondProfile, CHAT_SECOND, step.data));
      expect(lastText(messaging), step.data).toBe(step.expected);
    }
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/undo"));
    expect(lastText(messaging)).toBe(EDIT_NOTHING_TO_UNDO);

    // Прямые вызовы сервисов и репозиториев тоже не отдают чужие данные.
    const secondStructure = await app.chapters.getStructure(second.id);
    expect(secondStructure?.book.id).toBe(secondBook.id);
    expect(secondStructure?.chapters.map((chapter) => chapter.title)).toEqual(["Запись"]);
    const secondList = await app.books.listBooks(second.id);
    expect(secondList.books.map((entry) => entry.id)).toEqual([secondBook.id]);
    expect(secondList.activeBookId).toBe(secondBook.id);
    await expect(app.chapters.getChapter(second.id, active.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await app.repositories.edits.findById(second.id, confirmedEditId)).toBeNull();
    await expect(
      exporter.exportBook(second.id, CHAT_SECOND, book.id, "markdown"),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      exporter.exportChapter(second.id, CHAT_SECOND, active.id, "docx"),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Данные и файлы первого автора не изменились, второму ничего не отправлено.
    expect(await activeChapterText(app, first.id)).toBe(firstTextBefore);
    const firstStructureAfter = await app.chapters.getStructure(first.id);
    expect(firstStructureAfter?.book.title).toBe(firstStructureBefore?.book.title);
    expect(firstStructureAfter?.chapters.map((chapter) => chapter.title)).toEqual(
      firstStructureBefore?.chapters.map((chapter) => chapter.title),
    );
    expect((await app.repositories.edits.findById(first.id, confirmedEditId))?.status).toBe(
      "applied",
    );
    expect((await app.repositories.edits.findById(first.id, cancelledEditId))?.status).toBe(
      "rejected",
    );
    expect(
      messaging.documents.filter((entry) => entry.chatId === CHAT_SECOND),
    ).toHaveLength(documentsToSecondBefore);
    expect(await readdir(exportDirectory)).toEqual([]);

    // Аудио первого автора лежит в своём временном каталоге и не отдано второму.
    expect(await readdir(audioDirectory)).toHaveLength(VOICE_DURATIONS.length);
    expect(messaging.downloaded).toHaveLength(VOICE_DURATIONS.length);
    expect(messaging.documents.every((entry) => entry.chatId === CHAT_FIRST)).toBe(true);
  });
});
