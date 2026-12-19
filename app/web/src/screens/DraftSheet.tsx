/**
 * Нижняя шторка «Просмотр черновика» (specs/009-tma-prototype-redesign
 * plan.md §7.4, T-013).
 *
 * Открывается по «Открыть» или «Записать» (когда у карточки нет цели) и
 * работает поверх `BottomSheet`: бейджи состояния и статуса форматирования,
 * целевая книга/глава, метаданные времени, редактируемое название
 * (`PATCH /api/dictation/texts/:textId`), выбор книги и главы из существующих
 * API, переключатель «Исходный»/«Отформатированный» (`SegmentedTabs`,
 * недоступный вариант поясняется), полный текст в прокручиваемом блоке
 * `.drafts__full-text` без обрезки, «Отформатировать»/«Повторить
 * форматирование» (`POST .../format`, `202`), «Сохранить в черновик»,
 * «Удалить» с инлайн-подтверждением «Удалить?»/«Да»/«Отмена» и «Записать в
 * главу» — единственное явное подтверждение записи (`POST .../confirm` с
 * выбранными `variant` и явным `chapterId`, если глава выбрана).
 *
 * Выбор книги/главы не пишется в запись до подтверждения: он существует
 * только в состоянии шторки и уходит в `confirm` как `chapterId`. Если цель
 * записи отсутствует/удалена, подтверждение без явной главы даёт `draft_saved`
 * с русским сообщением сервера и оставляет черновик; `appended` обновляет
 * главу/структуру и убирает запись из списка. Все мутирующие POST идут под
 * `Idempotency-Key` на логическую попытку: повтор после `409`/`503`/сети
 * переиспользует ключ, а двойное нажатие защищено синхронным guard и
 * `pending`. Тексты выводятся только текстом React-узлов, без небезопасной
 * вставки разметки.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type {
  ApiChapterText,
  ApiDictationFormatStatus,
  ApiDictationTextState,
  ApiDictationTextVariant,
  ChapterStructure,
  ChapterTextResponse,
  DictationTextDetail,
  DictationTextDetailResponse,
  DictationTextListItem,
  DictationTextsListResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import {
  useBooksApi,
  useChaptersApi,
  useDictationTextsApi,
} from "../api/context";
import {
  dictationTextQueryKey,
  dictationTextsQueryKey,
} from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import { BottomSheet } from "../components/BottomSheet";
import { StatusBadge, type BadgeTone } from "../components/Badge";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { InlineConfirm } from "../components/InlineConfirm";
import { ErrorState, Loading } from "../components/States";
import { SegmentedTabs } from "../components/Tabs";

/** Интервал опроса списка и открытой шторки при `queued`/`running`. */
export const DRAFTS_POLL_INTERVAL_MS = 1_000;

export const LOAD_FAILED_MESSAGE =
  "Не удалось загрузить черновики. Попробуйте ещё раз.";
export const DETAIL_FAILED_MESSAGE =
  "Не удалось загрузить текст. Попробуйте ещё раз.";
export const RENAME_FAILED_MESSAGE =
  "Не удалось сохранить название. Попробуйте ещё раз.";
export const FORMAT_REQUEST_FAILED_MESSAGE =
  "Не удалось запустить форматирование. Попробуйте ещё раз.";
export const DRAFT_FAILED_MESSAGE =
  "Не удалось сохранить текст в черновик. Попробуйте ещё раз.";
export const CONFIRM_FAILED_MESSAGE =
  "Не удалось записать текст в главу. Попробуйте ещё раз.";
export const DELETE_FAILED_MESSAGE =
  "Не удалось удалить текст. Попробуйте ещё раз.";
export const BOOKS_FAILED_MESSAGE =
  "Не удалось загрузить книги. Попробуйте ещё раз.";
export const CHAPTERS_FAILED_MESSAGE =
  "Не удалось загрузить главы. Попробуйте ещё раз.";
