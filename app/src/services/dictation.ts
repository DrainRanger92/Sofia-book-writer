/**
 * Сквозной сценарий диктовки (specs/002-mvp/plan.md §5.2–§5.4, T-009, T-019;
 * голос TMA — specs/007-dictation-drafts/plan.md §6.1).
 *
 * Голосовое бота: приём (лимит 10 минут, TTL аудио) → ASR → LLM-форматирование.
 * Загрузка TMA: приём тела (те же лимиты и TTL) → ASR → сохранение
 * распознанного текста в `dictation_texts` как `unconfirmed` с фиксацией
 * активной книги/главы на момент диктовки. LLM для голоса TMA не вызывается,
 * глава, фрагменты и `pending_dictations` не меняются: автор сам решает, что
 * делать с текстом (007/T-005).
 * Текст: приём → LLM-нормализация. Результат дописывается в конец активной
 * главы активной книги владельца, создаётся фрагмент (`voice`/`text`) и строка
 * метрик в `dictation_runs`.
 *
 * Если активной книги или главы нет, отформатированный текст не теряется:
 * он сохраняется в `pending_dictations` с TTL и применяется к главе, которую
 * автор выберет. Вторая диктовка до выбора дописывается к ожидающей записи и
 * продлевает TTL. Применение атомарно помечает запись `consumed_at`, поэтому
 * повторное нажатие кнопки не добавляет текст дважды; истёкшая расшифровка
 * не применяется, закрывается и больше не вызывает повторных уведомлений.
 * Если запись в главу не удалась, отметка снимается и текст остаётся ждать
 * выбора (транзакции в MVP нет, поэтому используется компенсация).
 *
 * Инварианты:
 * - на автора — одна обрабатываемая диктовка: повторное сообщение получает
 *   «дождитесь окончания» и не создаёт данных. Блокировка живёт в памяти
 *   процесса (MVP — один процесс бота), поэтому текст не перемешивается;
 *   блокировка держится только на время ASR/текстовой диктовки, поэтому
 *   не подтверждённый текст и фоновое форматирование не мешают новой диктовке;
 * - активная глава и отложенный текст определяются только по `authorId` из
 *   update: чужая книга текст не принимает;
 * - ошибка ASR/LLM не меняет главу и фрагменты, но фиксируется статусом в
 *   `dictation_runs`; исключение — исчерпание дневной квоты LLM
 *   (`PlanningError("quota-exhausted")`): сырая расшифровка ASR или исходный
 *   текст сохраняются без форматирования в активную главу или в
 *   `pending_dictations` со статусом `unformatted` (голос TMA LLM не вызывает
 *   вовсе, поэтому квоты не касается);
 * - в логи идут только метрики и статусы: ни текста рукописи, ни расшифровки,
 *   ни аудио.
 */
import type { AudioFile } from "../domain/audio.js";
import {
  appendFragment,
  fragmentWordCount,
  isPendingExpired,
  type DictationStatus,
  type FragmentSource,
  type PendingDictation,
} from "../domain/dictation.js";
import {
  EmptyDictationTextError,
  type DictationText,
} from "../domain/dictation-texts.js";
import {
  ChapterBusyError,
  NotFoundError,
  PlanningError,
} from "../domain/errors.js";
import type { Author, Chapter, IncomingVoice } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { AsrPort } from "../ports/asr.js";
import type { LlmPort } from "../ports/llm.js";
import type {
  DictationRunRepository,
  FragmentRepository,
  PendingDictationRepository,
} from "../ports/repositories.js";
import type { AudioUnavailableReason, AudioService } from "./audio.js";
import type { ChapterService } from "./chapters.js";
import type { DictationTextService } from "./dictation-texts.js";
import type {
  AudioUploadInput,
  AudioUploadResult,
  IntakeService,
  VoiceIntakeResult,
} from "./intake.js";

/** Отказ входного слоя: лимит, отсутствующий файл, ошибка скачивания. */
export type VoiceIntakeRejection = Exclude<
  VoiceIntakeResult,
  { kind: "voice-saved" }
>;

/** Отказ приёма загрузки TMA: лимит, MIME, пустое тело, ошибка записи. */
export type AudioIntakeRejection = Exclude<
  AudioUploadResult,
  { kind: "audio-saved" }
>;

