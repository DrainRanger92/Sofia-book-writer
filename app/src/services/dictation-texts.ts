/**
 * Не подтверждённые голосовые тексты и черновики (specs/007-dictation-drafts/
 * plan.md §4.2). Сервис — единый сценарий для HTTP API и фоновой очереди:
 * сохраняет ASR-текст с фиксацией активной книги/главы на момент диктовки,
 * отдаёт список и детали только владельцу, переводит в черновик, ставит
 * форматирование и подтверждает запись в главу.
 *
 * Инварианты:
 * - ни одно действие, кроме явного `confirm`, не пишет текст в главу;
 * - владелец всегда первый аргумент: чужая и несуществующая запись неотличимы
 *   (`null`/одинаковая доменная ошибка без данных);
 * - подтверждение захватывает запись условным update, поэтому два запроса не
 *   добавят текст дважды; при `ChapterBusyError` захват освобождается, а
 *   запись остаётся активной и повторяемой;
 * - если целевая глава отсутствует или удалена, подтверждение без явного
 *   `chapterId` переводит запись в черновик и не меняет ни одну главу;
 * - в логи идут только идентификаторы, статусы, размеры и причины ошибок, но не
 *   `raw_text`, `formatted_text`, `initData`, ключи и промпты.
 */
import {
  DRAFT_SAVED_MESSAGE,
  DictationTextNotFoundError,
  EmptyDictationTextError,
  FormatNotReadyError,
  activeDictationTexts,
  isActiveDictationText,
  isConfirmedDictationText,
  isFormattedDictationTextReady,
  normalizeDictationSearchQuery,
  normalizeDictationTitle,
  resolveDictationTextVariant,
  type DictationConfirmOutcome,
  type DictationText,
  type DictationTextVariant,
} from "../domain/dictation-texts.js";
import { ChapterBusyError, NotFoundError } from "../domain/errors.js";
import type { Chapter } from "../domain/types.js";
import { countWords } from "../domain/word-count.js";
import type { Logger } from "../logging.js";
import type { DictationTextRepository } from "../ports/repositories.js";
import type { ChapterService } from "./chapters.js";

/** Запрос подтверждения записи в главу: вариант текста и необязательная глава. */
export interface ConfirmDictationTextInput {
  variant: DictationTextVariant;
  /** Явный выбор главы; без него используется целевая глава записи. */
  chapterId?: string | null;
}

export interface DictationTextServiceDeps {
  texts: DictationTextRepository;
  chapters: ChapterService;
  logger: Logger;
  /** Настенные часы для отметок времени; в тестах — фейковые. */
  now?: () => Date;
  /** Уведомление фоновой очереди форматирования о новой задаче (T-003). */
  onFormatRequested?: () => void;
}