export const FORMAT_NOT_READY_MESSAGE =
  "Отформатированный текст ещё не готов.";
export const BUSY_MESSAGE = "Дождитесь окончания обработки.";
export const NOT_FOUND_MESSAGE =
  "Запись не найдена среди ваших черновиков.";
export const DRAFT_SAVED_NOTICE = "Текст сохранён в черновик.";
export const TEXT_DELETED_NOTICE = "Текст удалён.";
export const NO_TITLE_LABEL = "Без названия";
export const NO_TARGET_LABEL = "Цель не выбрана";

const STATUS_UNCONFIRMED = "Не подтверждено";
const STATUS_DRAFT = "Черновик";
const STATUS_QUEUED = "В очереди на форматирование";
const STATUS_RUNNING = "Форматируется…";
const STATUS_READY = "Готово: выберите вариант";
const STATUS_FAILED = "Ошибка форматирования";

type DraftAction = "rename" | "format" | "draft" | "confirm" | "delete";

export type DraftStatusTone =
  | "unconfirmed"
  | "busy"
  | "ready"
  | "failed"
  | "draft";

function badgeTone(tone: DraftStatusTone): BadgeTone {
  switch (tone) {
    case "busy":
      return "busy";
    case "ready":
      return "success";
    case "failed":
      return "danger";
    case "unconfirmed":
      return "active";
    default:
      return "neutral";
  }
}

/** Тон статуса задания для оформления карточки и шторки в обеих темах. */
export function formatStatusTone(
  formatStatus: ApiDictationFormatStatus,
): DraftStatusTone {
  switch (formatStatus) {
    case "queued":
    case "running":
      return "busy";
    case "ready":
      return "ready";
    case "failed":
      return "failed";
    default:
      return "unconfirmed";
  }
}

export interface DraftStatusInfo {
  readonly primary: string;
  readonly stage: string | null;
  readonly tone: DraftStatusTone;
  readonly stageTone: DraftStatusTone | null;
}

/** Подписи состояния и этапа по таблице §4.1 плана и их тона. */
export function statusLabels(
  state: ApiDictationTextState,
  formatStatus: ApiDictationFormatStatus,
): DraftStatusInfo {
  const stage =
    formatStatus === "idle"
      ? null
      : formatStatus === "queued"
        ? STATUS_QUEUED
        : formatStatus === "running"
          ? STATUS_RUNNING
          : formatStatus === "ready"
            ? STATUS_READY
            : STATUS_FAILED;
  if (state === "draft") {
    return {
      primary: STATUS_DRAFT,
      stage,
      tone: "draft",
      stageTone: stage === null ? null : formatStatusTone(formatStatus),
    };
  }
  return {
    primary: stage ?? STATUS_UNCONFIRMED,
    stage: null,
    tone: formatStatusTone(formatStatus),
    stageTone: null,
  };
}

/** Название черновика с UI-фолбэком «Без названия» при `null`/пустом. */
export function draftTitleLabel(title: string | null): string {
  const trimmed = title?.trim() ?? "";
  return trimmed === "" ? NO_TITLE_LABEL : trimmed;
}

/** Подпись цели записи для карточки и шторки. */
export function draftTargetLabel(
  target: DictationTextListItem["target"],
): string {
  if (target === null) {
    return NO_TARGET_LABEL;
  }
  return `Целевая глава: ${target.chapterTitle}`;
}

const DRAFT_DATE_FORMATTER = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/** Детерминированная подпись времени для карточки и метаданных шторки. */
export function formatDraftMoment(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return DRAFT_DATE_FORMATTER.format(date);
}