/**
 * Признак деградации форматирования: `formatted: false` с причиной
 * `quota-exhausted` означает, что текст сохранён сырым из-за исчерпания
 * дневной квоты Gemini. Обычный результат — `formatted: true`.
 */
export type DictationFormatting =
  | { formatted: true }
  | { formatted: false; reason: "quota-exhausted" };

/**
 * Результат диктовки для UI. Ошибки распознавания/форматирования — явные
 * варианты, а не исключения: глава в них уже не меняется, автору нужен
 * понятный русский текст. Исключение — исчерпанная квота форматирования:
 * текст сохраняется как обычно, но с признаком деградации `formatted: false`.
 *
 * У `saved` есть сама обновлённая глава: HTTP API отдаёт её текст и объём
 * одним ответом, без второго запроса (T-010).
 */
/** Целевая книга и глава распознанного текста для ответа `recognized`. */
export interface RecognizedTextTarget {
  bookId: string;
  bookTitle: string;
  chapterId: string;
  chapterTitle: string;
}

export type DictationResult =
  | ({
      kind: "saved";
      chapter: Chapter;
      chapterTitle: string;
      addedWords: number;
    } & DictationFormatting)
  | ({
      kind: "pending-saved";
      savedWords: number;
      /** Когда отложенный текст перестанет применяться. */
      expiresAt: Date;
      /** TTL в минутах: UI показывает, сколько текст ждёт выбора. */
      ttlMinutes: number;
    } & DictationFormatting)
  | {
      /** Голос TMA: только ASR, текст сохранён в `dictation_texts`. */
      kind: "recognized";
      text: DictationText;
      /** Активная глава на момент диктовки; `null` — активной не было. */
      target: RecognizedTextTarget | null;
    }
  | { kind: "busy" }
  | { kind: "asr-failed"; ttlHours: number }
  /** Аудио уже недоступно по TTL или помечено удалённым: ASR не вызывался. */
  | { kind: "audio-unavailable"; reason: AudioUnavailableReason }
  | { kind: "llm-failed" }
  | { kind: "empty-result" }
  | { kind: "text-empty" }
  | { kind: "voice-rejected"; reason: VoiceIntakeRejection }
  | { kind: "audio-rejected"; reason: AudioIntakeRejection };

/** Состояние отложенной расшифровки автора для выбора книги и главы. */
export type PendingState =
  | { kind: "none" }
  | { kind: "active"; expiresAt: Date }
  | { kind: "expired"; expiresAt: Date };

/**
 * Итог применения отложенного текста к выбранной главе. `none` — применять
 * нечего (уже применено или не было); `expired` — текст просрочен и глава не
 * изменилась.
 */
export type ApplyPendingResult =
  | {
      kind: "applied";
      chapter: Chapter;
      chapterTitle: string;
      addedWords: number;
    }
  | { kind: "expired"; expiresAt: Date }
  | { kind: "none" };

export interface DictationServiceDeps {
  /** Приём голоса и текста: лимиты, скачивание, запись аудио с TTL. */
  intake: IntakeService;
  /** Единственная точка доступа к аудио для ASR: проверяет TTL и `deleted_at`. */
  audio: AudioService;
  asr: AsrPort;
  llm: LlmPort;
  chapters: ChapterService;
  /** Не подтверждённые голосовые тексты TMA: голос сохраняется только сюда. */
  dictationTexts: DictationTextService;
  fragments: FragmentRepository;
  runs: DictationRunRepository;
  /** Отложенные расшифровки: сохранение, чтение и атомарное применение. */
  pending: PendingDictationRepository;
  /** TTL отложенной расшифровки в минутах (`PENDING_TTL_MINUTES`). */
  pendingTtlMinutes: number;
  /**
   * Общий набор авторов с обрабатываемой диктовкой. Бот и HTTP API в одном
   * процессе делят его, поэтому «одна диктовка на автора» действует и между
   * каналами; без инъекции создаётся свой набор.
   */
  inFlight?: Set<string>;
  logger: Logger;
  /** Монотонные миллисекунды для метрик; в тестах — управляемые. */
  clockMs?: () => number;
  /** Настенные часы для TTL отложенной расшифровки; в тестах — фейковые. */
  now?: () => Date;
}

