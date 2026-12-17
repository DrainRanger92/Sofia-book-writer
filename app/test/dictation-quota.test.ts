/**
 * Диктовка при исчерпанной дневной квоте Gemini (T-034).
 *
 * Сеть, токены и живой Postgres не нужны: `pg-mem`, фейковые ASR/LLM/Telegram
 * и управляемые часы. Проверяется, что при `PlanningError("quota-exhausted")`
 * в главу или `pending_dictations` попадает именно сырая расшифровка ASR либо
 * исходный текст (а не пустая строка и не тело ошибки), что глава занята/удалена
 * не теряет текст, а остальные ошибки LLM по-прежнему дают `llm-failed` и не
 * меняют главу.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_EMPTY,
  FORMATTING_FAILED,
  OPEN_TMA_BUTTON,
  PENDING_OPEN_TMA,
  unformattedPendingText,
  unformattedSavedText,
} from "../src/adapters/telegram/texts.js";
import {
  ChapterBusyError,
  NotFoundError,
  PlanningError,
} from "../src/domain/errors.js";
import type {
  Author,
  AuthorProfile,
  Book,
  Chapter,
  IncomingEvent,
} from "../src/domain/types.js";
import {
  formatLatencyReport,
  latencySampleFromRow,
  summarizeLatency,
} from "../src/metrics/latency.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { ChapterService } from "../src/services/chapters.js";
import type { DictationService } from "../src/services/dictation.js";
import { createRouter, type Router } from "../src/services/router.js";
import { runNpmScript } from "./helpers/migrate-command.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
  type TestDictation,
} from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import {
  createAuthor,
  createTestApp,
  type TestApp,
  type TestServices,
} from "./helpers/services.js";

const CHAT_ID = 950_001;
const TMA_URL = "https://tma.example.com";
const BASE_TIME = new Date("2026-12-14T10:00:00.000Z");
const TTL_MINUTES = 60;
const RAW_TRANSCRIPT = "ну вот сырая расшифровка без пунктуации";
const RAW_TRANSCRIPT_WORDS = 6;
const RAW_TEXT = "  исходный текст без форматирования  ";
const RAW_TEXT_WORDS = 4;

interface FragmentRow {
  source: string;
  text: string;
  asr_model: string | null;
  audio_file_id: string | null;
}

interface RunRow {
  status: string;
  download_ms: number | string | null;
  asr_ms: number | string | null;
  llm_ms: number | string | null;
  total_ms: number | string;
}

interface PendingRow {
  id: string;
  text: string;
  created_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
}

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function voiceEvent(author: AuthorProfile): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: {
      fileId: "voice-quota",
      durationSec: 30,
      mimeType: "audio/ogg",
      fileSizeBytes: 4,
    },
    callback: null,
  };
}

function toTime(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

describe("диктовка при исчерпанной квоте Gemini (T-034)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;
  let nowMs: number;
  let nowDate: Date;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  interface Harness {
    router: Router;
    dictation: DictationService;
  }

  interface HarnessOptions {
    asr?: AsrPort;
    llm?: LlmPort;
    services?: TestServices;
  }

  function buildHarness(options: HarnessOptions = {}): Harness {
    const dictation: TestDictation = createTestDictation({
      app: options.services ?? app,
      messaging,
      logger,
      ...(options.asr === undefined ? {} : { asr: options.asr }),
      ...(options.llm === undefined ? {} : { llm: options.llm }),
      now: () => nowDate,
      pendingTtlMinutes: TTL_MINUTES,
      clockMs: () => nowMs,
    });
    const router = createRouter({
      authors: app.authors,
      dictation: dictation.service,
      messaging,
      logger,
      tmaPublicUrl: TMA_URL,
    });
    return { router, dictation: dictation.service };
  }

  async function seed(
    telegramId: number,
    seedText = "Первый абзац.",
  ): Promise<{ author: Author; book: Book; chapter: Chapter }> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    if (seedText !== "") {
      await app.repositories.chapters.appendText(
        author.id,
        added.chapter.id,
        seedText,
      );
    }
    return { author, book, chapter: added.chapter };
  }

  function quotaLlm(advanceMs = 45): ReturnType<typeof createFakeLlm> {
    return createFakeLlm(async () => {
      nowMs += advanceMs;
      throw new PlanningError("quota-exhausted");
    });
  }

  async function chapterText(chapterId: string): Promise<string> {
    const result = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return result.rows[0]?.text ?? "";
  }

  async function fragmentsOf(chapterId: string): Promise<FragmentRow[]> {
    const result = await app.database.pool.query<FragmentRow>(
      "select source, text, asr_model, audio_file_id from fragments where chapter_id = $1 order by created_at asc",
      [chapterId],
    );
    return result.rows;
  }

  async function runsOf(authorId: string): Promise<RunRow[]> {
    const result = await app.database.pool.query<RunRow>(
      "select status, download_ms, asr_ms, llm_ms, total_ms from dictation_runs where author_id = $1 order by created_at asc",
      [authorId],
    );
    return result.rows;
  }

  async function pendingRows(authorId: string): Promise<PendingRow[]> {
    const result = await app.database.pool.query<PendingRow>(
      "select id, text, created_at, expires_at, consumed_at from pending_dictations where author_id = $1 order by created_at asc",
      [authorId],
    );
    return result.rows;
  }

  function keyboardOf(): { text: string; data?: string; webAppUrl?: string }[] {
    return (messaging.lastMessage()?.keyboard ?? []).flat();
  }

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
    nowMs = 0;
    nowDate = BASE_TIME;
    // Никаких сетевых вызовов: внешние адаптеры подменены фейками.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("сеть в тесте диктовки запрещена");
    });
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    await app.close();
  });

  it("голос: при квоте сырая расшифровка в активную главу, фрагмент voice и статус unformatted", async () => {
    const { author, chapter } = await seed(950_101);
    const asr = createFakeAsr(async () => {
      nowMs += 100;
      return { text: RAW_TRANSCRIPT, model: "fake-asr" };
    });
    const llm = quotaLlm(45);
    const { router } = buildHarness({ asr, llm });

    await router.handle(voiceEvent(profileOf(author)));

    expect(await chapterText(chapter.id)).toBe(
      `Первый абзац.\n\n${RAW_TRANSCRIPT}`,
    );
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]).toMatchObject({
      source: "voice",
      text: RAW_TRANSCRIPT,
      asr_model: "fake-asr",
    });
    expect(fragments[0]?.audio_file_id).not.toBeNull();

    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("unformatted");
    expect(Number(runs[0]?.asr_ms)).toBe(100);
    // llmMs фиксирует фактическое время неудачного вызова, а не null.
    expect(Number(runs[0]?.llm_ms)).toBe(45);
    expect(Number(runs[0]?.total_ms)).toBe(145);
    expect(await pendingRows(author.id)).toHaveLength(0);
    // Форматирование вызывалось для попытки, но его ответа нет: взяли ASR.
    expect(llm.formatted).toEqual([RAW_TRANSCRIPT]);

    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toBe(unformattedSavedText(chapter.title, RAW_TRANSCRIPT_WORDS));
    expect(reply).toContain("Квота Gemini на форматирование исчерпана");
    expect(reply).toContain("без форматирования");
    expect(reply).not.toContain(chapter.id);
    expect(reply).not.toContain(author.id);
    expect(reply).not.toContain(RAW_TRANSCRIPT);
    expect(keyboardOf()).toEqual([
      { text: OPEN_TMA_BUTTON, webAppUrl: TMA_URL },
    ]);

    // В логах только метаданные: без текста рукописи, расшифровки и тела ошибки.
    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(RAW_TRANSCRIPT);
    expect(logDump).not.toContain("Первый абзац");
    expect(logDump).toContain('"status":"unformatted"');
    expect(logDump).toContain('"reason":"quota-exhausted"');
  });

  it("handleVoice при квоте сохраняет сырой текст, а handleAudio — только ASR-текст без LLM", async () => {
    const { author, chapter } = await seed(950_110);
    const tmaTranscript = "аудио из TMA без формата";
    let asrCalls = 0;
    const asr = createFakeAsr(async () => {
      asrCalls += 1;
      return {
        text: asrCalls === 1 ? RAW_TRANSCRIPT : tmaTranscript,
        model: "fake-asr",
      };
    });
    const llm = quotaLlm(10);
    const { dictation } = buildHarness({ asr, llm });

    const voiceResult = await dictation.handleVoice(author, {
      fileId: "voice-services",
      durationSec: 30,
      mimeType: "audio/ogg",
      fileSizeBytes: 4,
    });
    expect(voiceResult).toMatchObject({
      kind: "saved",
      formatted: false,
      reason: "quota-exhausted",
      addedWords: RAW_TRANSCRIPT_WORDS,
    });

    const audioResult = await dictation.handleAudio(author, {
      data: new Uint8Array([1, 2, 3]),
      mimeType: "audio/webm",
      durationSec: 12,
      uploadMs: 5,
    });
    expect(audioResult.kind).toBe("recognized");
    if (audioResult.kind !== "recognized") {
      throw new Error("ожидался recognized");
    }
    expect(audioResult.text.rawText).toBe(tmaTranscript);
    expect(audioResult.text.state).toBe("unconfirmed");
    // LLM для голоса TMA не вызывался: вызов был только у голосового бота.
    expect(llm.formatted).toEqual([RAW_TRANSCRIPT]);

    // В главу попал только голос бота; голос TMA ждёт решения автора.
    expect(await chapterText(chapter.id)).toBe(
      `Первый абзац.\n\n${RAW_TRANSCRIPT}`,
    );
    expect((await fragmentsOf(chapter.id)).map((row) => row.source)).toEqual([
      "voice",
    ]);
    const texts = await app.database.pool.query<{ raw_text: string; state: string }>(
      "select raw_text, state from dictation_texts where owner_id = $1",
      [author.id],
    );
    expect(texts.rows).toEqual([
      { raw_text: tmaTranscript, state: "unconfirmed" },
    ]);
    expect((await runsOf(author.id)).map((row) => row.status)).toEqual([
      "unformatted",
      "recognized",
    ]);
  });

  it("текст: при квоте исходный текст без форматирования, фрагмент text и статус unformatted", async () => {
    const { author, chapter } = await seed(950_102);
    const llm = quotaLlm(30);
    const { dictation } = buildHarness({ llm });

    const result = await dictation.handleText(author, RAW_TEXT);

    expect(result).toMatchObject({
      kind: "saved",
      formatted: false,
      reason: "quota-exhausted",
      addedWords: RAW_TEXT_WORDS,
    });
    expect(await chapterText(chapter.id)).toBe(
      `Первый абзац.\n\n${RAW_TEXT.trim()}`,
    );
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toEqual([
      { source: "text", text: RAW_TEXT.trim(), asr_model: null, audio_file_id: null },
    ]);
    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("unformatted");
    expect(runs[0]?.asr_ms).toBeNull();
    expect(Number(runs[0]?.llm_ms)).toBe(30);
    expect(await pendingRows(author.id)).toHaveLength(0);
    // LLM получил исходный текст автора, а не обрезанный ответ модели.
    expect(llm.formatted).toEqual([RAW_TEXT]);
  });

  it("пустая после trim расшифровка ASR при квоте даёт empty-result и не меняет главу", async () => {
    const { author, chapter } = await seed(950_103);
    const asr = createFakeAsr(async () => {
      nowMs += 20;
      return { text: "  \n  ", model: "fake-asr" };
    });
    const llm = quotaLlm(15);
    const { router } = buildHarness({ asr, llm });

    await router.handle(voiceEvent(profileOf(author)));

    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    expect(await pendingRows(author.id)).toHaveLength(0);
    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("empty-result");
    expect(Number(runs[0]?.llm_ms)).toBe(15);
    expect(messaging.lastMessage()?.text).toBe(DICTATION_EMPTY);
  });

  it("нет активной главы: при квоте сырой текст уходит в pending с TTL и подсказкой TMA", async () => {
    const author = await createAuthor(app, 950_104);
    const asr = createFakeAsr(async () => ({
      text: RAW_TRANSCRIPT,
      model: "fake-asr",
    }));
    const llm = quotaLlm(20);
    const { router } = buildHarness({ asr, llm });

    await router.handle(voiceEvent(profileOf(author)));

    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe(RAW_TRANSCRIPT);
    expect(rows[0]?.consumed_at).toBeNull();
    expect(toTime(rows[0]?.expires_at ?? new Date(0)).toISOString()).toBe(
      new Date(BASE_TIME.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );
    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("unformatted");
    expect(Number(runs[0]?.llm_ms)).toBe(20);
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(
      unformattedPendingText(RAW_TRANSCRIPT_WORDS, TTL_MINUTES),
    );
    expect(reply).toContain(PENDING_OPEN_TMA);
    expect(reply).toContain("Откройте мини-приложение");
    expect(reply).not.toContain(author.id);
    expect(keyboardOf()).toEqual([
      { text: OPEN_TMA_BUTTON, webAppUrl: TMA_URL },
    ]);
    expect((await app.books.listBooks(author.id)).books).toEqual([]);
  });

  it("глава удалена до дописывания: при квоте сырой текст сохраняется в pending", async () => {
    const { author, chapter } = await seed(950_105, "Исходный текст.");
    const removedChapter = new NotFoundError("chapter", chapter.id);
    const missingChapters: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw removedChapter;
      },
    };
    const llm = quotaLlm(25);
    const { dictation } = buildHarness({
      services: { ...app, chapters: missingChapters },
      llm,
    });

    const result = await dictation.handleText(author, "Текст удалённой главы.");

    expect(result).toMatchObject({
      kind: "pending-saved",
      formatted: false,
      reason: "quota-exhausted",
    });
    const rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe("Текст удалённой главы.");
    expect(await chapterText(chapter.id)).toBe("Исходный текст.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    expect((await runsOf(author.id))[0]?.status).toBe("unformatted");
  });

  it("глава занята (CAS): при квоте pending, повтор дописывается с новым TTL и применяется один раз", async () => {
    const { author, chapter } = await seed(950_106, "Исходный текст.");
    const busyChapters: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw new ChapterBusyError();
      },
    };
    const asr = createFakeAsr(async () => ({
      text: RAW_TRANSCRIPT,
      model: "fake-asr",
    }));
    const llm = quotaLlm(35);
    const { router } = buildHarness({
      services: { ...app, chapters: busyChapters },
      asr,
      llm,
    });

    await router.handle(voiceEvent(profileOf(author)));
    expect(await chapterText(chapter.id)).toBe("Исходный текст.");
    expect((await runsOf(author.id))[0]?.status).toBe("unformatted");
    let rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe(RAW_TRANSCRIPT);
    expect(messaging.lastMessage()?.text).toContain(
      unformattedPendingText(RAW_TRANSCRIPT_WORDS, TTL_MINUTES),
    );
    expect(messaging.lastMessage()?.text).toContain(PENDING_OPEN_TMA);

    // Вторая диктовка до выбора главы: одна запись, текст дописан, TTL продлён.
    nowDate = new Date(BASE_TIME.getTime() + 10 * 60_000);
    await router.handle(voiceEvent(profileOf(author)));
    rows = await pendingRows(author.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe(`${RAW_TRANSCRIPT}\n\n${RAW_TRANSCRIPT}`);
    expect(toTime(rows[0]?.expires_at ?? new Date(0)).toISOString()).toBe(
      new Date(nowDate.getTime() + TTL_MINUTES * 60_000).toISOString(),
    );
    expect((await runsOf(author.id)).map((row) => row.status)).toEqual([
      "unformatted",
      "unformatted",
    ]);
    expect(await chapterText(chapter.id)).toBe("Исходный текст.");

    // Применение к выбранной главе: текст ровно один раз, повтор — none.
    const applier = buildHarness({ llm }).dictation;
    const applied = await applier.applyPending(author.id, chapter.id);
    expect(applied.kind).toBe("applied");
    const expected = `Исходный текст.\n\n${RAW_TRANSCRIPT}\n\n${RAW_TRANSCRIPT}`;
    expect(await chapterText(chapter.id)).toBe(expected);
    expect(await fragmentsOf(chapter.id)).toHaveLength(1);
    expect(await applier.applyPending(author.id, chapter.id)).toEqual({
      kind: "none",
    });
    expect(await chapterText(chapter.id)).toBe(expected);
    expect(await fragmentsOf(chapter.id)).toHaveLength(1);
  });

  it("другие ошибки LLM по-прежнему дают llm-failed, не меняют главу и не пишут pending", async () => {
    const { author, chapter } = await seed(950_107);
    const asr = createFakeAsr(async () => ({
      text: RAW_TRANSCRIPT,
      model: "fake-asr",
    }));
    const llm = createFakeLlm(async () => {
      nowMs += 60;
      throw new PlanningError("timeout");
    });
    const { router, dictation } = buildHarness({ asr, llm });

    await router.handle(voiceEvent(profileOf(author)));

    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    expect(await pendingRows(author.id)).toHaveLength(0);
    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("llm-error");
    expect(Number(runs[0]?.llm_ms)).toBe(60);
    expect(messaging.lastMessage()?.text).toBe(FORMATTING_FAILED);

    const textResult = await dictation.handleText(author, "Текст без квоты.");
    expect(textResult).toEqual({ kind: "llm-failed" });
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await pendingRows(author.id)).toHaveLength(0);
    expect((await runsOf(author.id)).map((row) => row.status)).toEqual([
      "llm-error",
      "llm-error",
    ]);
  });

  it("изоляция авторов: квота одного не трогает чужую главу и чужой pending", async () => {
    const alice = await seed(950_108, "Текст Алисы.");
    const bobAuthor = await createAuthor(app, 950_109);
    const llm = quotaLlm(10);
    const { dictation } = buildHarness({ llm });

    const bobResult = await dictation.handleText(bobAuthor, "Текст Боба без главы.");
    expect(bobResult).toMatchObject({
      kind: "pending-saved",
      formatted: false,
      reason: "quota-exhausted",
    });
    expect(await chapterText(alice.chapter.id)).toBe("Текст Алисы.");
    expect(await pendingRows(alice.author.id)).toHaveLength(0);
    expect((await pendingRows(bobAuthor.id)).map((row) => row.text)).toEqual([
      "Текст Боба без главы.",
    ]);

    // Чужую главу применить нельзя: 404-домен, текст и pending целы.
    await expect(
      dictation.applyPending(bobAuthor.id, alice.chapter.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await chapterText(alice.chapter.id)).toBe("Текст Алисы.");
    expect((await pendingRows(bobAuthor.id))[0]?.consumed_at).toBeNull();

    // Диктовка Алисы попадает только в её главу и не трогает pending Боба.
    const aliceResult = await dictation.handleText(
      alice.author,
      "Текст Алисы без форматирования.",
    );
    expect(aliceResult).toMatchObject({ kind: "saved", formatted: false });
    expect(await chapterText(alice.chapter.id)).toBe(
      "Текст Алисы.\n\nТекст Алисы без форматирования.",
    );
    expect((await pendingRows(bobAuthor.id)).map((row) => row.text)).toEqual([
      "Текст Боба без главы.",
    ]);
    expect(await pendingRows(alice.author.id)).toHaveLength(0);
  });
});

describe("отчёт latency при статусе unformatted (T-034)", () => {
  it("unformatted не считается ok и выводится отдельно в отчёте и npm run latency", async () => {
    const rows = [
      {
        status: "ok",
        download_ms: null,
        asr_ms: 100,
        llm_ms: 50,
        total_ms: 150,
      },
      {
        status: "unformatted",
        download_ms: null,
        asr_ms: 100,
        llm_ms: 40,
        total_ms: 140,
      },
    ];
    const summary = summarizeLatency(rows.map((row) => latencySampleFromRow(row)));
    expect(summary.records).toBe(2);
    expect(summary.ok).toBe(1);
    expect(summary.failures).toEqual({ unformatted: 1 });
    const report = formatLatencyReport(summary);
    expect(report).toContain("Записей: 2, успешных: 1, неуспешных: 1");
    expect(report).toContain("Неуспешные по статусам: unformatted: 1");

    const directory = await mkdtemp(join(tmpdir(), "sofia-latency-quota-"));
    try {
      const fixture = join(directory, "runs.json");
      await writeFile(fixture, JSON.stringify(rows), "utf8");
      const result = await runNpmScript("latency", ["--fixture", fixture]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Записей: 2, успешных: 1, неуспешных: 1");
      expect(result.stdout).toContain("Неуспешные по статусам: unformatted: 1");
      expect(result.stdout).not.toContain("llm-error");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 40_000);
});