/** Бейджи состояния/статуса форматирования: `StatusBadge` с тонами. */
export function DraftStatusBadges({
  state,
  formatStatus,
}: {
  state: ApiDictationTextState;
  formatStatus: ApiDictationFormatStatus;
}): ReactNode {
  const status = statusLabels(state, formatStatus);
  return (
    <div className="drafts__badges">
      <StatusBadge
        tone={badgeTone(status.tone)}
        className={`drafts__status drafts__status--${status.tone}`}
      >
        {status.primary}
      </StatusBadge>
      {status.stage !== null && status.stageTone !== null ? (
        <StatusBadge
          tone={badgeTone(status.stageTone)}
          dot={false}
          className={`drafts__stage drafts__stage--${status.stageTone}`}
        >
          {status.stage}
        </StatusBadge>
      ) : null}
    </div>
  );
}

/** Русская ошибка действия без технических кодов провайдера. */
export function describeDraftActionError(
  error: unknown,
  fallback: string,
): string {
  if (error instanceof ApiError && error.status === 409) {
    if (error.code === "format_not_ready") {
      return FORMAT_NOT_READY_MESSAGE;
    }
    if (error.code === "chapter_busy" || error.code === "busy") {
      return BUSY_MESSAGE;
    }
  }
  return describeError(error, fallback);
}

/** Актуальная запись списка после ответа `rename`/`format`/`draft`/`confirm`. */
export function listItemFromDetail(
  item: DictationTextListItem,
  text: DictationTextDetail,
): DictationTextListItem {
  return {
    ...item,
    title: text.title,
    state: text.state,
    formatStatus: text.formatStatus,
    hasFormatted:
      text.formattedText !== null && text.formattedText.trim() !== "",
    target: text.target,
    updatedAt: text.updatedAt,
  };
}

/**
 * Точечно обновляет запись во всех кэшах списков (с любым `q` и счётчик в
 * меню по префиксу `["dictation-texts"]`) и её детали.
 */
export function applyDraftUpdate(
  queryClient: QueryClient,
  text: DictationTextDetail,
): void {
  queryClient.setQueriesData<DictationTextsListResponse>(
    { queryKey: dictationTextsQueryKey },
    (current) => {
      if (!current) {
        return current;
      }
      return {
        items: current.items.map((entry) =>
          entry.id === text.id ? listItemFromDetail(entry, text) : entry,
        ),
      };
    },
  );
  queryClient.setQueryData<DictationTextDetailResponse>(
    dictationTextQueryKey(text.id),
    { text },
  );
}

/** Убирает подтверждённую или удалённую запись из списков и кэша деталей. */
export function removeDraftFromCaches(
  queryClient: QueryClient,
  textId: string,
): void {
  queryClient.setQueriesData<DictationTextsListResponse>(
    { queryKey: dictationTextsQueryKey },
    (current) => {
      if (!current) {
        return current;
      }
      return {
        items: current.items.filter((entry) => entry.id !== textId),
      };
    },
  );
  queryClient.removeQueries({ queryKey: dictationTextQueryKey(textId) });
}

/** Инвалидация всех списков и счётчика по префиксу `["dictation-texts"]`. */
export function invalidateDraftLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: dictationTextsQueryKey });
}

/**
 * Кладёт подтверждённую главу и объём в кэш: экран «Глава» и структура книги
 * показывают результат без повторного `GET`, если уже были открыты.
 */
export function putConfirmedDraftChapter(
  queryClient: QueryClient,
  chapter: ApiChapterText,
  bookId: string | undefined,
  addedWords: number,
): void {
  queryClient.setQueryData<ChapterTextResponse>(
    queryKeys.chapter(chapter.id),
    (previous) => (previous ? { ...previous, chapter } : previous),
  );
  if (bookId === undefined) {
    return;
  }
  const structure = queryClient.getQueryData<ChapterStructure>(
    queryKeys.structure(bookId),
  );
  if (!structure) {
    return;
  }
  const previousWords =
    structure.chapters.find((entry) => entry.id === chapter.id)?.wordCount ??
    chapter.wordCount;
  queryClient.setQueryData<ChapterStructure>(queryKeys.structure(bookId), {
    ...structure,
    chapters: structure.chapters.map((entry) =>
      entry.id === chapter.id
        ? { ...entry, wordCount: chapter.wordCount }
        : entry,
    ),
    totalWords: Math.max(
      0,
      structure.totalWords +
        Math.max(addedWords, chapter.wordCount - previousWords),
    ),
  });
}