export interface DictationService {
  /** Голосовое: ASR → форматирование → активная глава или pending. */
  handleVoice(author: Author, voice: IncomingVoice): Promise<DictationResult>;
  /**
   * Загрузка из TMA (007/T-005): приём → ASR → сохранение распознанного текста
   * в `dictation_texts` как `unconfirmed`. LLM, глава, фрагменты и
   * `pending_dictations` не меняются; при повторном запросе с тем же
   * `Idempotency-Key` создаётся один текст.
   */
  handleAudio(author: Author, upload: AudioUploadInput): Promise<DictationResult>;
  /** Текст: нормализация → активная глава или pending. */
  handleText(author: Author, text: string): Promise<DictationResult>;
  /** Есть ли у автора отложенный текст и не истёк ли он. */
  getPendingState(authorId: string): Promise<PendingState>;
  /**
   * Применяет отложенный текст к главе владельца ровно один раз. Чужая глава
   * даёт `NotFoundError` (её не должно быть: роутер проверяет принадлежность
   * до вызова), повторный выбор — `none`.
   */
  applyPending(authorId: string, chapterId: string): Promise<ApplyPendingResult>;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

/** Исчерпана ли дневная квота LLM: только этот сбой даёт сырой текст. */
function isQuotaExhausted(error: unknown): boolean {
  return error instanceof PlanningError && error.reason === "quota-exhausted";
}

const FORMATTED_OK: DictationFormatting = { formatted: true };
const QUOTA_DEGRADED: DictationFormatting = {
  formatted: false,
  reason: "quota-exhausted",
};

/** Метрика шага в целых миллисекундах; отрицательные значения — сбой часов. */
function elapsed(clock: () => number, startedAt: number): number {
  return Math.max(0, Math.round(clock() - startedAt));
}

export function createDictationService(deps: DictationServiceDeps): DictationService {
  const {
    intake,
    audio,
    asr,
    llm,
    chapters,
    dictationTexts,
    fragments,
    runs,
    pending,
    logger,
  } = deps;
  const clock = deps.clockMs ?? (() => Date.now());
  const now = deps.now ?? (() => new Date());
  const ttlMinutes = deps.pendingTtlMinutes;

  /**
   * Авторы с обрабатываемой диктовкой. Второе сообщение не ждёт в очереди, а
   * получает «дождитесь окончания»: так текст двух диктовок не перемешивается,
   * даже если первая ещё в ASR. Набор может быть общим для бота и TMA.
   */
  const inFlight = deps.inFlight ?? new Set<string>();

  async function runExclusive<T>(
    authorId: string,
    busy: T,
    work: () => Promise<T>,
  ): Promise<T> {
    if (inFlight.has(authorId)) {
      return busy;
    }
    inFlight.add(authorId);
    try {
      return await work();
    } finally {
      inFlight.delete(authorId);
    }
  }

  /**
   * Метрики — вспомогательные данные: сбой их записи не отменяет уже
   * добавленный в главу текст и не подменяет ответ автору.
   */
  async function recordRun(
    authorId: string,
    input: {
      audioFileId: string | null;
      downloadMs: number | null;
      asrMs: number | null;
      llmMs: number | null;
      totalMs: number;
      status: DictationStatus;
    },
  ): Promise<void> {
    try {
      await runs.create(authorId, input);
    } catch (error) {
      logger.error("не удалось записать метрики диктовки", {
        status: input.status,
        reason: errorName(error),
      });
    }
  }

  /** Пустой результат форматирования: в главу и pending добавлять нечего. */
  async function recordEmptyResult(input: {
    authorId: string;
    source: FragmentSource;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
  }): Promise<DictationResult> {
    const totalMs = elapsed(clock, input.startedAt);
    await recordRun(input.authorId, {
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
      status: "empty-result",
    });
    logger.warn("диктовка: пустой результат", {
      status: "empty-result",
      source: input.source,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
    });
    return { kind: "empty-result" };
  }

  /**
   * Сохраняет текст в `pending_dictations`, когда добавлять его некуда. TTL
   * считается от текущих настенных часов, а не от `now()` БД: это позволяет
   * проверять истечение фейковыми часами.
   *
   * `reason` различает «нет активной главы» и «глава меняется слишком часто»
   * (исчерпан CAS-повтор дописывания): в обоих случаях текст не теряется и
   * сохраняется одинаково. Обычный текст пишется со статусом
   * `no-active-chapter`, а сырой текст при исчерпанной квоте форматирования —
   * `unformatted`, чтобы деградация была видна в метриках.
   */
  async function savePending(input: {
    authorId: string;
    addition: string;
    source: FragmentSource;
    formatting: DictationFormatting;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
    reason?: "no-active-chapter" | "chapter-busy";
  }): Promise<DictationResult> {
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + ttlMinutes * 60_000);
    const existing = await pending.findLatestUnconsumed(input.authorId);
    let saved: PendingDictation;
    let merged = false;

    if (existing !== null && !isPendingExpired(existing, createdAt)) {
      // Явная политика для второй диктовки без выбора: не создавать вторую
      // запись, которую позже можно применить к другой главе, а дописать текст
      // к ожидающей и продлить TTL.
      const updated = await pending.appendText(
        input.authorId,
        existing.id,
        appendFragment(existing.text, input.addition),
        expiresAt,
      );
      if (updated !== null) {
        saved = updated;
        merged = true;
      } else {
        saved = await pending.create(input.authorId, {
          text: input.addition,
          createdAt,
          expiresAt,
        });
      }
    } else {
      if (existing !== null) {
        // Просроченный текст больше не ждёт выбора: закрываем его, чтобы
        // уведомление об истечении не повторялось.
        try {
          await pending.deleteExpired(input.authorId, createdAt);
        } catch (error) {
          logger.warn("не удалось закрыть просроченную расшифровку", {
            status: "pending-cleanup-failed",
            reason: errorName(error),
          });
        }
      }
      saved = await pending.create(input.authorId, {
        text: input.addition,
        createdAt,
        expiresAt,
      });
    }

    const savedWords = fragmentWordCount(saved.text);
    const totalMs = elapsed(clock, input.startedAt);
    const reason = input.reason ?? "no-active-chapter";
    const status: DictationStatus = input.formatting.formatted
      ? "no-active-chapter"
      : "unformatted";
    await recordRun(input.authorId, {
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
      status,
    });
    logger.info(
      reason === "chapter-busy"
        ? "диктовка отложена: глава меняется слишком часто"
        : "диктовка отложена: активная глава не выбрана",
      {
        status,
        reason,
        source: input.source,
        savedWords,
        pendingId: saved.id,
        merged,
        ttlMinutes,
        downloadMs: input.downloadMs,
        totalMs,
      },
    );
    return {
      kind: "pending-saved",
      savedWords,
      expiresAt: saved.expiresAt,
      ttlMinutes,
      ...input.formatting,
    };
  }

