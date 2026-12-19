/**
 * Сквозной сценарий на моках: путь автора через сервисы и новый бот (T-017,
 * 007/T-007).
 *
 * Бот отвечает только за вход в TMA и игнорирует голосовые, поэтому книги,
 * главы, правки и экспорт создаются теми же доменными сервисами, что и в HTTP
 * API мини-приложения: это проверяет общий слой данных, не изобретая
 * удалённые команды. Голос TMA идёт через `IntakeService` → `DictationService`
 * → ASR и сохраняет только распознанный текст; текстовая диктовка TMA — через
 * тот же сервис, как в HTTP API.
 *
 * Всё внешнее заменено: `pg-mem`, фейковый `MessagingPort`, фейковые ASR/LLM,
 * временные каталоги для аудио и экспорта. Сети, токенов, `.env` и живого
 * Postgres тест не использует. Метрики пишутся в `dictation_runs`, по ним же
 * проверяется отчёт p50/p95 и цель 60 с.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileAudioStorage } from "../src/adapters/audio/store.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
} from "../src/adapters/llm-prompts.js";
import { DOCX_MIME_TYPE } from "../src/adapters/export/docx.js";
import { MARKDOWN_MIME_TYPE } from "../src/adapters/export/markdown.js";
import { createFileExportStorage } from "../src/adapters/export/store.js";
import {
  CALLBACK_HINT,
  callbackText,
  textNotDictatedText,
  unknownCommandText,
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
import { createDictationTextService } from "../src/services/dictation-texts.js";
import { createEditService } from "../src/services/edits.js";
import { createExportService } from "../src/services/export.js";
import { createFormattingQueue } from "../src/services/formatting-queue.js";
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
import { startTestServer, testConfig } from "./helpers/http.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";

const FIXED_NOW = new Date("2026-12-12T10:00:00.000Z");
const CHAT_FIRST = 981_001;
const CHAT_SECOND = 981_002;
const TMA_URL = "https://tma.example.com";

/** Приём загрузки, ASR и LLM в управляемых миллисекундах: p95 < 60 с. */
const UPLOAD_MS = 1_200;
const ASR_MS = 15_000;
const LLM_MS = 9_000;
/** Голос TMA: приём загрузки измеряется отдельно, LLM не вызывается. */
const AUDIO_TOTAL_MS = ASR_MS;

/**
 * 180 + 240 + 180 = 600 секунд звука: пять–десять минут диктовки, каждая
 * загрузка в пределах лимита 600 с.
 */
const AUDIO_DURATIONS = [180, 240, 180] as const;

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
  "ownerId",
  "initData",
  "telegram_id",
  "telegramId",
];

interface Fixture {
  app: TestApp;
  messaging: FakeMessagingPort;
  logger: CapturingLogger;
  router: Router;
  exporter: ReturnType<typeof createExportService>;
  editor: ReturnType<typeof createEditService>;
  dictation: ReturnType<typeof createDictationService>;
  dictationTexts: ReturnType<typeof createDictationTextService>;
  formattingQueue: ReturnType<typeof createFormattingQueue>;
  llm: ReturnType<typeof createFakeLlm>;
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
  // Голосовое в боте: router должен проигнорировать событие без ответа.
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
  const messaging = createFakeMessagingPort();
  const logger = createCapturingLogger();
  const audioDirectory = await mkdtemp(join(tmpdir(), "sofia-e2e-audio-"));
  const exportDirectory = await mkdtemp(join(tmpdir(), "sofia-e2e-export-"));

  const formatted = new Map([
    [RAW_FIRST, FORMATTED_FIRST],
    [RAW_SECOND, FORMATTED_SECOND],
    [RAW_THIRD, FORMATTED_THIRD],
    [RAW_TEXT, FORMATTED_TEXT],
  ]);

  // Скриптованные расшифровки: ровно три голосовых TMA в сценарии.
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
    logger,
    audioTtlHours: 24,
    now: () => FIXED_NOW,
  });
  const audio = createAudioService({
    audioFiles: app.repositories.audioFiles,
    now: () => FIXED_NOW,
  });

  const dictationTexts = createDictationTextService({
    texts: app.repositories.dictationTexts,
    chapters: app.chapters,
    logger,
    now: () => FIXED_NOW,
  });
  const formattingQueue = createFormattingQueue({
    texts: app.repositories.dictationTexts,
    queue: app.repositories.dictationTextQueue,
    llm,
    logger,
    now: () => FIXED_NOW,
  });
  const dictation = createDictationService({
    intake,
    audio,
    asr,
    llm,
    chapters: app.chapters,
    dictationTexts,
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
    messaging,
    logger,
    tmaPublicUrl: TMA_URL,
  });

  return {
    app,
    messaging,
    logger,
    router,
    exporter,
    editor: edits,
    dictation,
    dictationTexts,
    formattingQueue,
    llm,
    audioDirectory,
    exportDirectory,
  };
}