function variantUnavailableHint(
  formatStatus: ApiDictationFormatStatus,
): string {
  switch (formatStatus) {
    case "queued":
      return "Текст в очереди на форматирование — отформатированный вариант пока недоступен.";
    case "running":
      return "Текст форматируется — отформатированный вариант пока недоступен.";
    case "failed":
      return "Форматирование не удалось — повторите его, чтобы открыть отформатированный вариант.";
    case "ready":
      return "Отформатированный текст недоступен.";
    default:
      return "Отформатированный вариант появится после форматирования.";
  }
}

export interface DraftSheetProps {
  /** Актуальная запись списка (обновляется опросом без перезагрузки). */
  item: DictationTextListItem;
  /** Закрытие шторки: кнопка, фон, Escape или успешное удаление/запись. */
  onClose: () => void;
  /** Уведомление экрана (Toast) после успешных действий. */
  onNotice: (message: string | null) => void;
}

/**
 * Шторка «Просмотр черновика»: данные деталей, книг и глав читаются через
 * существующие API; действия меняют кэши списков/деталей/счётчика и главы.
 */
export function DraftSheet({
  item,
  onClose,
  onNotice,
}: DraftSheetProps): ReactNode {
  const api = useDictationTextsApi();
  const booksApi = useBooksApi();
  const chaptersApi = useChaptersApi();
  const queryClient = useQueryClient();
  const fieldId = useId();
  const titleInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(
    null,
  );

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title ?? "");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [variant, setVariant] = useState<ApiDictationTextVariant>("raw");
  const [bookChoice, setBookChoice] = useState<string | null>(null);
  const [explicitChapterId, setExplicitChapterId] = useState<string | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingAction, setPendingAction] = useState<DraftAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  const pendingRef = useRef(false);
  const actionKeyRef = useRef<{ action: string; key: string } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
    }
  }, [editingTitle]);

  const detailQuery = useQuery({
    queryKey: dictationTextQueryKey(item.id),
    queryFn: ({ signal }) => api.detail(item.id, { signal }),
    refetchInterval: (query) => {
      const dataStatus = query.state.data?.text.formatStatus;
      const active =
        item.formatStatus === "queued" ||
        item.formatStatus === "running" ||
        dataStatus === "queued" ||
        dataStatus === "running";
      return active ? DRAFTS_POLL_INTERVAL_MS : false;
    },
  });

  const detail = detailQuery.data?.text ?? null;
  const detailNotFound = detailQuery.isError && isNotFound(detailQuery.error);

  const syncSignature = `${item.formatStatus}|${item.hasFormatted}`;
  const lastSyncRef = useRef(syncSignature);
  useEffect(() => {
    if (lastSyncRef.current === syncSignature) {
      return;
    }
    lastSyncRef.current = syncSignature;
    void detailQuery.refetch();
  }, [syncSignature, detailQuery.refetch]);

  useEffect(() => {
    if (!detailNotFound) {
      return;
    }
    setMissing(true);
    invalidateDraftLists(queryClient);
  }, [detailNotFound, queryClient]);

  const booksQuery = useQuery({
    queryKey: queryKeys.books,
    queryFn: ({ signal }) => booksApi.list({ signal }),
  });
  const books = booksQuery.data?.books ?? [];
  const targetBookId = item.target?.bookId ?? null;
  const targetBookAvailable =
    targetBookId !== null &&
    (booksQuery.isPending || books.some((book) => book.id === targetBookId));
  const effectiveBookId =
    bookChoice ??
    (targetBookAvailable ? targetBookId : null) ??
    booksQuery.data?.activeBookId ??
    books[0]?.id ??
    null;

  const chaptersQuery = useQuery({
    queryKey: queryKeys.structure(effectiveBookId ?? ""),
    queryFn: ({ signal }) =>
      chaptersApi.structure(effectiveBookId ?? "", { signal }),
    enabled: effectiveBookId !== null,
  });
  const chapters = chaptersQuery.data?.chapters ?? [];
  const targetChapterAvailable =
    item.target !== null &&
    item.target.bookId === effectiveBookId &&
    (chaptersQuery.isPending ||
      chapters.some((chapter) => chapter.id === item.target?.chapterId));
  const selectedChapterValue =
    explicitChapterId ??
    (targetChapterAvailable ? item.target?.chapterId ?? "" : "");
  const targetStillSelected =
    explicitChapterId === null &&
    item.target !== null &&
    effectiveBookId === item.target.bookId &&
    targetChapterAvailable;

  const explicitChapter =
    explicitChapterId === null
      ? null
      : chapters.find((chapter) => chapter.id === explicitChapterId) ?? null;
  const selectedBook =
    effectiveBookId === null
      ? null
      : books.find((book) => book.id === effectiveBookId) ?? null;
  const targetSummaryTitle =
    explicitChapter !== null
      ? explicitChapter.title
      : targetStillSelected
        ? item.target?.chapterTitle ?? null
        : null;
  const targetSummaryBook =
    explicitChapter !== null
      ? selectedBook?.title ?? null
      : targetStillSelected
        ? item.target?.bookTitle ?? null
        : null;

  const hasFormattedDetail =
    detail !== null &&
    detail.formattedText !== null &&
    detail.formattedText.trim() !== "";
  const formattedAvailable =
    item.formatStatus === "ready" &&
    (item.hasFormatted || hasFormattedDetail);
  const effectiveVariant: ApiDictationTextVariant =
    variant === "formatted" && formattedAvailable ? "formatted" : "raw";

  const pending = pendingAction !== null;
  const chapterRequired =
    bookChoice !== null &&
    explicitChapterId === null &&
    bookChoice !== item.target?.bookId;

  const actionKeyFor = (action: string): string => {
    if (actionKeyRef.current?.action === action) {
      return actionKeyRef.current.key;
    }
    const key = newIdempotencyKey();
    actionKeyRef.current = { action, key };
    return key;
  };

  const beginAction = (action: DraftAction): boolean => {
    if (pendingRef.current) {
      return false;
    }
    pendingRef.current = true;
    setPendingAction(action);
    setActionError(null);
    setNotice(null);
    onNotice(null);
    return true;
  };

  const finishAction = (): void => {
    pendingRef.current = false;
    if (mountedRef.current) {
      setPendingAction(null);
    }
  };

  const markMissing = (): void => {
    if (mountedRef.current) {
      setMissing(true);
    }
    invalidateDraftLists(queryClient);
  };

  const saveTitle = async (): Promise<void> => {
    if (!beginAction("rename")) {
      return;
    }
    const normalized = titleDraft.trim() === "" ? null : titleDraft;
    setRenameError(null);
    try {
      const response = await api.rename(item.id, normalized);
      actionKeyRef.current = null;
      applyDraftUpdate(queryClient, response.text);
      invalidateDraftLists(queryClient);
      if (mountedRef.current) {
        setEditingTitle(false);
        setTitleDraft(response.text.title ?? "");
      }
    } catch (failure) {
      if (isNotFound(failure)) {
        markMissing();
      } else if (mountedRef.current) {
        setRenameError(describeError(failure, RENAME_FAILED_MESSAGE));
      }
    } finally {
      finishAction();
    }
  };

  const runFormat = async (): Promise<void> => {
    if (!beginAction("format")) {
      return;
    }
    const key = actionKeyFor(`format:${item.id}:${item.formatStatus}`);
    try {
      const response = await api.format(item.id, key);
      actionKeyRef.current = null;
      applyDraftUpdate(queryClient, response.text);
      invalidateDraftLists(queryClient);
    } catch (failure) {
      if (isNotFound(failure)) {
        markMissing();
      } else if (mountedRef.current) {
        setActionError(
          describeDraftActionError(failure, FORMAT_REQUEST_FAILED_MESSAGE),
        );
      }
    } finally {
      finishAction();
    }
  };

  const runSaveDraft = async (): Promise<void> => {
    if (!beginAction("draft")) {
      return;
    }
    const key = actionKeyFor(`draft:${item.id}`);
    try {
      const response = await api.saveDraft(item.id, key);
      actionKeyRef.current = null;
      applyDraftUpdate(queryClient, response.text);
      invalidateDraftLists(queryClient);
      if (mountedRef.current) {
        setNotice(DRAFT_SAVED_NOTICE);
      }
    } catch (failure) {
      if (isNotFound(failure)) {
        markMissing();
      } else if (mountedRef.current) {
        setActionError(describeDraftActionError(failure, DRAFT_FAILED_MESSAGE));
      }
    } finally {
      finishAction();
    }
  };

  const runConfirm = async (): Promise<void> => {
    if (chapterRequired) {
      return;
    }
    if (!beginAction("confirm")) {
      return;
    }
    const chapterId = explicitChapterId ?? undefined;
    const variantToSend = effectiveVariant;
    const key = actionKeyFor(
      `confirm:${item.id}:${variantToSend}:${chapterId ?? "target"}`,
    );
    try {
      const response = await api.confirm(
        item.id,
        {
          variant: variantToSend,
          ...(chapterId === undefined ? {} : { chapterId }),
        },
        key,
      );
      actionKeyRef.current = null;
      if (response.kind === "appended") {
        const bookId =
          chapterId === undefined
            ? item.target?.bookId
            : effectiveBookId ?? undefined;
        removeDraftFromCaches(queryClient, item.id);
        putConfirmedDraftChapter(
          queryClient,
          response.chapter,
          bookId,
          response.addedWords,
        );
        invalidateDraftLists(queryClient);
        onNotice(`Текст записан в главу «${response.chapter.title}».`);
        onClose();
        return;
      }
      applyDraftUpdate(queryClient, response.text);
      invalidateDraftLists(queryClient);
      if (mountedRef.current) {
        setNotice(response.message);
      }
    } catch (failure) {
      if (isNotFound(failure)) {
        markMissing();
      } else if (mountedRef.current) {
        setActionError(
          describeDraftActionError(failure, CONFIRM_FAILED_MESSAGE),
        );
      }
    } finally {
      finishAction();
    }
  };

  const runDelete = async (): Promise<void> => {
    if (!beginAction("delete")) {
      return;
    }
    try {
      await api.remove(item.id);
      actionKeyRef.current = null;
      removeDraftFromCaches(queryClient, item.id);
      invalidateDraftLists(queryClient);
      onNotice(TEXT_DELETED_NOTICE);
      onClose();
    } catch (failure) {
      if (isNotFound(failure)) {
        markMissing();
      } else if (mountedRef.current) {
        setActionError(describeError(failure, DELETE_FAILED_MESSAGE));
      }
    } finally {
      finishAction();
    }
  };

  const titleLabel = draftTitleLabel(item.title);
  const titleFieldId = `${fieldId}-title`;
  const bookFieldId = `${fieldId}-book`;
  const chapterFieldId = `${fieldId}-chapter`;
  const variantHintId = `${fieldId}-variant-hint`;
  return (
    <BottomSheet
      open
      title="Просмотр черновика"
      onClose={onClose}
      className="draft-sheet"
    >
      {missing ? (
        <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
      ) : (
        <div className="drafts__sheet">
          <div className="drafts__sheet-head">
            <DraftStatusBadges
              state={item.state}
              formatStatus={item.formatStatus}
            />
            <p className="drafts__sheet-target">
              {targetSummaryTitle === null
                ? NO_TARGET_LABEL
                : `Целевая глава: ${targetSummaryTitle}`}
            </p>
            {targetSummaryBook !== null ? (
              <p className="drafts__sheet-book">Книга: {targetSummaryBook}</p>
            ) : null}
            <p className="drafts__sheet-meta">
              Создан:{" "}
              <time dateTime={item.createdAt}>
                {formatDraftMoment(item.createdAt)}
              </time>
              {" · "}
              Изменён:{" "}
              <time dateTime={item.updatedAt}>
                {formatDraftMoment(item.updatedAt)}
              </time>
            </p>
          </div>

          <div className="drafts__rename-block">
            {editingTitle ? (
              <div className="drafts__rename">
                <div id={titleFieldId}>
                  <Field
                    label="Название черновика"
                    value={titleDraft}
                    onChange={(value) => {
                      setTitleDraft(value);
                      setRenameError(null);
                    }}
                    placeholder="Название черновика…"
                    disabled={pendingAction === "rename"}
                    error={renameError ?? undefined}
                    inputRef={titleInputRef}
                  />
                </div>
                <div className="drafts__rename-actions">
                  <Button
                    loading={pendingAction === "rename"}
                    disabled={pending && pendingAction !== "rename"}
                    onClick={() => {
                      void saveTitle();
                    }}
                  >
                    Сохранить
                  </Button>
                </div>
              </div>
            ) : (
              <div className="drafts__title-row">
                <h3 className="drafts__sheet-title">{titleLabel}</h3>
                <Button
                  variant="secondary"
                  className="drafts__rename-trigger"
                  disabled={pending}
                  onClick={() => {
                    setEditingTitle(true);
                    setTitleDraft(item.title ?? "");
                    setRenameError(null);
                    setActionError(null);
                    setNotice(null);
                  }}
                >
                  Изменить название
                </Button>
              </div>
            )}
          </div>

          <div className="drafts__selects">
            {booksQuery.isPending ? <Loading label="Загрузка книг…" /> : null}
            {booksQuery.isError ? (
              <div className="state state--error" role="alert">
                <p className="state__text">
                  {describeError(booksQuery.error, BOOKS_FAILED_MESSAGE)}
                </p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    void booksQuery.refetch();
                  }}
                >
                  Повторить
                </Button>
              </div>
            ) : null}
            {booksQuery.isSuccess && books.length === 0 ? (
              <p className="field__hint">Книг пока нет.</p>
            ) : null}
            {booksQuery.isSuccess && books.length > 0 ? (
              <>
                <label className="field__label" htmlFor={bookFieldId}>
                  Книга
                </label>
                <select
                  id={bookFieldId}
                  className="field__control"
                  value={effectiveBookId ?? ""}
                  disabled={pending}
                  onChange={(event) => {
                    actionKeyRef.current = null;
                    setBookChoice(event.target.value);
                    setExplicitChapterId(null);
                    setActionError(null);
                    setNotice(null);
                  }}
                >
                  {books.map((book) => (
                    <option key={book.id} value={book.id}>
                      {book.title}
                    </option>
                  ))}
                </select>
              </>
            ) : null}

            {effectiveBookId !== null && chaptersQuery.isPending ? (
              <Loading label="Загрузка глав…" />
            ) : null}
            {effectiveBookId !== null && chaptersQuery.isError ? (
              <div className="state state--error" role="alert">
                <p className="state__text">
                  {describeError(chaptersQuery.error, CHAPTERS_FAILED_MESSAGE)}
                </p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    void chaptersQuery.refetch();
                  }}
                >
                  Повторить
                </Button>
              </div>
            ) : null}
            {effectiveBookId !== null &&
            chaptersQuery.isSuccess &&
            chapters.length === 0 ? (
              <p className="field__hint">В книге пока нет глав.</p>
            ) : null}
            {chapters.length > 0 ? (
              <>
                <label className="field__label" htmlFor={chapterFieldId}>
                  Глава
                </label>
                <select
                  id={chapterFieldId}
                  className="field__control"
                  value={selectedChapterValue}
                  disabled={pending}
                  onChange={(event) => {
                    actionKeyRef.current = null;
                    const next = event.target.value;
                    setExplicitChapterId(next === "" ? null : next);
                    setActionError(null);
                    setNotice(null);
                  }}
                >
                  <option value="">Выберите главу</option>
                  {chapters.map((chapter) => (
                    <option key={chapter.id} value={chapter.id}>
                      {chapter.title}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
          </div>

          <div className="drafts__variant">
            <SegmentedTabs
              items={[
                { id: "raw", label: "Исходный" },
                {
                  id: "formatted",
                  label: "Отформатированный",
                  disabled: !formattedAvailable,
                },
              ]}
              value={effectiveVariant}
              onChange={(id) => {
                actionKeyRef.current = null;
                setVariant(id as ApiDictationTextVariant);
                setActionError(null);
                setNotice(null);
              }}
              ariaLabel="Вариант текста"
              className="drafts__variant-tabs"
            />
            {!formattedAvailable ? (
              <p className="drafts__variant-hint" id={variantHintId}>
                {variantUnavailableHint(item.formatStatus)}
              </p>
            ) : null}
          </div>

          {detailQuery.isPending ? <Loading label="Загрузка текста…" /> : null}
          {detailQuery.isError && !detailNotFound ? (
            <div className="state state--error" role="alert">
              <p className="state__text">
                {describeError(detailQuery.error, DETAIL_FAILED_MESSAGE)}
              </p>
              <Button
                variant="secondary"
                loading={detailQuery.isFetching}
                onClick={() => {
                  void detailQuery.refetch();
                }}
              >
                Повторить
              </Button>
            </div>
          ) : null}
          {detail !== null ? (
            <div
              className="drafts__full-text"
              data-variant={effectiveVariant}
            >
              {effectiveVariant === "formatted"
                ? detail.formattedText ?? ""
                : detail.rawText}
            </div>
          ) : null}

          <div className="drafts__sheet-actions">
            {item.formatStatus === "idle" || item.formatStatus === "failed" ? (
              <Button
                variant="secondary"
                loading={pendingAction === "format"}
                disabled={pending && pendingAction !== "format"}
                onClick={() => {
                  void runFormat();
                }}
              >
                {item.formatStatus === "failed"
                  ? "Повторить форматирование"
                  : "Отформатировать"}
              </Button>
            ) : null}
            {item.state === "unconfirmed" ? (
              <Button
                variant="secondary"
                loading={pendingAction === "draft"}
                disabled={pending && pendingAction !== "draft"}
                onClick={() => {
                  void runSaveDraft();
                }}
              >
                Сохранить в черновик
              </Button>
            ) : null}
          </div>

          {confirmDelete ? (
            <InlineConfirm
              pending={pendingAction === "delete"}
              onConfirm={() => {
                void runDelete();
              }}
              onCancel={() => {
                if (pendingAction !== "delete") {
                  setConfirmDelete(false);
                }
              }}
            />
          ) : null}

          <div className="drafts__sheet-actions">
            {confirmDelete ? null : (
              <Button
                variant="danger"
                loading={pendingAction === "delete"}
                disabled={pending}
                onClick={() => {
                  setConfirmDelete(true);
                  setActionError(null);
                  setNotice(null);
                }}
              >
                Удалить
              </Button>
            )}
            <Button
              loading={pendingAction === "confirm"}
              disabled={
                (pending && pendingAction !== "confirm") || chapterRequired
              }
              onClick={() => {
                void runConfirm();
              }}
            >
              Записать в главу
            </Button>
          </div>

          {actionError !== null ? (
            <p className="field__error drafts__sheet-error" role="alert">
              {actionError}
            </p>
          ) : null}
          {notice !== null ? (
            <p className="drafts__sheet-notice" role="status">
              {notice}
            </p>
          ) : null}
        </div>
      )}
    </BottomSheet>
  );
}
