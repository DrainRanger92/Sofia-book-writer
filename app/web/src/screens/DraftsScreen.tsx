/**
 * Экран «Черновики» (specs/007-dictation-drafts/plan.md §4.1, §7.3, 007/T-006).
 *
 * Открывается по `/drafts` и показывает единый список не подтверждённых
 * текстов и черновиков владельца (`GET /api/dictation/texts`). У каждого
 * элемента видны подпись этапа/статуса по таблице §4.1, цель «Целевая глава:
 * …» или признак «Черновик», превью и раскрытие полного текста через `GET
 * /api/dictation/texts/:textId` в `<details>` без обрезки (прокрутка).
 *
 * Действия с одним элементом — «Отформатировать»/«Повторить форматирование»,
 * «Записать в главу» (в целевую или выбранную книгу/главу), «Сохранить в
 * черновик» и «Удалить» — меняют только свою запись в кэше и не теряют
 * остальные. Пока запрос идёт, кнопки этого элемента заблокированы; мутирующие
 * POST идут под `Idempotency-Key` на логическую попытку: ключ переиспользуется
 * при повторе после ошибки и сбрасывается при смене действия и после успеха.
 *
 * Пока в списке есть `queued`/`running`, TanStack Query опрашивает список
 * (`refetchInterval`) без полной перезагрузки; без активных задач опрос
 * останавливается. `404`/чужая запись даёт «Не найдено.» без названий, текста и
 * id и без повтора. Тексты выводятся только как текст React-узлов, без
 * небезопасной вставки разметки.
 */
