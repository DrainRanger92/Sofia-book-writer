/**
 * Правки голосом и текстом с подтверждением (specs/002-mvp/plan.md §5.3, T-010).
 *
 * Сценарий: автор открывает экран «Правка» в TMA (T-015) и диктует инструкцию
 * или присылает её текстом (`POST /api/edits/audio|text`).
 * Голос проходит ASR, инструкция уходит в `LlmPort.planEdit`, а приложение само
 * считает `previewText` и `baseHash`. План сохраняется в `edits` со статусом
 * `proposed`; `chapters.text` до подтверждения не меняется, поэтому случайная
 * или неверно понятая команда не портит рукопись.
 *
 * Инварианты:
 * - план строится только для активной главы активной книги владельца; без неё
 *   сервис отвечает `no-active-chapter`, а не создаёт правку;
 * - подтверждение и отмена выполняются в одной транзакции: сначала блокируется
 *   активная глава (`select ... for update`), затем проверяются статус правки и
 *   SHA-256 текущего текста, поэтому двойное нажатие и устаревший план не
 *   теряют текст;
 * - подтверждение проверяет статус, принадлежность активной главе и `baseHash`:
 *   если глава изменилась после построения плана, правка не применяется;
 * - отмена восстанавливает `before_text` только если `chapters.text` всё ещё
 *   равен `after_text`; диктовка или другая правка после неё дают
 *   `chapter-changed`, и более новый текст остаётся;
 * - повторное подтверждение/отмена не переписывает уже принятое решение;
 * - отказ переводит правку в `rejected` и не трогает текст;
 * - чужой `editId` даёт тот же ответ, что и несуществующий: репозиторий ищет
 *   правку только через книгу владельца;
 * - предпросмотр TMA (T-011) — детерминированный фрагмент `domain/edit-preview.ts`
 *   по сохранённому плану и `before_text`: `GET /api/edits/:editId` после
 *   перезагрузки страницы возвращает тот же фрагмент, что и `POST`;
 * - режим правки живёт в памяти процесса (MVP — один процесс) с TTL 5 минут и
 *   сбрасывается после обработки инструкции;
 * - в логи не попадают текст главы, инструкция и расшифровка — только статусы,
 *   число операций и объёмы.
 */
import {
  EditPlanApplicationError,
  applyEditOperations,
  chapterHash,
  modelEditPlanSchema,
} from "../domain/edit-plan.js";
import { computeEditPreview, type EditPreviewFragment } from "../domain/edit-preview.js";
import { NotFoundError, PlanningError, type PlanningFailureReason } from "../domain/errors.js";
import type { AudioFile } from "../domain/audio.js";
import type { Author, Chapter, EditPlan, EditStatus, IncomingVoice } from "../domain/types.js";
import { countWords } from "../domain/word-count.js";
import type { Logger } from "../logging.js";
import type { AsrPort } from "../ports/asr.js";
import type { LlmPort } from "../ports/llm.js";
import type { EditRepository } from "../ports/repositories.js";
import type { TransactionRunner } from "../ports/transaction.js";
import type { AudioUnavailableReason, AudioService } from "./audio.js";
import type { ChapterService } from "./chapters.js";
import type {
  AudioUploadInput,
  AudioUploadResult,
  IntakeService,
  VoiceIntakeResult,
} from "./intake.js";

/** Сколько ждём голосовую инструкцию после входа в режим правки: 5 минут (plan §5.3). */
export const EDIT_MODE_TTL_MS = 5 * 60_000;

/** Отказ входного слоя для голосовой инструкции: лимит, файл, скачивание. */
export type EditVoiceRejection = Exclude<VoiceIntakeResult, { kind: "voice-saved" }>;

/** Отказ входного слоя для инструкции, загруженной из TMA сырым аудио. */
export type EditAudioRejection = Exclude<AudioUploadResult, { kind: "audio-saved" }>;

/**
 * Результат построения плана. Ошибки распознавания и планирования — явные
 * варианты: правка не создаётся, глава не меняется, автор видит русский текст.
 */