  /**
   * Дописывает текст в конец главы, пишет фрагмент и метрики. Вызывается только
   * после успешных шагов: ошибки ASR/LLM сюда не попадают, поэтому глава при
   * них не меняется. При исчерпанной квоте форматирования текст остаётся
   * сырым, а прогон получает статус `unformatted`.
   */
  async function appendToChapter(input: {
    authorId: string;
    chapter: Chapter;
    text: string;
    formatting: DictationFormatting;
    source: FragmentSource;
    asrModel: string | null;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
  }): Promise<DictationResult> {
    const addition = input.text.trim();
    let chapter: Chapter;
    try {
      chapter = await chapters.appendToChapter(
        input.authorId,
        input.chapter.id,
        addition,
      );
    } catch (error) {
      // Главу удалили или сменили, пока шли ASR/LLM, либо её текст меняется
      // непрерывно (исчерпан CAS-повтор): текст не теряется в чужой главе и не
      // пропадает из-за гонки, а сохраняется как отложенный — автор выберет
      // главу заново и применит его.
      if (error instanceof NotFoundError || error instanceof ChapterBusyError) {
        return savePending({
          authorId: input.authorId,
          addition,
          source: input.source,
          formatting: input.formatting,
          audioFileId: input.audioFileId,
          downloadMs: input.downloadMs,
          asrMs: input.asrMs,
          llmMs: input.llmMs,
          startedAt: input.startedAt,
          reason: error instanceof ChapterBusyError ? "chapter-busy" : "no-active-chapter",
        });
      }
      throw error;
    }

    // Сначала канонический текст главы, потом журнал: `chapters.text` —
    // источник истины, `fragments` — append-only история источников.
    const fragment = await fragments.create(input.authorId, {
      chapterId: chapter.id,
      source: input.source,
      text: addition,
      asrModel: input.asrModel,
      audioFileId: input.audioFileId,
    });
    if (fragment === null) {
      throw new Error("глава исчезла при записи фрагмента");
    }

    const addedWords = fragmentWordCount(addition);
    const totalMs = elapsed(clock, input.startedAt);
    const status: DictationStatus = input.formatting.formatted ? "ok" : "unformatted";
    await recordRun(input.authorId, {
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
      status,
    });
    logger.info("диктовка добавлена в главу", {
      status,
      source: input.source,
      addedWords,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
    });
    return {
      kind: "saved",
      chapter,
      chapterTitle: chapter.title,
      addedWords,
      ...input.formatting,
    };
  }