async function activeChapterText(app: TestApp, authorId: string): Promise<string> {
  const chapter = await app.chapters.getActiveChapter(authorId);
  return chapter?.text ?? "";
}

describe("e2e на моках: путь автора и изоляция после T-017", () => {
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

  it("проходит от входа в TMA до экспорта; второй автор не видит данные первого", async () => {
    if (fixture === undefined) {
      throw new Error("фикстура не создана");
    }
    const { app, messaging, logger, router, exporter, editor, dictation, llm } = fixture;
    const { audioDirectory, exportDirectory } = fixture;

    const first = await app.authors.ensureAuthor({
      telegramId: CHAT_FIRST,
      username: "sofia_e2e",
      firstName: "Анна",
    });
    const firstProfile = profileOf(first);

    // 1. Автор входит в бота: короткий текст и одна кнопка открытия TMA.
    await router.handle(textEvent(firstProfile, CHAT_FIRST, "/start"));
    expect(lastText(messaging)).toContain(first.firstName ?? "Имя");
    expect(lastText(messaging)).toContain("мини-приложении");
    expect((messaging.lastMessage()?.keyboard ?? []).flat()).toEqual([
      { text: "Открыть TMA", webAppUrl: TMA_URL },
    ]);

    // 2. Книгу и три главы создаёт TMA теми же сервисами; активной становится
    // последняя, затем автор открывает первую главу.
    const book = await app.books.createBook(first.id, BOOK_TITLE);
    for (const title of CHAPTER_TITLES) {
      const added = await app.chapters.addChapter(first.id, { title });
      if (added.kind !== "created") {
        throw new Error("глава не создана");
      }
    }
    const structure = await app.chapters.getStructure(first.id);
    expect(structure?.chapters.map((chapter) => chapter.title)).toEqual([
      ...CHAPTER_TITLES,
    ]);
    const firstChapter = structure?.chapters[0];
    if (firstChapter === undefined) {
      throw new Error("первая глава не найдена");
    }
    await app.chapters.setActiveChapter(first.id, firstChapter.id);
    const active = await app.chapters.getActiveChapter(first.id);
    if (active === null) {
      throw new Error("активная глава не выбрана");
    }
    expect(active.title).toBe("Начало");

    // 3. Голос TMA: три загрузки на 600 секунд суммарно дают только ASR-текст
    // без записи в главу; текстовые диктовки TMA формируют рукопись.
    const audioSeconds = AUDIO_DURATIONS.reduce((sum, value) => sum + value, 0);
    expect(audioSeconds).toBeGreaterThanOrEqual(300);
    expect(audioSeconds).toBeLessThanOrEqual(600);
    for (const [index, duration] of AUDIO_DURATIONS.entries()) {
      const recognized = await dictation.handleAudio(first, {
        data: new TextEncoder().encode(`OggS e2e ${index}`),
        mimeType: "audio/ogg",
        durationSec: duration,
        uploadMs: UPLOAD_MS,
      });
      expect(recognized.kind).toBe("recognized");
    }
    // Голос TMA не пишет в главу и не вызывает LLM: журнал фрагментов пуст.
    expect(await activeChapterText(app, first.id)).toBe("");
    const textsAfterAudio = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from dictation_texts where owner_id = $1",
      [first.id],
    );
    expect(textsAfterAudio.rows[0]?.n).toBe(AUDIO_DURATIONS.length);
    expect(llm.formatted).toEqual([]);

    for (const raw of [RAW_FIRST, RAW_SECOND, RAW_THIRD, RAW_TEXT]) {
      const saved = await dictation.handleText(first, raw);
      expect(saved.kind).toBe("saved");
    }

    // Текст всех текстовых диктовок — в активной главе, абзацы разделены пустой
    // строкой.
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

    // 4. Правка с подтверждением: до confirm текст не меняется.
    const proposal = await editor.handleTextInstruction(first, "Сократи первый абзац");
    if (proposal.kind !== "proposed") {
      throw new Error(`правка не предложена: ${proposal.kind}`);
    }
    expect(proposal.summary).toContain("Заменить первый маркер");
    expect(await activeChapterText(app, first.id)).toBe(afterDictation);

    const applied = await editor.confirm(first.id, proposal.editId);
    expect(applied.kind).toBe("applied");
    const afterConfirm = afterDictation.replace(
      "МАРКЕР-РУКОПИСИ-АЛЬФА",
      CONFIRMED_FRAGMENT,
    );
    expect(await activeChapterText(app, first.id)).toBe(afterConfirm);
    const appliedEdit = await app.repositories.edits.findById(first.id, proposal.editId);
    expect(appliedEdit?.status).toBe("applied");

    // 5. Правка с отменой: план построен, но текст остаётся прежним.
    const rejectedProposal = await editor.handleTextInstruction(
      first,
      "Отмени исправленный фрагмент",
    );
    if (rejectedProposal.kind !== "proposed") {
      throw new Error(`правка не предложена: ${rejectedProposal.kind}`);
    }
    const rejected = await editor.reject(first.id, rejectedProposal.editId);
    expect(rejected.kind).toBe("rejected");
    expect(await activeChapterText(app, first.id)).toBe(afterConfirm);
    const rejectedEdit = await app.repositories.edits.findById(
      first.id,
      rejectedProposal.editId,
    );
    expect(rejectedEdit?.status).toBe("rejected");

    // 6. Экспорт Markdown и DOCX: файл уходит в чат владельца.
    const markdownResult = await exporter.exportBook(
      first.id,
      CHAT_FIRST,
      book.id,
      "markdown",
    );
    if (markdownResult.kind !== "sent") {
      throw new Error("Markdown не отправлен");
    }
    expect(markdownResult.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(markdownResult.filename).toBe("roman-o-sofii-2026-12-12.md");
    const markdown = new TextDecoder("utf-8").decode(markdownResult.data);
    expect(markdown).toBe(
      `# ${BOOK_TITLE}\n\n## Начало\n\n${afterConfirm}\n\n## Середина\n\n## Финал\n`,
    );

    const docxResult = await exporter.exportBook(first.id, CHAT_FIRST, book.id, "docx");
    if (docxResult.kind !== "sent") {
      throw new Error("DOCX не отправлен");
    }
    expect(docxResult.mimeType).toBe(DOCX_MIME_TYPE);
    expect(docxResult.filename).toBe("roman-o-sofii-2026-12-12.docx");
    const paragraphs = docxParagraphs(
      readZipText(docxResult.data, "word/document.xml"),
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
    expect(messaging.documents).toHaveLength(2);

    // 7. Метрики: голос TMA — recognized с приёмом загрузки и ASR, текст TMA —
    // ok с LLM и общим временем.
    const runRows = await app.database.pool.query<LatencyRunRow>(
      `select status, download_ms, asr_ms, llm_ms, total_ms
       from dictation_runs where author_id = $1`,
      [first.id],
    );
    const samples = runRows.rows.map(latencySampleFromRow);
    expect(samples).toHaveLength(AUDIO_DURATIONS.length + 4);
    const audioSamples = samples.filter(
      (sample: LatencySample) => sample.downloadMs !== null,
    );
    expect(audioSamples).toHaveLength(AUDIO_DURATIONS.length);
    for (const sample of audioSamples) {
      expect(sample).toEqual({
        status: "recognized",
        downloadMs: UPLOAD_MS,
        asrMs: ASR_MS,
        llmMs: null,
        totalMs: AUDIO_TOTAL_MS,
      });
    }
    const textSamples = samples.filter((sample) => sample.downloadMs === null);
    expect(textSamples).toHaveLength(4);
    for (const sample of textSamples) {
      expect(sample).toEqual({
        status: "ok",
        downloadMs: null,
        asrMs: null,
        llmMs: LLM_MS,
        totalMs: LLM_MS,
      });
    }

    const summary = summarizeLatency(samples);
    expect(summary.records).toBe(AUDIO_DURATIONS.length + 4);
    expect(summary.ok).toBe(4);
    expect(summary.failures).toEqual({ recognized: AUDIO_DURATIONS.length });
    expect(summary.total?.p95).toBe(LLM_MS);
    expect(summary.withinGoal).toBe(true);
    expect(summary.headroomMs).toBe(60_000 - LLM_MS);
    const report = formatLatencyReport(summary);
    expect(report).toContain("Записей: 7, успешных: 4, неуспешных: 3");
    expect(report).toContain(`Общее время: n=4, p50=${LLM_MS} мс, p95=${LLM_MS} мс`);
    expect(report).toContain("Неуспешные по статусам: recognized: 3");
    expect(report).toContain("Цель: p95 ≤ 60 с");
    expect(report).toContain(`Запас: ${60_000 - LLM_MS} мс`);

    // 8. Логи и отчёт без текста рукописи и данных автора.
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

    // 9. Второй автор: старые команды и кнопки не меняют данные и ведут в TMA.
    const second = await createAuthor(app, CHAT_SECOND, "guest_e2e");
    const secondProfile = profileOf(second);
    await router.handle(textEvent(secondProfile, CHAT_SECOND, "/start"));

    for (const command of ["/books", "/structure", "/export", "/undo", "/edit"]) {
      await router.handle(textEvent(secondProfile, CHAT_SECOND, command));
      expect(lastText(messaging), command).toContain("мини-приложени");
    }
    await router.handle(
      textEvent(secondProfile, CHAT_SECOND, `/book_new ${BOOK_TITLE}`),
    );
    expect(lastText(messaging)).toBe(unknownCommandText(true));
    expect((await app.books.listBooks(second.id)).books).toEqual([]);

    const secondBook = await app.books.createBook(second.id, "Личный дневник");
    const secondChapter = await app.chapters.addChapter(second.id, { title: "Запись" });
    if (secondChapter.kind !== "created") {
      throw new Error("глава второго автора не создана");
    }
    // Активную главу второго автора сбрасываем: текст TMA должен уйти в pending.
    await app.repositories.chapters.setActiveChapterId(
      second.id,
      secondBook.id,
      null,
    );

    const firstTextBefore = await activeChapterText(app, first.id);
    const firstStructureBefore = await app.chapters.getStructure(first.id);
    const documentsToSecondBefore = messaging.documents.filter(
      (entry) => entry.chatId === CHAT_SECOND,
    ).length;

    // Старые callback-кнопки с чужими id получают подсказку и ничего не меняют.
    for (const data of [
      `book:switch:${book.id}`,
      `ch:sel:${active.id}`,
      `ch:up:${active.id}`,
      `edit:confirm:${proposal.editId}`,
      `edit:cancel:${rejectedProposal.editId}`,
      `exp:b:${book.id}`,
      `exp:f:b:${book.id}:md`,
      "menu:books",
      "menu:export",
      "menu:help",
    ]) {
      await router.handle(callbackEvent(secondProfile, CHAT_SECOND, data));
      expect(messaging.answered.at(-1)?.text, data).toBe(CALLBACK_HINT);
      expect(lastText(messaging), data).toBe(callbackText(true));
    }

    // Старый текст с названием чужой книги не переключает книгу и не диктует.
    await router.handle(textEvent(secondProfile, CHAT_SECOND, BOOK_TITLE));
    expect(lastText(messaging)).toBe(textNotDictatedText(true));
    expect(await app.repositories.books.getActiveBookId(second.id)).toBe(
      secondBook.id,
    );
    expect(await app.chapters.getActiveChapter(second.id)).toBeNull();

    // Голосовое в боте игнорируется: нет ответа, аудио, записей и pending.
    const sentBeforeVoice = messaging.sent.length;
    const answeredBeforeVoice = messaging.answered.length;
    const audioBeforeVoice = await readdir(audioDirectory);
    await router.handle(voiceEvent(secondProfile, CHAT_SECOND, 30, 99));
    expect(messaging.sent).toHaveLength(sentBeforeVoice);
    expect(messaging.answered).toHaveLength(answeredBeforeVoice);
    expect(await readdir(audioDirectory)).toEqual(audioBeforeVoice);
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(second.id),
    ).toBeNull();

    // Текст TMA второго автора без главы — только его pending.
    const pendingText = "Отложенный текст гостя.";
    const pendingResult = await dictation.handleText(second, pendingText);
    expect(pendingResult.kind).toBe("pending-saved");
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(second.id),
    ).not.toBeNull();
    expect(
      await app.repositories.pendingDictations.findLatestUnconsumed(first.id),
    ).toBeNull();

    // Прямые вызовы сервисов и репозиториев тоже не отдают чужие данные.
    const secondStructure = await app.chapters.getStructure(second.id);
    expect(secondStructure?.book.id).toBe(secondBook.id);
    expect(secondStructure?.chapters.map((chapter) => chapter.title)).toEqual(["Запись"]);
    const secondList = await app.books.listBooks(second.id);
    expect(secondList.books.map((entry) => entry.id)).toEqual([secondBook.id]);
    await expect(app.chapters.getChapter(second.id, active.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await app.repositories.edits.findById(second.id, proposal.editId)).toBeNull();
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
    expect((await app.repositories.edits.findById(first.id, proposal.editId))?.status).toBe(
      "applied",
    );
    expect(
      (await app.repositories.edits.findById(first.id, rejectedProposal.editId))?.status,
    ).toBe("rejected");
    expect(
      messaging.documents.filter((entry) => entry.chatId === CHAT_SECOND),
    ).toHaveLength(documentsToSecondBefore);
    expect(await readdir(exportDirectory)).toEqual([]);

    // Аудио лежит в своём временном каталоге: три загрузки TMA первого автора;
    // голосовое гостя в боте не создало файла. Второму автору файлы первого не
    // отдаются.
    expect(await readdir(audioDirectory)).toHaveLength(AUDIO_DURATIONS.length);
    expect(messaging.documents.every((entry) => entry.chatId === CHAT_FIRST)).toBe(true);
  });

  it("удаление книги и главы через HTTP API: 204, каскад и перенумерация, черновик остаётся, повтор и чужой id — 404, логи чистые", async () => {
    if (fixture === undefined) {
      throw new Error("фикстура не создана");
    }
    const {
      app,
      dictation,
      dictationTexts,
      formattingQueue,
      logger,
      editor,
      exporter,
    } = fixture;
    const { audioDirectory, exportDirectory } = fixture;
    const server = await startTestServer({
      app,
      dictation,
      dictationTexts,
      formattingQueue,
      edits: editor,
      exporter,
      config: testConfig({ AUDIO_DIR: audioDirectory, EXPORT_DIR: exportDirectory }),
    });

    const aliceTelegram = 981_301;
    const bobTelegram = 981_302;
    const aliceFirstName = "Алиса-удаление";
    const aliceUsername = "alice_delete_e2e";
    const bobFirstName = "Борис-удаление";
    const bobUsername = "bob_delete_e2e";
    const tma = (
      initData: string,
      path: string,
      init: RequestInit = {},
    ): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set("x-telegram-init-data", initData);
      if ((init.method ?? "GET") !== "GET") {
        headers.set("origin", TEST_PUBLIC_URL);
      }
      return fetch(`${server.baseUrl}${path}`, { ...init, headers });
    };
    const postJson = (
      initData: string,
      path: string,
      body: unknown,
    ): Promise<Response> =>
      tma(initData, path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify(body),
      });
    const authDate = Math.floor(Date.now() / 1000);

    try {
      const aliceInit = buildSignedInitData({
        authDate,
        userId: aliceTelegram,
        firstName: aliceFirstName,
        username: aliceUsername,
      });
      const bobInit = buildSignedInitData({
        authDate,
        userId: bobTelegram,
        firstName: bobFirstName,
        username: bobUsername,
      });

      const createdBook = await postJson(aliceInit, "/api/books", {
        title: "УДАЛЯЕМАЯ-КНИГА",
      });
      expect(createdBook.status).toBe(201);
      const bookId = ((await createdBook.json()) as { book: { id: string } }).book.id;
      const chapterIds: string[] = [];
      for (const title of [
        "УДАЛЯЕМАЯ-ГЛАВА-1",
        "УДАЛЯЕМАЯ-ГЛАВА-2",
        "УДАЛЯЕМАЯ-ГЛАВА-3",
      ]) {
        const createdChapter = await postJson(
          aliceInit,
          `/api/books/${bookId}/chapters`,
          { title },
        );
        expect(createdChapter.status).toBe(201);
        chapterIds.push(
          ((await createdChapter.json()) as { chapter: { id: string } }).chapter.id,
        );
      }
      const secondChapterId = chapterIds[1];
      if (secondChapterId === undefined) {
        throw new Error("вторая глава не создана");
      }
      expect(
        (
          await tma(aliceInit, `/api/chapters/${secondChapterId}/activate`, {
            method: "POST",
          })
        ).status,
      ).toBe(200);

      const aliceAuthor = await app.repositories.authors.findByTelegramId(aliceTelegram);
      if (aliceAuthor === null) {
        throw new Error("автор Алисы не создан");
      }
      const recognized = await dictation.handleAudio(aliceAuthor, {
        data: new TextEncoder().encode("OggS e2e delete"),
        mimeType: "audio/ogg",
        durationSec: 12,
        uploadMs: 100,
      });
      if (recognized.kind !== "recognized") {
        throw new Error(`ожидался recognized: ${recognized.kind}`);
      }
      const rawText = recognized.text.rawText;
      const activeTexts = await dictationTexts.listActive(aliceAuthor.id);
      expect(activeTexts).toHaveLength(1);
      const textId = activeTexts[0]?.id;
      if (textId === undefined) {
        throw new Error("голосовой текст не создан");
      }

      const createdBobBook = await postJson(bobInit, "/api/books", {
        title: "КНИГА-БОБА",
      });
      expect(createdBobBook.status).toBe(201);
      const bobBookId = ((await createdBobBook.json()) as { book: { id: string } }).book.id;
      const createdBobChapter = await postJson(
        bobInit,
        `/api/books/${bobBookId}/chapters`,
        { title: "ГЛАВА-БОБА" },
      );
      expect(createdBobChapter.status).toBe(201);
      const bobChapterId = (
        (await createdBobChapter.json()) as { chapter: { id: string } }
      ).chapter.id;
      const bobAuthor = await app.repositories.authors.findByTelegramId(bobTelegram);
      if (bobAuthor === null) {
        throw new Error("автор Боба не создан");
      }

      // Владелец берётся из initData: чужие ownerId/telegramId в query не
      // меняют цель удаления Алисы.
      const chapterDelete = await tma(
        aliceInit,
        `/api/chapters/${secondChapterId}?ownerId=${bobAuthor.id}&telegramId=${bobTelegram}`,
        { method: "DELETE" },
      );
      expect(chapterDelete.status).toBe(204);
      expect(await chapterDelete.text()).toBe("");

      const structureResponse = await tma(
        aliceInit,
        `/api/books/${bookId}/chapters`,
      );
      expect(structureResponse.status).toBe(200);
      const structure = (await structureResponse.json()) as {
        activeChapterId: string | null;
        chapters: { id: string; position: number; title: string }[];
      };
      expect(structure.activeChapterId).toBeNull();
      expect(
        structure.chapters.map((chapter) => [chapter.position, chapter.title]),
      ).toEqual([
        [0, "УДАЛЯЕМАЯ-ГЛАВА-1"],
        [1, "УДАЛЯЕМАЯ-ГЛАВА-3"],
      ]);

      const detached = await app.repositories.dictationTexts.findById(
        aliceAuthor.id,
        textId,
      );
      expect(detached).toMatchObject({
        rawText,
        state: "unconfirmed",
        targetBookId: bookId,
        targetChapterId: null,
      });
      expect(detached?.deletedAt).toBeNull();

      const bobStructureResponse = await tma(
        bobInit,
        `/api/books/${bobBookId}/chapters`,
      );
      expect(bobStructureResponse.status).toBe(200);
      expect(
        (
          (await bobStructureResponse.json()) as {
            chapters: { title: string }[];
          }
        ).chapters.map((chapter) => chapter.title),
      ).toEqual(["ГЛАВА-БОБА"]);

      const notFoundBody = {
        error: { code: "not_found", message: "Не найдено." },
      };
      const chapter404s = await Promise.all([
        tma(aliceInit, `/api/chapters/${secondChapterId}`, { method: "DELETE" }),
        tma(aliceInit, `/api/chapters/${bobChapterId}`, { method: "DELETE" }),
        tma(aliceInit, "/api/chapters/not-a-uuid", { method: "DELETE" }),
      ]);
      for (const response of chapter404s) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(notFoundBody);
      }

      const bookDelete = await tma(
        aliceInit,
        `/api/books/${bookId}?ownerId=${bobAuthor.id}`,
        { method: "DELETE" },
      );
      expect(bookDelete.status).toBe(204);
      expect(await bookDelete.text()).toBe("");
      expect(await app.repositories.books.findById(aliceAuthor.id, bookId)).toBeNull();
      expect(await app.repositories.chapters.listByBook(aliceAuthor.id, bookId)).toEqual(
        [],
      );
      const afterBookDelete = await app.repositories.dictationTexts.findById(
        aliceAuthor.id,
        textId,
      );
      expect(afterBookDelete).toMatchObject({
        rawText,
        state: "unconfirmed",
        targetBookId: null,
        targetChapterId: null,
      });
      expect(afterBookDelete?.deletedAt).toBeNull();

      expect(
        (await app.repositories.books.findById(bobAuthor.id, bobBookId))?.title,
      ).toBe("КНИГА-БОБА");
      expect(
        (await app.repositories.chapters.findById(bobAuthor.id, bobChapterId))
          ?.title,
      ).toBe("ГЛАВА-БОБА");

      const book404s = await Promise.all([
        tma(aliceInit, `/api/books/${bookId}`, { method: "DELETE" }),
        tma(aliceInit, `/api/books/${bobBookId}`, { method: "DELETE" }),
        tma(aliceInit, "/api/books/not-a-uuid", { method: "DELETE" }),
      ]);
      for (const response of book404s) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(notFoundBody);
      }

      const logText = JSON.stringify([...logger.entries, ...server.logs]);
      for (const marker of [
        "УДАЛЯЕМАЯ-КНИГА",
        "УДАЛЯЕМАЯ-ГЛАВА-1",
        "УДАЛЯЕМАЯ-ГЛАВА-2",
        "УДАЛЯЕМАЯ-ГЛАВА-3",
        "КНИГА-БОБА",
        "ГЛАВА-БОБА",
        rawText,
        aliceFirstName,
        aliceUsername,
        bobFirstName,
        bobUsername,
        String(aliceTelegram),
        String(bobTelegram),
        aliceInit,
        bobInit,
        "ownerId",
        "initData",
        "telegram_id",
        "telegramId",
        bookId,
        secondChapterId,
        bobBookId,
        bobChapterId,
        aliceAuthor.id,
        bobAuthor.id,
      ]) {
        expect(logText, marker).not.toContain(marker);
      }
    } finally {
      await server.close();
    }
  });

  it("голос TMA: ASR-текст ждёт подтверждения, форматирование идёт фоном, подтверждение вариантов пишет в главу один раз (007/T-008)", async () => {
    if (fixture === undefined) {
      throw new Error("фикстура не создана");
    }
    const {
      app,
      dictation,
      dictationTexts,
      formattingQueue,
      llm,
      logger,
      audioDirectory,
    } = fixture;
    const author = await app.authors.ensureAuthor({
      telegramId: 981_101,
      username: "voice_e2e",
      firstName: "Вера",
    });
    const initialText = "Начальный текст главы.";
    const book = await app.books.createBook(author.id, BOOK_TITLE);
    const added = await app.chapters.addChapter(author.id, {
      title: CHAPTER_TITLES[0],
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    await app.chapters.appendToChapter(author.id, added.chapter.id, initialText);

    // Голосовая загрузка: только ASR-текст в dictation_texts, глава и объём
    // не изменились, LLM ещё не вызывался.
    const recognized = await dictation.handleAudio(author, {
      data: new TextEncoder().encode("OggS e2e 007"),
      mimeType: "audio/ogg",
      durationSec: 12,
      uploadMs: UPLOAD_MS,
    });
    if (recognized.kind !== "recognized") {
      throw new Error(`ожидался recognized: ${recognized.kind}`);
    }
    expect(recognized.text.rawText).toBe(RAW_FIRST);
    expect(recognized.text.formatStatus).toBe("idle");
    expect(recognized.text.targetChapterId).toBe(added.chapter.id);
    expect(await activeChapterText(app, author.id)).toBe(initialText);
    const structureBefore = await app.chapters.getStructure(author.id);
    expect(structureBefore?.chapters[0]?.wordCount).toBe(countWords(initialText));
    expect(llm.formatted).toEqual([]);

    // Фоновая очередь форматирует запись, не меняя главу.
    await dictationTexts.requestFormat(author.id, recognized.text.id);
    await expect(formattingQueue.processNext()).resolves.toMatchObject({
      kind: "ready",
      textId: recognized.text.id,
    });
    const ready = await dictationTexts.get(author.id, recognized.text.id);
    expect(ready).toMatchObject({
      rawText: RAW_FIRST,
      formattedText: FORMATTED_FIRST,
      formatStatus: "ready",
      state: "unconfirmed",
    });
    expect(await activeChapterText(app, author.id)).toBe(initialText);
    expect(llm.formatted).toEqual([RAW_FIRST]);

    // Явное подтверждение formatted дописывает выбранный вариант один раз.
    const confirmed = await dictationTexts.confirm(
      author.id,
      recognized.text.id,
      { variant: "formatted" },
    );
    expect(confirmed.kind).toBe("appended");
    if (confirmed.kind !== "appended") {
      throw new Error("ожидался appended");
    }
    expect(confirmed.chapter.id).toBe(added.chapter.id);
    const afterFormatted = `${initialText}\n\n${FORMATTED_FIRST}`;
    expect(confirmed.chapter.text).toBe(afterFormatted);
    expect(
      (await dictationTexts.confirm(author.id, recognized.text.id, {
        variant: "formatted",
      })).kind,
    ).toBe("appended");
    expect(await activeChapterText(app, author.id)).toBe(afterFormatted);

    // Вторая диктовка: confirmation raw пишет сырой вариант и не дублирует.
    const second = await dictation.handleAudio(author, {
      data: new TextEncoder().encode("OggS e2e 007 second"),
      mimeType: "audio/ogg",
      durationSec: 9,
      uploadMs: UPLOAD_MS,
    });
    if (second.kind !== "recognized") {
      throw new Error(`ожидался recognized: ${second.kind}`);
    }
    expect(second.text.rawText).toBe(RAW_SECOND);
    const rawConfirmed = await dictationTexts.confirm(
      author.id,
      second.text.id,
      { variant: "raw" },
    );
    expect(rawConfirmed.kind).toBe("appended");
    const finalText = `${afterFormatted}\n\n${RAW_SECOND}`;
    expect(await activeChapterText(app, author.id)).toBe(finalText);
    expect(await dictationTexts.listActive(author.id)).toEqual([]);
    const structureAfter = await app.chapters.getStructure(author.id);
    expect(structureAfter?.chapters[0]?.wordCount).toBe(countWords(finalText));
    expect(structureAfter?.totalWords).toBe(countWords(finalText));

    // Временные файлы аудио на месте, логам текст рукописи не достаётся.
    expect(await readdir(audioDirectory)).toHaveLength(2);
    const logText = JSON.stringify(logger.entries);
    for (const marker of [
      RAW_FIRST,
      RAW_SECOND,
      FORMATTED_FIRST,
      initialText,
      author.username ?? "",
      author.firstName ?? "",
      String(author.telegramId),
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(logText).not.toContain(marker);
    }
  });

  it("новые возможности 009: переименование книги, название и поиск черновика, правка абзаца и чистые логи", async () => {
    if (fixture === undefined) {
      throw new Error("фикстура не создана");
    }
    const { app, dictation, dictationTexts, llm, logger, editor } = fixture;
    const author = await createAuthor(app, 981_211, "author_new_009");
    const other = await createAuthor(app, 981_212, "author_other_009");
    const bookTitle = "КНИГА-ДО-ПЕРЕИМЕНОВАНИЯ-СЕКРЕТ";
    const renamedTitle = "КНИГА-ПОСЛЕ-ПЕРЕИМЕНОВАНИЯ-СЕКРЕТ";
    const chapterTitle = "ГЛАВА-ДЛЯ-ПРАВКИ-СЕКРЕТ";
    const chapterText = "Первый абзац главы секрет.\n\nВторой абзац главы секрет.";
    const draftTitle = "НАЗВАНИЕ-ЧЕРНОВИКА-СЕКРЕТ";
    const instruction = "СЕКРЕТНАЯ-ИНСТРУКЦИЯ-ПРАВКИ";
    const summary = "СЕКРЕТНАЯ-СВОДКА-ПРАВКИ";

    const book = await app.books.createBook(author.id, bookTitle);
    const renamed = await app.books.renameBook(author.id, book.id, `  ${renamedTitle}  `);
    expect(renamed.title).toBe(renamedTitle);
    expect((await app.books.renameBook(author.id, book.id, renamedTitle)).title).toBe(
      renamedTitle,
    );
    await expect(
      app.books.renameBook(other.id, book.id, "ЧУЖОЕ-ПЕРЕИМЕНОВАНИЕ"),
    ).rejects.toBeInstanceOf(NotFoundError);

    const added = await app.chapters.addChapter(author.id, {
      title: chapterTitle,
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    await app.chapters.appendToChapter(author.id, added.chapter.id, chapterText);

    // Голос сохраняется не подтверждённым текстом: название и поиск на сервере.
    const recognized = await dictation.handleAudio(author, {
      data: new TextEncoder().encode("OggS e2e 009 title"),
      mimeType: "audio/ogg",
      durationSec: 8,
      uploadMs: UPLOAD_MS,
    });
    if (recognized.kind !== "recognized") {
      throw new Error(`ожидался recognized: ${recognized.kind}`);
    }
    const renamedText = await dictationTexts.rename(
      author.id,
      recognized.text.id,
      `  ${draftTitle}  `,
    );
    expect(renamedText?.title).toBe(draftTitle);
    await dictationTexts.saveDraft(author.id, recognized.text.id);
    expect(
      (await dictationTexts.searchActive(author.id, "название-черновика")).map(
        (text) => [text.id, text.title, text.state],
      ),
    ).toEqual([[recognized.text.id, draftTitle, "draft"]]);
    expect(
      (await dictationTexts.searchActive(author.id, "сырая расшифровка")).map(
        (text) => text.id,
      ),
    ).toEqual([recognized.text.id]);
    expect(await dictationTexts.searchActive(other.id, draftTitle)).toEqual([]);
    expect(await dictationTexts.searchActive(other.id, RAW_FIRST)).toEqual([]);
    expect(await dictationTexts.rename(other.id, recognized.text.id, "Взлом")).toBeNull();

    // Правка выбранного абзаца: план и применение меняют только его.
    llm.planEdit = async (input) =>
      buildEditPlan({
        summary,
        operations: [
          { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй абзац." },
        ],
        chapterText: input.chapterText,
        ...(input.paragraphIndex === undefined
          ? {}
          : { paragraphIndex: input.paragraphIndex }),
      });
    const proposed = await editor.handleTextInstruction(author, instruction, 1);
    if (proposed.kind !== "proposed") {
      throw new Error(`правка не предложена: ${proposed.kind}`);
    }
    expect(proposed.fragment.paragraphIndex).toBe(1);
    expect(proposed.fragment.after).toBe("Второй абзац.");
    expect(await activeChapterText(app, author.id)).toBe(chapterText);
    const invalid = await editor.handleTextInstruction(author, instruction, 99);
    expect(invalid).toEqual({ kind: "scope-invalid" });
    const applied = await editor.confirm(author.id, proposed.editId);
    expect(applied.kind).toBe("applied");
    expect(await activeChapterText(app, author.id)).toBe(
      "Первый абзац главы секрет.\n\nВторой абзац.",
    );

    // Логи сервисов: без текстов, названий, инструкций, промптов и секретов.
    const logText = JSON.stringify(logger.entries);
    for (const marker of [
      bookTitle,
      renamedTitle,
      chapterTitle,
      chapterText,
      draftTitle,
      instruction,
      summary,
      RAW_FIRST,
      FORMATTED_FIRST,
      "author_new_009",
      "author_other_009",
      "Имя",
      String(981_211),
      String(981_212),
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
      TEST_BOT_TOKEN,
      PLAN_EDIT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      FORMAT_TRANSCRIPT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      "Команда автора:",
    ]) {
      if (marker !== "") {
        expect(logText, marker).not.toContain(marker);
      }
    }
    expect(logger.entries.length).toBeGreaterThan(0);
  });

});