import { useId, useRef, useState, type ReactNode } from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type {
  ApiChapterText,
  ApiDictationFormatStatus,
  ApiDictationTextState,
  ApiDictationTextVariant,
  ChapterStructure,
  ChapterTextResponse,
  DictationTextConfirmResponse,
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
import {
  Button,
  EmptyState,
  ErrorState,
  Header,
  Loading,
  Screen,
  Toast,
} from "../components";
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import { PATHS } from "../paths";

/** Интервал опроса списка, пока есть задачи форматирования `queued`/`running`. */
export const DRAFTS_POLL_INTERVAL_MS = 1_000;

const LOAD_FAILED_MESSAGE =
  "Не удалось загрузить черновики. Попробуйте ещё раз.";
const DETAIL_FAILED_MESSAGE =
  "Не удалось загрузить текст. Попробуйте ещё раз.";
const FORMAT_REQUEST_FAILED_MESSAGE =
  "Не удалось запустить форматирование. Попробуйте ещё раз.";
const DRAFT_FAILED_MESSAGE =
  "Не удалось сохранить текст в черновик. Попробуйте ещё раз.";
const CONFIRM_FAILED_MESSAGE =
  "Не удалось записать текст в главу. Попробуйте ещё раз.";
const DELETE_FAILED_MESSAGE = "Не удалось удалить текст. Попробуйте ещё раз.";
const BOOKS_FAILED_MESSAGE =
  "Не удалось загрузить книги. Попробуйте ещё раз.";
const CHAPTERS_FAILED_MESSAGE =
  "Не удалось загрузить главы. Попробуйте ещё раз.";
const FORMAT_NOT_READY_MESSAGE = "Отформатированный текст ещё не готов.";
const BUSY_MESSAGE = "Дождитесь окончания обработки.";
const NOT_FOUND_MESSAGE = "Запись не найдена среди ваших черновиков.";
const DRAFT_SAVED_NOTICE = "Текст сохранён в черновик.";
const TEXT_DELETED_NOTICE = "Текст удалён.";

const STATUS_UNCONFIRMED = "Не подтверждено";
const STATUS_DRAFT = "Черновик";
const STATUS_QUEUED = "В очереди на форматирование";
const STATUS_RUNNING = "Форматируется…";
const STATUS_READY = "Готово: выберите вариант";
const STATUS_FAILED = "Ошибка форматирования";

type DraftAction = "format" | "draft" | "confirm" | "delete";

type DraftStatusTone = "unconfirmed" | "busy" | "ready" | "failed" | "draft";

/** Тон статуса задания для оформления карточки в обеих темах. */
function formatStatusTone(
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

/** Подписи состояния и этапа по таблице §4.1 плана и их тона. */
function statusLabels(
  state: ApiDictationTextState,
  formatStatus: ApiDictationFormatStatus,
): {
  primary: string;
  stage: string | null;
  tone: DraftStatusTone;
  stageTone: DraftStatusTone | null;
} {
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

function hasActiveFormatting(items: readonly DictationTextListItem[]): boolean {
  return items.some(
    (item) => item.formatStatus === "queued" || item.formatStatus === "running",
  );
}

/** Русская ошибка действия без технических кодов провайдера. */
function describeDraftActionError(error: unknown, fallback: string): string {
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

/** Актуальная запись списка после ответа `format`/`draft`/`confirm`. */
function listItemFromDetail(
  item: DictationTextListItem,
  text: DictationTextDetail,
): DictationTextListItem {
  return {
    ...item,
    state: text.state,
    formatStatus: text.formatStatus,
    hasFormatted:
      text.formattedText !== null && text.formattedText.trim() !== "",
    target: text.target,
    updatedAt: text.updatedAt,
  };
}

/** Точечно обновляет одну запись списка и её детали, не трогая остальные. */
function applyTextUpdate(
  queryClient: QueryClient,
  text: DictationTextDetail,
): void {
  queryClient.setQueryData<DictationTextsListResponse>(
    dictationTextsQueryKey,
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

/** Убирает подтверждённую или удалённую запись из списка и кэша деталей. */
function removeTextFromCache(queryClient: QueryClient, textId: string): void {
  queryClient.setQueryData<DictationTextsListResponse>(
    dictationTextsQueryKey,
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

/**
 * Кладёт подтверждённую главу и объём в кэш: экран «Глава» и структура книги
 * показывают результат без повторного `GET`, если уже были открыты.
 */
function putConfirmedChapter(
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

export function DraftsScreen(): ReactNode {
  const api = useDictationTextsApi();
  const [notice, setNotice] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: dictationTextsQueryKey,
    queryFn: ({ signal }) => api.list({ signal }),
    refetchInterval: (query) => {
      if (query.state.status === "error") {
        return false;
      }
      const items = query.state.data?.items;
      return items !== undefined && hasActiveFormatting(items)
        ? DRAFTS_POLL_INTERVAL_MS
        : false;
    },
  });

  const notFound = listQuery.isError && isNotFound(listQuery.error);
  const items = listQuery.data?.items ?? [];

  return (
    <Screen labelledBy="drafts-title">
      <Header
        title="Черновики"
        titleId="drafts-title"
        backTo={PATHS.books}
        backLabel="Назад к книгам"
      />

      {listQuery.isPending ? <Loading label="Загрузка черновиков…" /> : null}

      {notFound ? (
        <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
      ) : null}

      {listQuery.isError && !notFound ? (
        <ErrorState
          message={describeError(listQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void listQuery.refetch();
          }}
        />
      ) : null}

      {listQuery.isSuccess && items.length === 0 ? (
        <EmptyState
          title="Черновиков пока нет"
          description="Здесь появятся не подтверждённые тексты и черновики."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              К книгам
            </Link>
          }
        />
      ) : null}

      {listQuery.isSuccess && items.length > 0 ? (
        <section className="drafts" aria-labelledby="drafts-list-title">
          <h2 className="visually-hidden" id="drafts-list-title">
            Ваши черновики
          </h2>
          <ul className="drafts__list">
            {items.map((item) => (
              <li key={item.id} className="drafts__item">
                <DraftCard item={item} onNotice={setNotice} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Toast message={notice ?? undefined} onClose={() => setNotice(null)} />
    </Screen>
  );
}

interface DraftCardProps {
  item: DictationTextListItem;
  onNotice: (message: string | null) => void;
}

/**
 * Одна запись списка: статус, цель, превью, полный текст в `<details>` и
 * действия. Своё состояние (`pending`, ошибка, ключ идемпотентности) изолирует
 * запись от соседних: действие с ней не меняет и не теряет другие элементы.
 */
function DraftCard({ item, onNotice }: DraftCardProps): ReactNode {
  const api = useDictationTextsApi();
  const booksApi = useBooksApi();
  const chaptersApi = useChaptersApi();
  const queryClient = useQueryClient();

  const [detailOpen, setDetailOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [bookChoice, setBookChoice] = useState<string | null>(null);
  const [chapterChoice, setChapterChoice] = useState<string | null>(null);
  const [customTarget, setCustomTarget] = useState(false);
  const [variant, setVariant] = useState<ApiDictationTextVariant>("raw");
  const [pendingAction, setPendingAction] = useState<DraftAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  const pendingRef = useRef(false);
  const actionKeyRef = useRef<{ action: string; key: string } | null>(null);
  const fieldId = useId();
  const statusId = `${fieldId}-status`;
  const bookFieldId = `${fieldId}-book`;
  const chapterFieldId = `${fieldId}-chapter`;
  const variantName = `${fieldId}-variant`;

  const detailQuery = useQuery({
    queryKey: dictationTextQueryKey(item.id),
    queryFn: ({ signal }) => api.detail(item.id, { signal }),
    enabled: detailOpen,
  });

  const booksQuery = useQuery({
    queryKey: queryKeys.books,
    queryFn: ({ signal }) => booksApi.list({ signal }),
    enabled: pickerOpen,
  });

  const books = booksQuery.data?.books ?? [];
  const effectiveBookId =
    bookChoice ??
    item.target?.bookId ??
    booksQuery.data?.activeBookId ??
    books[0]?.id ??
    null;

  const chaptersQuery = useQuery({
    queryKey: queryKeys.structure(effectiveBookId ?? ""),
    queryFn: ({ signal }) =>
      chaptersApi.structure(effectiveBookId ?? "", { signal }),
    enabled: pickerOpen && effectiveBookId !== null,
  });

  const chapters = chaptersQuery.data?.chapters ?? [];
  const targetChapterInBook =
    item.target !== null && item.target.bookId === effectiveBookId
      ? item.target.chapterId
      : null;
  const effectiveChapterId =
    chapterChoice ?? targetChapterInBook ?? chapters[0]?.id ?? null;

  const detail = detailQuery.data?.text ?? null;
  const detailNotFound =
    detailQuery.isError && isNotFound(detailQuery.error);
  const itemMissing = missing || detailNotFound;

  const formattedAvailable =
    item.formatStatus === "ready" &&
    (detail === null
      ? item.hasFormatted
      : detail.formattedText !== null && detail.formattedText.trim() !== "");
  const effectiveVariant: ApiDictationTextVariant =
    variant === "formatted" && formattedAvailable ? "formatted" : "raw";

  const pending = pendingAction !== null;
  const status = statusLabels(item.state, item.formatStatus);
  const targetLabel =
    item.target === null
      ? STATUS_DRAFT
      : `Целевая глава: ${item.target.chapterTitle}`;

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
    onNotice(null);
    return true;
  };

  const finishAction = (): void => {
    pendingRef.current = false;
    setPendingAction(null);
  };

  const runFormat = async (): Promise<void> => {
    if (!beginAction("format")) {
      return;
    }
    const key = actionKeyFor(`format:${item.id}:${item.formatStatus}`);
    try {
      const response = await api.format(item.id, key);
      actionKeyRef.current = null;
      applyTextUpdate(queryClient, response.text);
    } catch (failure) {
      if (isNotFound(failure)) {
        setMissing(true);
      } else {
        setActionError(
          describeDraftActionError(failure, FORMAT_REQUEST_FAILED_MESSAGE),
        );
      }
    } finally {
      finishAction();
    }
  };

  const runDraft = async (): Promise<void> => {
    if (!beginAction("draft")) {
      return;
    }
    const key = actionKeyFor(`draft:${item.id}`);
    try {
      const response = await api.saveDraft(item.id, key);
      actionKeyRef.current = null;
      applyTextUpdate(queryClient, response.text);
      onNotice(DRAFT_SAVED_NOTICE);
    } catch (failure) {
      if (isNotFound(failure)) {
        setMissing(true);
      } else {
        setActionError(describeDraftActionError(failure, DRAFT_FAILED_MESSAGE));
      }
    } finally {
      finishAction();
    }
  };

  const runConfirm = async (): Promise<void> => {
    if (customTarget && effectiveChapterId === null) {
      return;
    }
    if (!beginAction("confirm")) {
      return;
    }
    const chapterId = customTarget ? effectiveChapterId ?? undefined : undefined;
    const key = actionKeyFor(
      `confirm:${item.id}:${effectiveVariant}:${chapterId ?? "target"}`,
    );
    try {
      const response = await api.confirm(
        item.id,
        { variant: effectiveVariant, ...(chapterId === undefined ? {} : { chapterId }) },
        key,
      );
      actionKeyRef.current = null;
      handleConfirmResponse(
        queryClient,
        response,
        bookIdForCache(item, customTarget, effectiveBookId),
        onNotice,
      );
    } catch (failure) {
      if (isNotFound(failure)) {
        setMissing(true);
      } else {
        setActionError(describeDraftActionError(failure, CONFIRM_FAILED_MESSAGE));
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
      removeTextFromCache(queryClient, item.id);
      onNotice(TEXT_DELETED_NOTICE);
    } catch (failure) {
      if (isNotFound(failure)) {
        setMissing(true);
      } else {
        setActionError(describeDraftActionError(failure, DELETE_FAILED_MESSAGE));
      }
    } finally {
      finishAction();
    }
  };

  if (itemMissing) {
    return (
      <article className="drafts__card">
        <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
      </article>
    );
  }

  return (
    <article className="drafts__card" aria-labelledby={statusId}>
      <div className="drafts__head">
        <p
          className={`drafts__status drafts__status--${status.tone}`}
          id={statusId}
        >
          {status.primary}
        </p>
        {status.stage !== null && status.stageTone !== null ? (
          <p className={`drafts__stage drafts__stage--${status.stageTone}`}>
            {status.stage}
          </p>
        ) : null}
      </div>
      <p className="drafts__target">{targetLabel}</p>
      <p className="drafts__preview">{item.preview}</p>

      <details className="drafts__details">
        <summary
          className="drafts__summary"
          onClick={() => {
            setDetailOpen(true);
          }}
        >
          Полный текст
        </summary>
        {detailOpen ? (
          <div className="drafts__full">
            {detailQuery.isPending ? (
              <Loading label="Загрузка текста…" />
            ) : null}
            {detailQuery.isError && !detailNotFound ? (
              <div className="state state--error" role="alert">
                <p className="state__text">
                  {describeError(
                    detailQuery.error,
                    DETAIL_FAILED_MESSAGE,
                  )}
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
              <>
                {formattedAvailable &&
                detail.formattedText !== null &&
                detail.formattedText.trim() !== "" ? (
                  <>
                    <p className="drafts__text-label">
                      Отформатированный текст
                    </p>
                    <div className="drafts__full-text">
                      {detail.formattedText}
                    </div>
                  </>
                ) : null}
                <p className="drafts__text-label">
                  {formattedAvailable ? "Исходный текст" : "Текст"}
                </p>
                <div className="drafts__full-text">{detail.rawText}</div>
              </>
            ) : null}
          </div>
        ) : null}
      </details>

      {formattedAvailable ? (
        <fieldset className="drafts__variants">
          <legend className="field__label">Вариант для записи в главу</legend>
          <label className="drafts__option">
            <input
              type="radio"
              name={variantName}
              value="raw"
              checked={effectiveVariant === "raw"}
              disabled={pending}
              onChange={() => {
                actionKeyRef.current = null;
                setVariant("raw");
              }}
            />
            {" "}Исходный
          </label>
          <label className="drafts__option">
            <input
              type="radio"
              name={variantName}
              value="formatted"
              checked={effectiveVariant === "formatted"}
              disabled={pending}
              onChange={() => {
                actionKeyRef.current = null;
                setVariant("formatted");
              }}
            />
            {" "}Отформатированный
          </label>
        </fieldset>
      ) : null}

      <details className="drafts__picker">
        <summary
          className="drafts__summary"
          onClick={() => {
            setPickerOpen(true);
          }}
        >
          Выбрать другую главу
        </summary>
        {pickerOpen ? (
          <div className="drafts__picker-body">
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
                    setChapterChoice(null);
                    setCustomTarget(true);
                  }}
                >
                  {books.map((book) => (
                    <option key={book.id} value={book.id}>
                      {book.title}
                    </option>
                  ))}
                </select>
                {chaptersQuery.isPending ? (
                  <Loading label="Загрузка глав…" />
                ) : null}
                {chaptersQuery.isError ? (
                  <div className="state state--error" role="alert">
                    <p className="state__text">
                      {describeError(
                        chaptersQuery.error,
                        CHAPTERS_FAILED_MESSAGE,
                      )}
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
                {chaptersQuery.isSuccess && chapters.length === 0 ? (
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
                      value={effectiveChapterId ?? ""}
                      disabled={pending}
                      onChange={(event) => {
                        actionKeyRef.current = null;
                        setChapterChoice(event.target.value);
                        setCustomTarget(true);
                      }}
                    >
                      {chapters.map((chapter) => (
                        <option key={chapter.id} value={chapter.id}>
                          {chapter.title}
                        </option>
                      ))}
                    </select>
                  </>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </details>

      <div className="drafts__actions">
        {item.formatStatus !== "queued" && item.formatStatus !== "running" ? (
          <Button
            variant="secondary"
            loading={pendingAction === "format"}
            disabled={pending}
            onClick={() => {
              void runFormat();
            }}
          >
            {item.formatStatus === "failed"
              ? "Повторить форматирование"
              : "Отформатировать"}
          </Button>
        ) : null}
        <Button
          loading={pendingAction === "confirm"}
          disabled={
            pending || (customTarget && effectiveChapterId === null)
          }
          onClick={() => {
            void runConfirm();
          }}
        >
          Записать в главу
        </Button>
        <Button
          variant="secondary"
          loading={pendingAction === "draft"}
          disabled={pending || item.state === "draft"}
          onClick={() => {
            void runDraft();
          }}
        >
          Сохранить в черновик
        </Button>
        <Button
          variant="danger"
          loading={pendingAction === "delete"}
          disabled={pending}
          onClick={() => {
            void runDelete();
          }}
        >
          Удалить
        </Button>
      </div>

      {actionError !== null ? (
        <p className="field__error" role="alert">
          {actionError}
        </p>
      ) : null}
    </article>
  );
}

function bookIdForCache(
  item: DictationTextListItem,
  customTarget: boolean,
  effectiveBookId: string | null,
): string | undefined {
  if (customTarget && effectiveBookId !== null) {
    return effectiveBookId;
  }
  return item.target?.bookId;
}

function handleConfirmResponse(
  queryClient: QueryClient,
  response: DictationTextConfirmResponse,
  bookId: string | undefined,
  onNotice: (message: string | null) => void,
): void {
  if (response.kind === "appended") {
    removeTextFromCache(queryClient, response.textId);
    putConfirmedChapter(
      queryClient,
      response.chapter,
      bookId,
      response.addedWords,
    );
    onNotice(`Текст записан в главу «${response.chapter.title}».`);
    return;
  }
  applyTextUpdate(queryClient, response.text);
  onNotice(response.message);
}