export type EditProposeResult =
  | {
      kind: "proposed";
      editId: string;
      chapterTitle: string;
      summary: string;
      /** Затронутый абзац: что было и что станет после подтверждения. */
      fragment: EditPreviewFragment;
      plan: EditPlan;
      /** Текст главы до правки: предпросмотр показывает затронутый фрагмент. */
      beforeText: string;
    }
  | { kind: "no-active-chapter" }
  | { kind: "instruction-empty" }
  | { kind: "planning-failed"; reason: PlanningFailureReason }
  | { kind: "asr-failed"; ttlHours: number }
  | { kind: "audio-unavailable"; reason: AudioUnavailableReason }
  | { kind: "voice-rejected"; reason: EditVoiceRejection };

/**
 * Итог предложения правки из TMA: к общему результату добавлен отказ приёма
 * загруженного аудио (лимиты, MIME, пустое тело, сбой записи). Бот этот путь не
 * использует, поэтому его результат остаётся прежним.
 */
export type EditUploadProposeResult =
  | EditProposeResult
  | { kind: "audio-rejected"; reason: EditAudioRejection };

/**
 * Итог подтверждения: применяется ровно то, что автор видел в предпросмотре.
 * `chapter` — строка главы сразу после compare-and-set в той же транзакции:
 * HTTP-слой отдаёт её экрану без второго чтения, а `beforeWords`/`afterWords`
 * остаются подписями для сообщений бота.
 */
export type EditConfirmResult =
  | {
      kind: "applied";
      chapter: Chapter;
      chapterTitle: string;
      beforeWords: number;
      afterWords: number;
    }
  | { kind: "stale" }
  | { kind: "invalid-plan" }
  | { kind: "no-active-chapter" }
  | { kind: "not-active-chapter" }
  | { kind: "not-found" }
  | { kind: "already-decided"; status: EditStatus };

/** Итог отказа: текст главы не меняется. */
export type EditRejectResult =
  | { kind: "rejected" }
  | { kind: "not-found" }
  | { kind: "already-decided"; status: EditStatus };

/**
 * Итог отмены: восстанавливает текст только у последней применённой правки
 * активной главы и только если текст не менялся после неё. `chapter` — глава с
 * восстановленным текстом из той же транзакции.
 */
export type EditUndoResult =
  | {
      kind: "undone";
      chapter: Chapter;
      chapterTitle: string;
      restoredWords: number;
    }
  | { kind: "nothing-to-undo" }
  | { kind: "chapter-changed" }
  | { kind: "no-active-chapter" };

/**
 * Предпросмотр сохранённой правки по `editId` (T-011): тот же фрагмент, что
 * вернул `POST`, после перезагрузки страницы TMA. `not-found` — правка чужая,
 * несуществующая или её глава уже удалена: ответ не отличается.
 */
export type EditPreviewLookup =
  | {
      kind: "found";
      editId: string;
      chapterTitle: string;
      summary: string;
      fragment: EditPreviewFragment;
    }
  | { kind: "not-found" };

export interface EditServiceDeps {
  /** Приём голоса: лимиты, скачивание, запись аудио с TTL. */
  intake: IntakeService;
  /** Доступность аудио для ASR по TTL и `deleted_at`. */
  audio: AudioService;
  asr: AsrPort;
  llm: LlmPort;
  chapters: ChapterService;
  edits: EditRepository;
  /** Транзакция «статус правки + текст главы» с блокировкой главы. */
  transactions: TransactionRunner;
  logger: Logger;
  /** Настенные часы для `applied_at`; в тестах — фейковые. */
  now?: () => Date;
  /** Монотонные миллисекунды TTL режима правки; в тестах — управляемые. */
  clockMs?: () => number;
  /** TTL ожидания голосовой инструкции; по умолчанию 5 минут. */
  modeTtlMs?: number;
}