export interface DictationTextService {
  /**
   * Сохраняет распознанный ASR-текст как `unconfirmed`/`idle`, фиксируя
   * активные книгу и главу автора на момент диктовки. Пустой/пробельный текст
   * не создаёт запись и даёт `EmptyDictationTextError`.
   */
  createFromAsr(ownerId: string, rawText: string): Promise<DictationText>;
  /** Активные (не подтверждённые и не удалённые) записи владельца, новые первыми. */
  listActive(ownerId: string): Promise<DictationText[]>;
  /**
   * Детали активной записи владельца; `null` — запись чужая, несуществующая,
   * подтверждённая или удалённая.
   */
  get(ownerId: string, textId: string): Promise<DictationText | null>;
  /**
   * Нормализует название и переименовывает активную запись владельца.
   * `DictationTitleTooLongError` — название длиннее лимита; `null` — запись
   * чужая, несуществующая, подтверждённая или удалённая.
   */
  rename(
    ownerId: string,
    textId: string,
    rawTitle: string | null,
  ): Promise<DictationText | null>;
  /**
   * Ищет активные записи владельца по названию и сырому тексту без учёта
   * регистра. Пустой после `trim` запрос возвращает `listActive`.
   */
  searchActive(ownerId: string, rawQuery: string | undefined): Promise<DictationText[]>;
  /**
   * Переводит активную запись в `draft`, не сбрасывая готовый
   * `formatted_text` и не меняя главу. `null` — запись чужая или не активна.
   */
  saveDraft(ownerId: string, textId: string): Promise<DictationText | null>;
  /**
   * Идемпотентно ставит фоновое форматирование (`idle|failed|ready ->
   * queued`). Повтор для `queued`/`running` возвращает текущую запись без
   * второй задачи; `null` — запись чужая или не активна.
   */
  requestFormat(ownerId: string, textId: string): Promise<DictationText | null>;
  /**
   * Подтверждает запись в главу. `raw`/`formatted` (второй — только при
   * готовом непустом `formatted_text`), глава — явная или целевая. Повтор
   * подтверждённой записи возвращает сохранённый результат без второй записи
   * в главу.
   */
  confirm(
    ownerId: string,
    textId: string,
    input: ConfirmDictationTextInput,
  ): Promise<DictationConfirmOutcome>;
  /**
   * Мягко удаляет активную запись владельца и очищает текст. `true` — своя
   * запись удалена или уже была удалена; `false` — запись чужая или её нет.
   */
  remove(ownerId: string, textId: string): Promise<boolean>;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function createDictationTextService(
  deps: DictationTextServiceDeps,
): DictationTextService {
  const { texts, chapters, logger } = deps;
  const now = deps.now ?? (() => new Date());

  /**
   * Подтверждения, которые уже выполняются в этом процессе. Второй запрос с
   * тем же текстом дожидается результата первого, а не начинает второй захват:
   * на `pg-mem` и при параллельных HTTP-запросах это даёт один и тот же
   * сохранённый результат без дубля в главе.
   */
  const inFlightConfirmations = new Map<string, Promise<DictationConfirmOutcome>>();

  function notifyFormatQueue(textId: string): void {
    if (deps.onFormatRequested === undefined) {
      return;
    }
    try {
      deps.onFormatRequested();
    } catch (error) {
      logger.warn("не удалось уведомить очередь форматирования", {
        status: "format_notify_failed",
        textId,
        reason: errorName(error),
      });
    }
  }

  async function releaseClaim(
    ownerId: string,
    textId: string,
    claimedAt: Date,
  ): Promise<boolean> {
    try {
      return await texts.releaseConfirmation(ownerId, textId, claimedAt, now());
    } catch (error) {
      logger.error("не удалось освободить захват подтверждения текста", {
        status: "release_failed",
        textId,
        reason: errorName(error),
      });
      return false;
    }
  }

  /** Сохранённый результат уже подтверждённой записи (повтор без дубля). */
  async function savedOutcome(
    ownerId: string,
    text: DictationText,
  ): Promise<DictationConfirmOutcome> {
    if (
      text.confirmedChapterId === null ||
      text.confirmedVariant === null ||
      text.confirmedAddedWords === null ||
      text.confirmedAt === null
    ) {
      throw new Error("подтверждение текста не содержит сохранённого результата");
    }
    // Глава читается только у владельца: чужая не раскроется даже при
    // повреждённых данных, а её отсутствие даст тот же NotFoundError.
    const chapter = await chapters.getChapter(ownerId, text.confirmedChapterId);
    return {
      kind: "appended",
      textId: text.id,
      chapter,
      variant: text.confirmedVariant,
      addedWords: text.confirmedAddedWords,
      confirmedAt: text.confirmedAt,
    };
  }

  /**
   * Запись уже подтверждена или захвачена параллельным запросом: перечитываем
   * строку и либо отдаём сохранённый результат, либо ждём подтверждение,
   * которое выполняется в этом процессе.
   */
  async function resolveLostClaim(
    ownerId: string,
    textId: string,
    key: string,
  ): Promise<DictationConfirmOutcome> {
    const current = await texts.findById(ownerId, textId);
    if (current === null || current.deletedAt !== null) {
      logger.warn("подтверждение текста: запись не найдена", { status: "not_found" });
      throw new DictationTextNotFoundError();
    }
    if (isConfirmedDictationText(current)) {
      return savedOutcome(ownerId, current);
    }
    if (current.confirmedAt !== null) {
      const pending = inFlightConfirmations.get(key);
      if (pending !== undefined) {
        return pending;
      }
      logger.warn("подтверждение текста уже выполняется", {
        status: "chapter_busy",
        textId,
      });
      throw new ChapterBusyError();
    }
    logger.warn("не удалось захватить подтверждение текста", {
      status: "chapter_busy",
      textId,
    });
    throw new ChapterBusyError();
  }

  /** Перевод в черновик без изменения глав (целевая глава отсутствует/удалена). */
  async function saveDraftOutcome(
    ownerId: string,
    textId: string,
    key: string,
  ): Promise<DictationConfirmOutcome> {
    const draft = await texts.markDraft(ownerId, textId, now());
    if (draft === null) {
      return resolveLostClaim(ownerId, textId, key);
    }
    logger.info("текст диктовки сохранён черновиком", {
      status: "draft_saved",
      textId,
    });
    return {
      kind: "draft_saved",
      textId,
      text: draft,
      message: DRAFT_SAVED_MESSAGE,
    };
  }

  /**
   * Запись захвачена этим подтверждением. Дописывает текст через CAS
   * `ChapterService.appendToChapter`; при сбое до изменения главы захват
   * освобождается, при успехе фиксируется результат и текст очищается.
   */
  async function performConfirmation(input: {
    ownerId: string;
    textId: string;
    claimedAt: Date;
    addition: string;
    variant: DictationTextVariant;
    chapterId: string;
    explicitChapter: boolean;
    key: string;
  }): Promise<DictationConfirmOutcome> {
    const {
      ownerId,
      textId,
      claimedAt,
      addition,
      variant,
      chapterId,
      explicitChapter,
      key,
    } = input;

    let chapter: Chapter;
    try {
      chapter = await chapters.appendToChapter(ownerId, chapterId, addition);
    } catch (error) {
      // Глава не изменилась: захват освобождается до любого исхода, чтобы
      // запись осталась активной и подтверждение можно было повторить.
      const released = await releaseClaim(ownerId, textId, claimedAt);
      if (error instanceof ChapterBusyError) {
        logger.warn("подтверждение текста: глава занята", {
          status: "chapter_busy",
          textId,
          released,
          reason: errorName(error),
        });
        throw error;
      }
      if (error instanceof NotFoundError) {
        if (explicitChapter) {
          logger.warn("подтверждение текста: явная глава не найдена", {
            status: "not_found",
            released,
          });
          throw error;
        }
        // Целевую главу удалили между чтением и записью: сохраняем черновик,
        // ни одна глава не меняется.
        if (released) {
          return saveDraftOutcome(ownerId, textId, key);
        }
        logger.warn("подтверждение текста: захват не освобождён", {
          status: "chapter_busy",
          textId,
        });
        throw new ChapterBusyError();
      }
      logger.error("подтверждение текста: сбой записи в главу", {
        status: "confirm_failed",
        textId,
        released,
        reason: errorName(error),
      });
      throw error;
    }

    const confirmedAt = now();
    const addedWords = countWords(addition);
    const completed = await texts.completeConfirmation(ownerId, textId, claimedAt, {
      chapterId,
      variant,
      addedWords,
      confirmedAt,
    });
    if (completed === null) {
      // Текст уже в главе: захват не освобождается, иначе повтор добавил бы
      // его второй раз. Сбой фиксации — неожиданный, поэтому в лог и ошибка.
      logger.error("подтверждение текста: результат не зафиксирован", {
        status: "confirm_failed",
        textId,
        addedWords,
      });
      throw new Error("не удалось зафиксировать подтверждение текста");
    }
    logger.info("текст диктовки подтверждён и добавлен в главу", {
      status: "confirmed",
      textId,
      variant,
      addedWords,
    });
    return {
      kind: "appended",
      textId,
      chapter,
      variant,
      addedWords,
      confirmedAt,
    };
  }

  async function createFromAsr(
    ownerId: string,
    rawText: string,
  ): Promise<DictationText> {
    const text = rawText.trim();
    if (text === "") {
      logger.warn("текст диктовки не сохранён: пустой результат", {
        status: "empty_result",
      });
      throw new EmptyDictationTextError();
    }
    // Активная глава читается только через owner-scoped сервис: чужая книга
    // или глава не станут целью. Нет активной главы — обе ссылки `null`.
    const activeChapter = await chapters.getActiveChapter(ownerId);
    const created = await texts.create(ownerId, {
      rawText: text,
      targetBookId: activeChapter?.bookId ?? null,
      targetChapterId: activeChapter?.id ?? null,
      createdAt: now(),
    });
    logger.info("текст диктовки сохранён", {
      status: "unconfirmed",
      formatStatus: created.formatStatus,
      textId: created.id,
      chars: text.length,
      hasTarget: activeChapter !== null,
    });
    return created;
  }

  async function listActive(ownerId: string): Promise<DictationText[]> {
    return activeDictationTexts(await texts.listActive(ownerId));
  }

  async function get(
    ownerId: string,
    textId: string,
  ): Promise<DictationText | null> {
    const text = await texts.findById(ownerId, textId);
    if (text === null || !isActiveDictationText(text)) {
      return null;
    }
    return text;
  }

  async function rename(
    ownerId: string,
    textId: string,
    rawTitle: string | null,
  ): Promise<DictationText | null> {
    const title = normalizeDictationTitle(rawTitle);
    const renamed = await texts.renameTitle(ownerId, textId, title, now());
    if (renamed === null) {
      return null;
    }
    logger.info("название черновика изменено", {
      status: "renamed",
      textId,
      hasTitle: renamed.title !== null,
    });
    return renamed;
  }

  async function searchActive(
    ownerId: string,
    rawQuery: string | undefined,
  ): Promise<DictationText[]> {
    const query = normalizeDictationSearchQuery(rawQuery);
    if (query === "") {
      return listActive(ownerId);
    }
    return activeDictationTexts(await texts.searchActive(ownerId, query));
  }

  async function saveDraft(
    ownerId: string,
    textId: string,
  ): Promise<DictationText | null> {
    const draft = await texts.markDraft(ownerId, textId, now());
    if (draft === null) {
      return null;
    }
    logger.info("текст диктовки переведён в черновик", {
      status: "draft",
      textId,
    });
    return draft;
  }

  async function requestFormat(
    ownerId: string,
    textId: string,
  ): Promise<DictationText | null> {
    const requested = await texts.requestFormat(ownerId, textId, now());
    if (requested === null) {
      return null;
    }
    logger.info("форматирование текста диктовки запрошено", {
      status: "format_requested",
      formatStatus: requested.formatStatus,
      textId,
    });
    if (requested.formatStatus === "queued") {
      notifyFormatQueue(textId);
    }
    return requested;
  }

  async function confirm(
    ownerId: string,
    textId: string,
    input: ConfirmDictationTextInput,
  ): Promise<DictationConfirmOutcome> {
    const key = `${ownerId}:${textId}`;
    const text = await texts.findById(ownerId, textId);
    if (text === null || text.deletedAt !== null) {
      logger.warn("подтверждение текста: запись не найдена", {
        status: "not_found",
      });
      throw new DictationTextNotFoundError();
    }
    // Повтор уже подтверждённой записи возвращает сохранённый результат даже
    // с другим ключом/запросом и не проверяет вариант заново: текст очищен.
    if (isConfirmedDictationText(text)) {
      return savedOutcome(ownerId, text);
    }
    if (text.confirmedAt !== null) {
      return resolveLostClaim(ownerId, textId, key);
    }
    if (!isActiveDictationText(text)) {
      throw new DictationTextNotFoundError();
    }

    if (
      input.variant === "formatted" &&
      !isFormattedDictationTextReady(text)
    ) {
      logger.warn("подтверждение текста: форматирование не готово", {
        status: "format_not_ready",
        textId,
      });
      throw new FormatNotReadyError();
    }
    const resolved = resolveDictationTextVariant(text, input.variant);
    const addition = resolved?.trim() ?? "";
    if (addition === "") {
      if (input.variant === "formatted") {
        logger.warn("подтверждение текста: форматирование не готово", {
          status: "format_not_ready",
          textId,
        });
        throw new FormatNotReadyError();
      }
      logger.warn("подтверждение текста: пустой текст", {
        status: "empty_result",
        textId,
      });
      throw new EmptyDictationTextError();
    }

    const explicitChapterId = input.chapterId ?? null;
    if (explicitChapterId !== null) {
      // Чужая и несуществующая глава дают одинаковый NotFoundError без id,
      // названий и текста; проверка идёт до захвата подтверждения.
      await chapters.getChapter(ownerId, explicitChapterId);
    }
    const chapterId = explicitChapterId ?? text.targetChapterId;
    if (chapterId === null) {
      return saveDraftOutcome(ownerId, textId, key);
    }

    const claimedAt = now();
    const claimed = await texts.claimConfirmation(ownerId, textId, claimedAt);
    if (claimed === null) {
      return resolveLostClaim(ownerId, textId, key);
    }

    const work = performConfirmation({
      ownerId,
      textId,
      claimedAt,
      addition,
      variant: input.variant,
      chapterId,
      explicitChapter: explicitChapterId !== null,
      key,
    });
    inFlightConfirmations.set(key, work);
    try {
      return await work;
    } finally {
      if (inFlightConfirmations.get(key) === work) {
        inFlightConfirmations.delete(key);
      }
    }
  }

  async function remove(ownerId: string, textId: string): Promise<boolean> {
    const removed = await texts.softDelete(ownerId, textId, now());
    if (removed) {
      logger.info("текст диктовки удалён", {
        status: "deleted",
        textId,
      });
    }
    return removed;
  }

  return {
    createFromAsr,
    listActive,
    get,
    rename,
    searchActive,
    saveDraft,
    requestFormat,
    confirm,
    remove,
  };
}