  /**
   * Общий финал голоса и текста: пустой результат отсекается, активная глава
   * определяется по `authorId`, а при её отсутствии текст уходит в pending.
   */
  async function finishText(input: {
    authorId: string;
    text: string;
    formatting: DictationFormatting;
    source: FragmentSource;
    asrModel: string | null;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
  }): Promise<DictationResult> {
    const addition = input.text.trim();
    if (addition === "") {
      return recordEmptyResult({
        authorId: input.authorId,
        source: input.source,
        audioFileId: input.audioFileId,
        downloadMs: input.downloadMs,
        asrMs: input.asrMs,
        llmMs: input.llmMs,
        startedAt: input.startedAt,
      });
    }

    const chapter = await chapters.getActiveChapter(input.authorId);
    if (chapter === null) {
      return savePending({
        authorId: input.authorId,
        addition,
        source: input.source,
        formatting: input.formatting,
        audioFileId: input.audioFileId,
        downloadMs: input.downloadMs,
        asrMs: input.asrMs,
        llmMs: input.llmMs,
        startedAt: input.startedAt,
      });
    }

    return appendToChapter({
      authorId: input.authorId,
      chapter,
      text: addition,
      formatting: input.formatting,
      source: input.source,
      asrModel: input.asrModel,
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      startedAt: input.startedAt,
    });
  }

  /**
   * Общий конвейер аудио: слой доступности (TTL/`deleted_at`) → ASR → LLM →
   * активная глава или pending. Голосовое бота и загрузка TMA отличаются только
   * входом (скачивание из Telegram против сырого тела), поэтому после
   * сохранения файла идут одним путём — с тем же ASR/LLM и теми же метриками.
   */
  async function runAudioPipeline(input: {
    authorId: string;
    audioFile: AudioFile;
    data: Uint8Array;
    ttlHours: number;
    downloadMs: number;
    startedAt: number;
  }): Promise<DictationResult> {
    const { authorId, audioFile, data, ttlHours, downloadMs, startedAt } = input;
    // Даже свежесохранённое аудио проходит слой доступности: истёкшая или
    // помеченная удалённой запись не уходит в ASR (T-006/T-007).
    const lookup = await audio.getForTranscription(authorId, audioFile.id);
    if (lookup.kind === "unavailable") {
      const totalMs = elapsed(clock, startedAt);
      await recordRun(authorId, {
        audioFileId: audioFile.id,
        downloadMs,
        asrMs: null,
        llmMs: null,
        totalMs,
        status: "asr-error",
      });
      logger.warn("диктовка: аудио недоступно для ASR", {
        status: "audio-unavailable",
        reason: lookup.reason,
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
        downloadMs,
        totalMs,
      });
      return { kind: "audio-unavailable", reason: lookup.reason };
    }

    const asrStartedAt = clock();
    let transcript;
    try {
      transcript = await asr.transcribe({
        data,
        mimeType: audioFile.mimeType ?? "audio/ogg",
        durationSec: audioFile.durationSec,
      });
    } catch (error) {
      const asrMs = elapsed(clock, asrStartedAt);
      const totalMs = elapsed(clock, startedAt);
      await recordRun(authorId, {
        audioFileId: audioFile.id,
        downloadMs,
        asrMs,
        llmMs: null,
        totalMs,
        status: "asr-error",
      });
      logger.warn("диктовка: ASR не удался", {
        status: "asr-error",
        reason: errorName(error),
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
        downloadMs,
        asrMs,
        totalMs,
      });
      return { kind: "asr-failed", ttlHours };
    }
    const asrMs = elapsed(clock, asrStartedAt);

    const llmStartedAt = clock();
    let formatted: string = transcript.text;
    let formatting: DictationFormatting = FORMATTED_OK;
    let llmMs = 0;
    try {
      formatted = await llm.formatTranscript(transcript.text);
      llmMs = elapsed(clock, llmStartedAt);
    } catch (error) {
      llmMs = elapsed(clock, llmStartedAt);
      if (isQuotaExhausted(error)) {
        // Квота на форматирование исчерпана: не повторяем запрос и сохраняем
        // именно расшифровку ASR, а не пустую строку или тело ошибки.
        formatting = QUOTA_DEGRADED;
        logger.warn("диктовка: квота форматирования исчерпана, сохраняю расшифровку без форматирования", {
          status: "unformatted",
          reason: "quota-exhausted",
          source: "voice",
          downloadMs,
          asrMs,
          llmMs,
          totalMs: elapsed(clock, startedAt),
        });
      } else {
        const totalMs = elapsed(clock, startedAt);
        await recordRun(authorId, {
          audioFileId: audioFile.id,
          downloadMs,
          asrMs,
          llmMs,
          totalMs,
          status: "llm-error",
        });
        logger.warn("диктовка: форматирование не удалось", {
          status: "llm-error",
          reason: errorName(error),
          downloadMs,
          asrMs,
          llmMs,
          totalMs,
        });
        return { kind: "llm-failed" };
      }
    }

    return finishText({
      authorId,
      text: formatted,
      formatting,
      source: "voice",
      asrModel: transcript.model,
      audioFileId: audioFile.id,
      downloadMs,
      asrMs,
      llmMs,
      startedAt,
    });
  }

