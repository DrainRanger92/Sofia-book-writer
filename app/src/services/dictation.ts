/**
 * Сквозной сценарий диктовки (specs/002-mvp/plan.md §5.2–§5.4, T-009, T-019).
 *
 * Голосовое: приём (лимит 10 минут, TTL аудио) → ASR → LLM-форматирование.
 * Загрузка TMA: приём тела (те же лимиты и TTL) → тот же ASR → LLM.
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
 * - активная глава и отложенный текст определяются только по `authorId` из
 *   update: чужая книга текст не принимает;
 * - ошибка ASR/LLM не меняет главу и фрагменты, но фиксируется статусом в
 *   `dictation_runs`;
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
import { ChapterBusyError, NotFoundError } from "../domain/errors.js";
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
 * Результат диктовки для UI. Ошибки распознавания/форматирования — явные
 * варианты, а не исключения: глава в них уже не меняется, автору нужен
 * понятный русский текст.
 *
 * У `saved` есть сама обновлённая глава: HTTP API отдаёт её текст и объём
 * одним ответом, без второго запроса (T-010).
 */
export type DictationResult =
  | { kind: "saved"; chapter: Chapter; chapterTitle: string; addedWords: number }
  | {
      kind: "pending-saved";
      savedWords: number;
      /** Когда отложенный текст перестанет применяться. */
      expiresAt: Date;
      /** TTL в минутах: UI показывает, сколько текст ждёт выбора. */
      ttlMinutes: number;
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
   * Загрузка из TMA: тот же ASR → LLM и та же активная глава, что у голосового
   * бота. Отличается только вход: сырое тело вместо `file_id` Telegram.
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

/** Метрика шага в целых миллисекундах; отрицательные значения — сбой часов. */
function elapsed(clock: () => number, startedAt: number): number {
  return Math.max(0, Math.round(clock() - startedAt));
}

export function createDictationService(deps: DictationServiceDeps): DictationService {
  const { intake, audio, asr, llm, chapters, fragments, runs, pending, logger } = deps;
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
    logger.warn("диктовка: пустой результат форматирования", {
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
   * Сохраняет отформатированный текст в `pending_dictations`, когда добавлять
   * его некуда. TTL считается от текущих настенных часов, а не от `now()` БД:
   * это позволяет проверять истечение фейковыми часами.
   *
   * `reason` различает «нет активной главы» и «глава меняется слишком часто»
   * (исчерпан CAS-повтор дописывания): в обоих случаях текст не теряется и
   * сохраняется одинаково, а в метрике `dictation_runs.status` остаётся
   * `no-active-chapter` — текст не попал в главу и ждёт выбора.
   */
  async function savePending(input: {
    authorId: string;
    addition: string;
    source: FragmentSource;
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
    await recordRun(input.authorId, {
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
      status: "no-active-chapter",
    });
    logger.info(
      reason === "chapter-busy"
        ? "диктовка отложена: глава меняется слишком часто"
        : "диктовка отложена: активная глава не выбрана",
      {
        status: "no-active-chapter",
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
    };
  }

  /**
   * Дописывает отформатированный текст в конец главы, пишет фрагмент и метрики.
   * Вызывается только после успешных шагов: ошибки ASR/LLM сюда не попадают,
   * поэтому глава при них не меняется.
   */
  async function appendToChapter(input: {
    authorId: string;
    chapter: Chapter;
    formatted: string;
    source: FragmentSource;
    asrModel: string | null;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
  }): Promise<DictationResult> {
    const addition = input.formatted.trim();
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
    await recordRun(input.authorId, {
      audioFileId: input.audioFileId,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
      status: "ok",
    });
    logger.info("диктовка добавлена в главу", {
      status: "ok",
      source: input.source,
      addedWords,
      downloadMs: input.downloadMs,
      asrMs: input.asrMs,
      llmMs: input.llmMs,
      totalMs,
    });
    return { kind: "saved", chapter, chapterTitle: chapter.title, addedWords };
  }

  /**
   * Общий финал голоса и текста: пустой результат отсекается, активная глава
   * определяется по `authorId`, а при её отсутствии текст уходит в pending.
   */
  async function finishFormatted(input: {
    authorId: string;
    formatted: string;
    source: FragmentSource;
    asrModel: string | null;
    audioFileId: string | null;
    downloadMs: number | null;
    asrMs: number | null;
    llmMs: number | null;
    startedAt: number;
  }): Promise<DictationResult> {
    const addition = input.formatted.trim();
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
      formatted: addition,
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
    let formatted: string;
    try {
      formatted = await llm.formatTranscript(transcript.text);
    } catch (error) {
      const llmMs = elapsed(clock, llmStartedAt);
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
    const llmMs = elapsed(clock, llmStartedAt);

    return finishFormatted({
      authorId,
      formatted,
      source: "voice",
      asrModel: transcript.model,
      audioFileId: audioFile.id,
      downloadMs,
      asrMs,
      llmMs,
      startedAt,
    });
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
   * Загрузка из TMA: тот же сценарий, что у голосового бота (ASR → LLM →
   * активная глава/pending), но вход — сырое тело запроса. `downloadMs` в
   * метриках равен времени приёма загрузки.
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

  async function handleText(author: Author, text: string): Promise<DictationResult> {
    return runExclusive<DictationResult>(author.id, { kind: "busy" }, async () => {
      const startedAt = clock();
      const received = await intake.handleText(author, text);
      if (received.kind === "text-empty") {
        return { kind: "text-empty" };
      }

      const llmStartedAt = clock();
      let formatted: string;
      try {
        formatted = await llm.formatTranscript(text);
      } catch (error) {
        const llmMs = elapsed(clock, llmStartedAt);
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
      const llmMs = elapsed(clock, llmStartedAt);

      return finishFormatted({
        authorId: author.id,
        formatted,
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