export interface EditService {
  /** Включает режим правки: следующее голосовое — инструкция, а не диктовка. */
  awaitVoiceInstruction(authorId: string): void;
  /** Включён ли режим правки и не истёк ли он по TTL. */
  isAwaitingInstruction(authorId: string): boolean;
  /**
   * Забирает режим правки для одного голосового: `true` — это инструкция.
   * Ожидание сбрасывается до обработки, поэтому ошибка ASR не оставляет режим
   * включённым на следующее сообщение.
   */
  consumeVoiceInstruction(authorId: string): boolean;
  /** `/edit <текст>`: текстовую инструкцию обрабатывает сразу. */
  handleTextInstruction(author: Author, instruction: string): Promise<EditProposeResult>;
  /** Голосовое в режиме правки: ASR → план для активной главы. */
  handleVoiceInstruction(author: Author, voice: IncomingVoice): Promise<EditProposeResult>;
  /**
   * TMA: инструкция голосом сырым телом запроса — тот же ASR → план для
   * активной главы, что и у голосового бота.
   */
  handleAudioInstruction(
    author: Author,
    upload: AudioUploadInput,
  ): Promise<EditUploadProposeResult>;
  /** Предпросмотр сохранённой правки для перезагрузки страницы TMA. */
  getPreview(authorId: string, editId: string): Promise<EditPreviewLookup>;
  /** Подтверждение: применяет план, если глава не изменилась с момента плана. */
  confirm(authorId: string, editId: string): Promise<EditConfirmResult>;
  /** Отмена (`POST /api/edits/undo`): последняя применённая правка активной главы. */
  undo(authorId: string): Promise<EditUndoResult>;
  /** Отказ: правка становится `rejected`, текст остаётся прежним. */
  reject(authorId: string, editId: string): Promise<EditRejectResult>;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function createEditService(deps: EditServiceDeps): EditService {
  const { intake, audio, asr, llm, chapters, edits, transactions, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const clock = deps.clockMs ?? (() => Date.now());
  const modeTtlMs = deps.modeTtlMs ?? EDIT_MODE_TTL_MS;

  /**
   * Авторы, у которых включён режим правки. Хранится в памяти процесса: MVP —
   * один процесс бота, а режим всё равно живёт минуты, а не перезапуски.
   */
  const awaitingVoice = new Map<string, number>();

  function isAwaitingInstruction(authorId: string): boolean {
    const expiresAt = awaitingVoice.get(authorId);
    if (expiresAt === undefined) {
      return false;
    }
    if (clock() >= expiresAt) {
      awaitingVoice.delete(authorId);
      return false;
    }
    return true;
  }

  function awaitVoiceInstruction(authorId: string): void {
    awaitingVoice.set(authorId, clock() + modeTtlMs);
  }

  function consumeVoiceInstruction(authorId: string): boolean {
    if (!isAwaitingInstruction(authorId)) {
      return false;
    }
    awaitingVoice.delete(authorId);
    return true;
  }

  /**
   * Строит план только для активной главы и сохраняет его как `proposed`.
   * `previewText` и `baseHash` пересчитываются здесь, а не берутся у модели или
   * адаптера: доверять можно лишь операциям, проверенным схемой.
   */
  async function propose(authorId: string, rawInstruction: string): Promise<EditProposeResult> {
    const instruction = rawInstruction.trim();
    if (instruction === "") {
      return { kind: "instruction-empty" };
    }

    const chapter = await chapters.getActiveChapter(authorId);
    if (chapter === null) {
      logger.debug("правка отклонена: нет активной главы", { status: "no-active-chapter" });
      return { kind: "no-active-chapter" };
    }

    let candidate: EditPlan;
    try {
      candidate = await llm.planEdit({ instruction, chapterText: chapter.text });
    } catch (error) {
      if (error instanceof PlanningError) {
        logger.warn("правка: план не построен", {
          status: "planning-failed",
          reason: error.reason,
          chapterChars: chapter.text.length,
          instructionChars: instruction.length,
        });
        return { kind: "planning-failed", reason: error.reason };
      }
      throw error;
    }

    // Схема проверяется ещё раз: порт может быть заменён фейком или адаптером,
    // который вернул план в обход валидации.
    const checked = modelEditPlanSchema.safeParse({
      summary: candidate.summary,
      operations: candidate.operations,
    });
    if (!checked.success) {
      logger.warn("правка: план не прошёл схему", {
        status: "planning-failed",
        reason: "invalid-schema",
        chapterChars: chapter.text.length,
      });
      return { kind: "planning-failed", reason: "invalid-schema" };
    }

    let previewText: string;
    try {
      previewText = applyEditOperations(chapter.text, checked.data.operations);
    } catch (error) {
      if (error instanceof EditPlanApplicationError) {
        logger.warn("правка: план не применим к главе", {
          status: "planning-failed",
          reason: "inapplicable-plan",
          detail: error.reason,
          chapterChars: chapter.text.length,
        });
        return { kind: "planning-failed", reason: "inapplicable-plan" };
      }
      throw error;
    }

    const plan: EditPlan = {
      summary: checked.data.summary,
      operations: [...checked.data.operations],
      previewText,
      baseHash: chapterHash(chapter.text),
    };
    // Предпросмотр — только затронутый абзац: полный `previewText` наружу не
    // отдаётся, а фрагмент детерминированно считается по тем же операциям.
    const fragment = computeEditPreview(chapter.text, checked.data.operations);

    const edit = await edits.create(authorId, {
      chapterId: chapter.id,
      instruction,
      plan,
      beforeText: chapter.text,
      baseHash: plan.baseHash,
    });
    if (edit === null) {
      // Главу удалили или сменили владельца, пока строился план.
      throw new NotFoundError("chapter", chapter.id);
    }

    logger.info("правка предложена", {
      status: "proposed",
      editId: edit.id,
      operations: plan.operations.length,
      paragraphIndex: fragment.paragraphIndex,
      chapterChars: chapter.text.length,
      previewChars: plan.previewText.length,
      instructionChars: instruction.length,
    });

    return {
      kind: "proposed",
      editId: edit.id,
      chapterTitle: chapter.title,
      summary: plan.summary,
      fragment,
      plan,
      beforeText: chapter.text,
    };
  }

  async function handleTextInstruction(
    author: Author,
    instruction: string,
  ): Promise<EditProposeResult> {
    // Явная текстовая инструкция отменяет ожидание голосовой: автор уже сделал
    // выбор формой сообщения.
    awaitingVoice.delete(author.id);
    return propose(author.id, instruction);
  }

  /** Без активной главы инструкцию некуда применить: скачивание и ASR не тратим. */
  async function hasActiveChapter(authorId: string): Promise<boolean> {
    const chapter = await chapters.getActiveChapter(authorId);
    if (chapter !== null) {
      return true;
    }
    logger.debug("голосовая правка отклонена: нет активной главы", {
      status: "no-active-chapter",
    });
    return false;
  }

  /**
   * Общий шаг голосовой инструкции: доступность аудио по TTL → ASR → план.
   * Одинаков у голосового бота и у загрузки из TMA, отличается только вход.
   */
  async function transcribeInstruction(
    authorId: string,
    audioFile: AudioFile,
    data: Uint8Array,
    ttlHours: number,
  ): Promise<EditProposeResult> {
    const lookup = await audio.getForTranscription(authorId, audioFile.id);
    if (lookup.kind === "unavailable") {
      logger.warn("голосовая правка: аудио недоступно для ASR", {
        status: "audio-unavailable",
        reason: lookup.reason,
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
      });
      return { kind: "audio-unavailable", reason: lookup.reason };
    }

    let transcript;
    try {
      transcript = await asr.transcribe({
        data,
        mimeType: audioFile.mimeType ?? "audio/ogg",
        durationSec: audioFile.durationSec,
      });
    } catch (error) {
      logger.warn("голосовая правка: ASR не удался", {
        status: "asr-error",
        reason: errorName(error),
        durationSec: audioFile.durationSec,
        sizeBytes: audioFile.sizeBytes,
      });
      return { kind: "asr-failed", ttlHours };
    }

    // Пустая расшифровка — та же пустая инструкция, что и у текста: правка не
    // создаётся, глава не меняется.
    if (transcript.text.trim() === "") {
      return { kind: "instruction-empty" };
    }
    return propose(authorId, transcript.text);
  }

  async function handleVoiceInstruction(
    author: Author,
    voice: IncomingVoice,
  ): Promise<EditProposeResult> {
    if (!(await hasActiveChapter(author.id))) {
      return { kind: "no-active-chapter" };
    }

    const received = await intake.handleVoice(author, voice);
    if (received.kind !== "voice-saved") {
      return { kind: "voice-rejected", reason: received };
    }

    return transcribeInstruction(
      author.id,
      received.audioFile,
      received.data,
      received.ttlHours,
    );
  }

  /**
   * TMA: инструкция приходит сырым аудио из WebView. Сценарий тот же, что у
   * голосового бота (активная глава → TTL → ASR → план), вход — тело запроса.
   */
  async function handleAudioInstruction(
    author: Author,
    upload: AudioUploadInput,
  ): Promise<EditUploadProposeResult> {
    if (!(await hasActiveChapter(author.id))) {
      return { kind: "no-active-chapter" };
    }

    const received = await intake.handleAudioUpload(author, upload);
    if (received.kind !== "audio-saved") {
      return { kind: "audio-rejected", reason: received };
    }

    return transcribeInstruction(
      author.id,
      received.audioFile,
      received.data,
      received.ttlHours,
    );
  }

  /**
   * Предпросмотр сохранённой правки по `editId` (T-011). Ничего не кэширует:
   * фрагмент пересчитывается по `before_text` и операциям плана, поэтому новый
   * запрос после перезагрузки страницы (и новый процесс) получает то же, что
   * `POST`. Чужой `editId` репозиторий не находит, и ответ не отличается от
   * несуществующего.
   */
  async function getPreview(authorId: string, editId: string): Promise<EditPreviewLookup> {
    const edit = await edits.findById(authorId, editId);
    if (edit === null) {
      return { kind: "not-found" };
    }

    let chapter: Chapter;
    try {
      chapter = await chapters.getChapter(authorId, edit.chapterId);
    } catch (error) {
      // Глава удалена (каскад удаляет и правку): правка больше не существует.
      if (error instanceof NotFoundError) {
        return { kind: "not-found" };
      }
      throw error;
    }

    logger.debug("предпросмотр правки прочитан", {
      status: edit.status,
      editId: edit.id,
      operations: edit.plan.operations.length,
    });

    return {
      kind: "found",
      editId: edit.id,
      chapterTitle: chapter.title,
      summary: edit.plan.summary,
      fragment: computeEditPreview(edit.beforeText, edit.plan.operations),
    };
  }

  /**
   * Подтверждение одной транзакцией с блокировкой активной главы:
   *
   * 1) глава блокируется, чтобы двойное нажатие и конкурентная диктовка не
   *    проскочили между проверкой и записью;
   * 2) статус правки читается уже после блокировки — второй нажавший видит
   *    `applied` и получает «правка уже применена»;
   * 3) `baseHash` сверяется с текущим текстом: устаревший план не применяется;
   * 4) сначала условно занимается статус (`proposed` → `applied`), затем текст
   *    меняется compare-and-set'ом; ошибка любого шага откатывает транзакцию.
   */
  async function confirm(authorId: string, editId: string): Promise<EditConfirmResult> {
    return transactions.transaction(async (tx) => {
      const active = await chapters.lockActiveChapter(authorId, tx);
      if (active === null) {
        return { kind: "no-active-chapter" };
      }

      const edit = await edits.findById(authorId, editId, tx);
      if (edit === null) {
        return { kind: "not-found" };
      }
      if (edit.status !== "proposed") {
        return { kind: "already-decided", status: edit.status };
      }
      if (edit.chapterId !== active.id) {
        // Правка для другой главы: не переносим её на активную.
        return { kind: "not-active-chapter" };
      }
      if (chapterHash(active.text) !== edit.baseHash) {
        logger.warn("подтверждение правки отклонено: глава изменилась", {
          status: "stale",
          editId: edit.id,
        });
        return { kind: "stale" };
      }

      let afterText: string;
      try {
        afterText = applyEditOperations(active.text, edit.plan.operations);
      } catch (error) {
        if (error instanceof EditPlanApplicationError) {
          logger.warn("подтверждение правки отклонено: план не применим", {
            status: "invalid-plan",
            editId: edit.id,
            detail: error.reason,
          });
          return { kind: "invalid-plan" };
        }
        throw error;
      }
      if (afterText !== edit.plan.previewText) {
        // Между построением плана и подтверждением план повреждён или подменён:
        // применяем только тот результат, который был показан автору.
        logger.warn("подтверждение правки отклонено: предпросмотр не совпал", {
          status: "invalid-plan",
          editId: edit.id,
        });
        return { kind: "invalid-plan" };
      }

      // Статус занимается первым: если правку уже применил другой клик, текст не
      // переписывается второй раз. В Postgres ошибка следующего шага откатит и
      // это изменение.
      const claimed = await edits.markApplied(authorId, edit.id, afterText, now(), tx);
      if (claimed === null) {
        const current = await edits.findById(authorId, edit.id, tx);
        return { kind: "already-decided", status: current?.status ?? "applied" };
      }

      const updated = await chapters.replaceTextIfCurrent(
        authorId,
        active.id,
        active.text,
        afterText,
        tx,
      );
      if (updated === null) {
        // Глава изменилась, пока шла транзакция: откат вернёт статус, текст
        // останется тем, который успел появиться.
        throw new Error("глава изменилась при применении правки");
      }

      const beforeWords = countWords(edit.beforeText);
      const afterWords = countWords(afterText);
      logger.info("правка применена", {
        status: "applied",
        editId: edit.id,
        beforeWords,
        afterWords,
      });
      return {
        kind: "applied",
        chapter: updated,
        chapterTitle: updated.title,
        beforeWords,
        afterWords,
      };
    });
  }

  /**
   * Отмена последней применённой правки активной главы одной транзакцией с
   * блокировкой главы (`POST /api/edits/undo`, T-012).
   *
   * - выбирается последняя применённая правка, после которой не было отмены,
   *   поэтому повторная отмена не откатывает более раннюю;
   * - `before_text` восстанавливается только если текущий текст всё ещё равен
   *   `after_text`: диктовка или другая правка после неё дают `chapter-changed`,
   *   и новый текст не теряется;
   * - статус `undone` ставится до записи текста; при ошибке транзакция
   *   откатывается.
   */
  async function undo(authorId: string): Promise<EditUndoResult> {
    return transactions.transaction(async (tx) => {
      const active = await chapters.lockActiveChapter(authorId, tx);
      if (active === null) {
        return { kind: "no-active-chapter" };
      }

      const edit = await edits.findUndoable(authorId, active.id, tx);
      if (edit === null || edit.afterText === null) {
        logger.debug("отмена правки: нечего отменять", { status: "nothing-to-undo" });
        return { kind: "nothing-to-undo" };
      }
      if (active.text !== edit.afterText) {
        logger.warn("отмена правки отклонена: глава изменилась", {
          status: "chapter-changed",
          editId: edit.id,
        });
        return { kind: "chapter-changed" };
      }

      const claimed = await edits.markUndone(authorId, edit.id, now(), tx);
      if (claimed === null) {
        return { kind: "nothing-to-undo" };
      }

      const restored = await chapters.replaceTextIfCurrent(
        authorId,
        active.id,
        edit.afterText,
        edit.beforeText,
        tx,
      );
      if (restored === null) {
        throw new Error("глава изменилась при отмене правки");
      }

      const restoredWords = countWords(edit.beforeText);
      logger.info("правка отменена", {
        status: "undone",
        editId: edit.id,
        restoredWords,
      });
      return {
        kind: "undone",
        chapter: restored,
        chapterTitle: restored.title,
        restoredWords,
      };
    });
  }

  async function reject(authorId: string, editId: string): Promise<EditRejectResult> {
    const edit = await edits.findById(authorId, editId);
    if (edit === null) {
      return { kind: "not-found" };
    }
    if (edit.status !== "proposed") {
      return { kind: "already-decided", status: edit.status };
    }

    const rejected = await edits.markRejected(authorId, edit.id);
    if (rejected === null) {
      const current = await edits.findById(authorId, edit.id);
      return current === null
        ? { kind: "not-found" }
        : { kind: "already-decided", status: current.status };
    }

    logger.info("правка отклонена автором", {
      status: "rejected",
      editId: edit.id,
    });
    return { kind: "rejected" };
  }

  return {
    awaitVoiceInstruction,
    isAwaitingInstruction,
    consumeVoiceInstruction,
    handleTextInstruction,
    handleVoiceInstruction,
    handleAudioInstruction,
    getPreview,
    confirm,
    undo,
    reject,
  };
}