  /** Целевая глава записи `dictation_texts` с названиями для DTO деталей. */
  async function resolveRecognizedTarget(
    authorId: string,
    text: DictationText,
  ): Promise<RecognizedTextTarget | null> {
    const chapterId = text.targetChapterId;
    if (chapterId === null) {
      return null;
    }
    try {
      const context = await chapters.getChapterContext(authorId, chapterId);
      return {
        bookId: context.book.id,
        bookTitle: context.book.title,
        chapterId: context.chapter.id,
        chapterTitle: context.chapter.title,
      };
    } catch (error) {
      // Главу удалили между созданием текста и чтением цели: текст остаётся
      // не подтверждённым без цели, подтверждение сохранит его черновиком.
      if (error instanceof NotFoundError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Голос TMA (007/T-005): слой доступности аудио → ASR → `dictation_texts`
   * как `unconfirmed`. LLM не вызывается, глава, фрагменты и
   * `pending_dictations` не меняются; метрика прогона — статус `recognized`.
   */
  async function runRecognitionPipeline(input: {
    authorId: string;
    audioFile: AudioFile;
    data: Uint8Array;
    ttlHours: number;
    downloadMs: number;
    startedAt: number;
  }): Promise<DictationResult> {
    const { authorId, audioFile, data, ttlHours, downloadMs, startedAt } = input;
    const lookup = await audio.getForTranscription(authorId, audioFile.id);
    if (lookup.kind === "unavailable") {
      const totalMs = elapsed(clock, startedAt);
      await recordRun(authorId, {
        audioFileId: audioFile.id,
        downloadMs,
        asrMs: null,
        llmMs: null,
        totalMs,
        status: "asr-error",
      });
      logger.warn("диктовка: аудио недоступно для ASR", {
        status: "audio-unavailable",
        reason: lookup.reason,
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
        downloadMs,
        totalMs,
      });
      return { kind: "audio-unavailable", reason: lookup.reason };
    }

    const asrStartedAt = clock();
    let transcript;
    try {
      transcript = await asr.transcribe({
        data,
        mimeType: audioFile.mimeType ?? "audio/ogg",
        durationSec: audioFile.durationSec,
      });
    } catch (error) {
      const asrMs = elapsed(clock, asrStartedAt);
      const totalMs = elapsed(clock, startedAt);
      await recordRun(authorId, {
        audioFileId: audioFile.id,
        downloadMs,
        asrMs,
        llmMs: null,
        totalMs,
        status: "asr-error",
      });
      logger.warn("диктовка: ASR не удался", {
        status: "asr-error",
        reason: errorName(error),
        source: "tma-audio",
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
        downloadMs,
        asrMs,
        totalMs,
      });
      return { kind: "asr-failed", ttlHours };
    }
    const asrMs = elapsed(clock, asrStartedAt);

    if (transcript.text.trim() === "") {
      return recordEmptyResult({
        authorId,
        source: "voice",
        audioFileId: audioFile.id,
        downloadMs,
        asrMs,
        llmMs: null,
        startedAt,
      });
    }

    let text: DictationText;
    try {
      text = await dictationTexts.createFromAsr(authorId, transcript.text);
    } catch (error) {
      if (error instanceof EmptyDictationTextError) {
        return recordEmptyResult({
          authorId,
          source: "voice",
          audioFileId: audioFile.id,
          downloadMs,
          asrMs,
          llmMs: null,
          startedAt,
        });
      }
      throw error;
    }

    const target = await resolveRecognizedTarget(authorId, text);
    const totalMs = elapsed(clock, startedAt);
    await recordRun(authorId, {
      audioFileId: audioFile.id,
      downloadMs,
      asrMs,
      llmMs: null,
      totalMs,
      status: "recognized",
    });
    logger.info("диктовка распознана: текст ожидает решения автора", {
      status: "recognized",
      source: "tma-audio",
      textId: text.id,
      chars: text.rawText.length,
      downloadMs,
      asrMs,
      totalMs,
    });
    return { kind: "recognized", text, target };
  }

  async function handleVoice(
    author: Author,
    voice: IncomingVoice,
  ): Promise<DictationResult> {
    return runExclusive<DictationResult>(author.id, { kind: "busy" }, async () => {
      const startedAt = clock();
      const received = await intake.handleVoice(author, voice);
      if (received.kind !== "voice-saved") {
        return { kind: "voice-rejected", reason: received };
      }

      return runAudioPipeline({
        authorId: author.id,
        audioFile: received.audioFile,
        data: received.data,
        ttlHours: received.ttlHours,
        downloadMs: received.downloadMs,
        startedAt,
      });
    });
  }

  /**
   * Загрузка из TMA (007/T-005): приём тела с лимитами и TTL → ASR → запись
   * `dictation_texts` как `unconfirmed`. Блокировка «одна диктовка на автора»
   * снимается сразу после сохранения текста, поэтому новая диктовка не ждёт
   * решения автора и фонового форматирования.
   */
  async function handleAudio(
    author: Author,
    upload: AudioUploadInput,
  ): Promise<DictationResult> {
    return runExclusive<DictationResult>(author.id, { kind: "busy" }, async () => {
      const startedAt = clock();
      const received = await intake.handleAudioUpload(author, upload);
      if (received.kind !== "audio-saved") {
        return { kind: "audio-rejected", reason: received };
      }

      return runRecognitionPipeline({
        authorId: author.id,
        audioFile: received.audioFile,
        data: received.data,
        ttlHours: received.ttlHours,
        downloadMs: received.downloadMs,
        startedAt,
      });
    });
  }


  async function handleText(author: Author, text: string): Promise<DictationResult> {
    return runExclusive<DictationResult>(author.id, { kind: "busy" }, async () => {
      const startedAt = clock();
      const received = await intake.handleText(author, text);
      if (received.kind === "text-empty") {
        return { kind: "text-empty" };
      }

      const llmStartedAt = clock();
      let formatted: string = text;
      let formatting: DictationFormatting = FORMATTED_OK;
      let llmMs = 0;
      try {
        formatted = await llm.formatTranscript(text);
        llmMs = elapsed(clock, llmStartedAt);
      } catch (error) {
        llmMs = elapsed(clock, llmStartedAt);
        if (isQuotaExhausted(error)) {
          // Квота исчерпана: сохраняем исходный текст без форматирования.
          formatting = QUOTA_DEGRADED;
          logger.warn("диктовка: квота форматирования исчерпана, сохраняю текст без форматирования", {
            status: "unformatted",
            reason: "quota-exhausted",
            source: "text",
            llmMs,
            totalMs: elapsed(clock, startedAt),
          });
        } else {
          const totalMs = elapsed(clock, startedAt);
          await recordRun(author.id, {
            audioFileId: null,
            downloadMs: null,
            asrMs: null,
            llmMs,
            totalMs,
            status: "llm-error",
          });
          logger.warn("диктовка: форматирование не удалось", {
            status: "llm-error",
            reason: errorName(error),
            source: "text",
            llmMs,
            totalMs,
          });
          return { kind: "llm-failed" };
        }
      }

      return finishText({
        authorId: author.id,
        text: formatted,
        formatting,
        source: "text",
        asrModel: null,
        audioFileId: null,
        downloadMs: null,
        asrMs: null,
        llmMs,
        startedAt,
      });
    });
  }

  async function getPendingState(authorId: string): Promise<PendingState> {
    const latest = await pending.findLatestUnconsumed(authorId);
    if (latest === null) {
      return { kind: "none" };
    }
    const current = now();
    if (!isPendingExpired(latest, current)) {
      return { kind: "active", expiresAt: latest.expiresAt };
    }
    // Сообщаем об истечении один раз: запись закрывается, и следующее
    // переключение книги или выбор главы уже не повторяет PENDING_EXPIRED.
    try {
      await pending.deleteExpired(authorId, current);
    } catch (error) {
      logger.warn("не удалось закрыть просроченную расшифровку", {
        status: "pending-cleanup-failed",
        pendingId: latest.id,
        reason: errorName(error),
      });
    }
    return { kind: "expired", expiresAt: latest.expiresAt };
  }

  async function applyPending(
    authorId: string,
    chapterId: string,
  ): Promise<ApplyPendingResult> {
    const latest = await pending.findLatestUnconsumed(authorId);
    if (latest === null) {
      return { kind: "none" };
    }

    const appliedAt = now();
    if (isPendingExpired(latest, appliedAt)) {
      // Закрываем просроченную запись сразу: иначе PENDING_EXPIRED повторялся
      // бы при каждом переключении книги и выборе главы.
      try {
        await pending.deleteExpired(authorId, appliedAt);
      } catch (error) {
        logger.warn("не удалось закрыть просроченную расшифровку", {
          status: "pending-cleanup-failed",
          pendingId: latest.id,
          reason: errorName(error),
        });
      }
      logger.warn("отложенная расшифровка истекла", {
        status: "pending-expired",
        pendingId: latest.id,
      });
      return { kind: "expired", expiresAt: latest.expiresAt };
    }

    // Атомарное «занятие» записи: второе нажатие кнопки получит false и ничего
    // не добавит, даже если оба обработчика успели прочитать pending.
    const claimed = await pending.consume(authorId, latest.id, appliedAt);
    if (!claimed) {
      return { kind: "none" };
    }

    const addition = latest.text.trim();
    if (addition === "") {
      return { kind: "none" };
    }

    let chapter: Chapter;
    try {
      chapter = await chapters.appendToChapter(authorId, chapterId, addition);
    } catch (error) {
      // Текст ещё не попал в главу: снимаем отметку применения, чтобы pending
      // не считался потраченным и автор мог выбрать главу заново.
      try {
        const released = await pending.release(authorId, latest.id, appliedAt);
        if (!released) {
          logger.warn("отложенная расшифровка уже применена другим выбором", {
            status: "pending-release-skipped",
            pendingId: latest.id,
          });
        }
      } catch (releaseError) {
        logger.error("не удалось вернуть отложенную расшифровку в ожидание", {
          status: "pending-release-failed",
          pendingId: latest.id,
          reason: errorName(releaseError),
        });
      }
      logger.error("не удалось применить отложенную расшифровку", {
        status: "pending-apply-failed",
        pendingId: latest.id,
        reason: errorName(error),
      });
      throw error;
    }

    // Текст уже в главе. Сбой журнала фрагментов не возвращает pending: иначе
    // повторное применение добавило бы тот же текст в главу второй раз.
    // В pending_dictations схема хранит только текст, поэтому фрагмент
    // записывается как текстовый: это отложенная расшифровка, а не новый голос.
    const fragment = await fragments.create(authorId, {
      chapterId: chapter.id,
      source: "text",
      text: addition,
      asrModel: null,
      audioFileId: null,
    });
    if (fragment === null) {
      throw new Error("глава исчезла при записи отложенного фрагмента");
    }

    const addedWords = fragmentWordCount(addition);
    logger.info("отложенная расшифровка добавлена в главу", {
      status: "ok",
      addedWords,
      pendingId: latest.id,
    });
    return {
      kind: "applied",
      chapter,
      chapterTitle: chapter.title,
      addedWords,
    };
  }

  return { handleVoice, handleAudio, handleText, getPendingState, applyPending };
}
