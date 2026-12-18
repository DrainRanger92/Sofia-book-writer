import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import type { ApiChapterSummary, ChapterStructure } from "@contracts";
import { useChaptersApi } from "../api/context";
import type { MoveDirection } from "../api/chapters";
import { dictationTextsQueryKey } from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Header,
  Loading,
  Screen,
  Toast,
} from "../components";
import { describeError, isNotFound } from "../lib/errors";
import { TITLE_MAX_LENGTH, validateChapterTitle } from "../lib/validation";
import { newIdempotencyKey } from "../lib/uuid";
import { wordsLabel } from "../lib/words";
import { PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главы. Попробуйте ещё раз.";
const CREATE_FAILED_MESSAGE = "Не удалось добавить главу. Попробуйте ещё раз.";
const RENAME_FAILED_MESSAGE = "Не удалось переименовать главу. Попробуйте ещё раз.";
const MOVE_FAILED_MESSAGE = "Не удалось переставить главу. Попробуйте ещё раз.";
const ACTIVATE_FAILED_MESSAGE = "Не удалось выбрать главу. Попробуйте ещё раз.";
const DELETE_FAILED_MESSAGE = "Не удалось удалить главу. Попробуйте ещё раз.";
const NOT_FOUND_MESSAGE = "Не найдено.";

/**
 * Экран «Главы» (specs/003-tma/plan.md §5.1, US-3): структура книги владельца
 * с объёмами, итогом и активной главой; добавление, переименование,
 * «выше»/«ниже» и выбор активной.
 *
 * Владелец не передаётся из UI: `GET /api/books/:bookId/chapters` отдаёт только
 * книгу автора из проверенного `initData`, а чужой/несуществующий id даёт
 * одинаковый `404` без названий и id — экран показывает «Не найдено.».
 * Каждая изменяющая операция возвращает актуальную структуру с непрерывными
 * позициями `0…N-1` и пересчитанным объёмом, поэтому кэш обновляется одним
 * ответом без полной перезагрузки экрана.
 */
export function ChaptersScreen(): ReactNode {
  const { bookId } = useParams<{ bookId: string }>();

  // Маршрут всегда содержит bookId (routes.tsx), но экран умеет жить и без
  // выбранной книги: тогда автору предлагается выбрать или создать книгу, а не
  // показывается пустой список глав.
  if (!bookId) {
    return (
      <Screen labelledBy="chapters-title">
        <Header title="Главы" titleId="chapters-title" backTo={PATHS.books} />
        <EmptyState
          title="Книга не выбрана"
          description="Выберите книгу из списка или создайте новую — главы живут внутри книги."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Выбрать или создать книгу
            </Link>
          }
        />
      </Screen>
    );
  }

  return <ChaptersBookView bookId={bookId} />;
}

interface ChaptersBookViewProps {
  bookId: string;
}

/** Структура одной книги: запросы, мутации и список глав. */
function ChaptersBookView({ bookId }: ChaptersBookViewProps): ReactNode {
  const api = useChaptersApi();
  const queryClient = useQueryClient();
  const titleInput = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState("");
  const [titleError, setTitleError] = useState<string | undefined>(undefined);
  const [createError, setCreateError] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const [renameError, setRenameError] = useState<string | undefined>(undefined);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  // Инлайн-подтверждение открыто только у одной строки главы.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Синхронные guard'ы: второй submit до перерисовки не отправляет запрос.
  const creating = useRef(false);
  const renaming = useRef(false);
  const deleting = useRef(false);
  // Ключ переиспользуется при повторе после сетевой ошибки и сбрасывается,
  // когда автор меняет название или глава создана.
  const idempotencyKey = useRef<string | null>(null);

  const structureQuery = useQuery({
    queryKey: queryKeys.structure(bookId),
    queryFn: ({ signal }) => api.structure(bookId, { signal }),
  });

  const structure: ChapterStructure | undefined = structureQuery.data;

  /** Ответ сервера — актуальная структура: лучшее место для кэша экрана. */
  function applyStructure(next: ChapterStructure): void {
    queryClient.setQueryData(queryKeys.structure(bookId), next);
  }

  const createMutation = useMutation({
    mutationFn: ({ value, key }: { value: string; key: string }) =>
      api.create(bookId, value, key),
    onSuccess: (response) => {
      idempotencyKey.current = null;
      setTitle("");
      setTitleError(undefined);
      setCreateError(undefined);
      applyStructure(response.structure);
    },
    onError: (error) => {
      setCreateError(describeError(error, CREATE_FAILED_MESSAGE));
    },
    onSettled: () => {
      creating.current = false;
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ chapterId, value }: { chapterId: string; value: string }) =>
      api.rename(chapterId, value),
    onSuccess: (response) => {
      setRenamingId(null);
      setRenameTitle("");
      setRenameError(undefined);
      applyStructure(response.structure);
    },
    onError: (error) => {
      setRenameError(describeError(error, RENAME_FAILED_MESSAGE));
    },
    onSettled: () => {
      renaming.current = false;
    },
  });

  const moveMutation = useMutation({
    mutationFn: ({
      chapterId,
      direction,
    }: {
      chapterId: string;
      direction: MoveDirection;
    }) => api.move(chapterId, direction),
    onSuccess: (response) => {
      setActionError(undefined);
      applyStructure(response.structure);
    },
    onError: (error) => {
      setActionError(describeError(error, MOVE_FAILED_MESSAGE));
    },
    onSettled: () => {
      setMovingId(null);
    },
  });

  const activateMutation = useMutation({
    mutationFn: (chapterId: string) => api.activate(chapterId),
    onSuccess: (response) => {
      setActionError(undefined);
      applyStructure(response.structure);
    },
    onError: (error) => {
      setActionError(describeError(error, ACTIVATE_FAILED_MESSAGE));
    },
    onSettled: () => {
      setActivatingId(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (chapterId: string) => api.remove(chapterId),
    onSuccess: (_response, chapterId) => {
      setConfirmDeleteId(null);
      setActionError(undefined);
      // Кэш удалённой главы больше не нужен; структура книги, список книг и
      // черновики перечитываются с сервера (позиции `0…N-1`, объём, активная
      // глава и цели черновиков).
      queryClient.removeQueries({ queryKey: queryKeys.chapter(chapterId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.structure(bookId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.books });
      void queryClient.invalidateQueries({ queryKey: dictationTextsQueryKey });
    },
    onError: (error, chapterId) => {
      if (isNotFound(error)) {
        // Чужая или уже удалённая глава: «Не найдено.» и обновление структуры
        // с сервера, без падения экрана и без повтора.
        setConfirmDeleteId(null);
        setActionError(NOT_FOUND_MESSAGE);
        queryClient.removeQueries({ queryKey: queryKeys.chapter(chapterId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.structure(bookId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.books });
        void queryClient.invalidateQueries({ queryKey: dictationTextsQueryKey });
        return;
      }
      // 503/сеть: строка остаётся на месте, подтверждение открыто — можно
      // повторить удаление.
      setActionError(describeError(error, DELETE_FAILED_MESSAGE));
    },
    onSettled: () => {
      deleting.current = false;
      setDeletingId(null);
    },
  });

  const createPending = createMutation.isPending;
  const renamePending = renameMutation.isPending;
  const movePending = moveMutation.isPending;
  const activatePending = activateMutation.isPending;
  const deletePending = deleteMutation.isPending;
  // Структуру меняет одна операция за раз: параллельные ответы перетёрли бы
  // друг друга в кэше, поэтому остальные действия заблокированы.
  const busy =
    createPending || renamePending || movePending || activatePending || deletePending;

  function handleTitleChange(value: string): void {
    setTitle(value);
    setTitleError(undefined);
    setCreateError(undefined);
    // Другое название — другая операция: старый ключ не должен повторить её.
    idempotencyKey.current = null;
  }

  function focusTitle(): void {
    titleInput.current?.focus();
  }

  function handleCreate(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    // Пока идёт любая операция структуры, вторая не стартует (Enter в поле
    // обходит disabled кнопки, поэтому guard нужен и здесь).
    if (creating.current || busy) {
      return;
    }
    const validation = validateChapterTitle(title);
    if (!validation.ok) {
      setTitleError(validation.error);
      setCreateError(undefined);
      return;
    }
    const key = idempotencyKey.current ?? newIdempotencyKey();
    idempotencyKey.current = key;
    creating.current = true;
    setTitleError(undefined);
    setCreateError(undefined);
    createMutation.mutate({ value: validation.value, key });
  }

  function startRename(chapter: ApiChapterSummary): void {
    setConfirmDeleteId(null);
    setRenamingId(chapter.id);
    setRenameTitle(chapter.title);
    setRenameError(undefined);
    setActionError(undefined);
  }

  function cancelRename(): void {
    setRenamingId(null);
    setRenameTitle("");
    setRenameError(undefined);
  }

  function handleRename(
    event: FormEvent<HTMLFormElement>,
    chapterId: string,
  ): void {
    event.preventDefault();
    if (renaming.current || busy) {
      return;
    }
    const validation = validateChapterTitle(renameTitle);
    if (!validation.ok) {
      setRenameError(validation.error);
      return;
    }
    renaming.current = true;
    setRenameError(undefined);
    renameMutation.mutate({ chapterId, value: validation.value });
  }

  function handleMove(chapterId: string, direction: MoveDirection): void {
    if (busy) {
      return;
    }
    setMovingId(chapterId);
    setActionError(undefined);
    moveMutation.mutate({ chapterId, direction });
  }

  function handleActivate(chapterId: string): void {
    if (busy) {
      return;
    }
    setActivatingId(chapterId);
    setActionError(undefined);
    activateMutation.mutate(chapterId);
  }

  function handleStartDelete(chapterId: string): void {
    if (busy) {
      return;
    }
    setConfirmDeleteId(chapterId);
    setActionError(undefined);
  }

  function handleCancelDelete(): void {
    if (deletePending) {
      return;
    }
    setConfirmDeleteId(null);
  }

  function handleDelete(chapterId: string): void {
    // Синхронный guard и `isPending`: двойное нажатие «Да» не отправит второй
    // DELETE до перерисовки.
    if (deleting.current || busy) {
      return;
    }
    deleting.current = true;
    setDeletingId(chapterId);
    setActionError(undefined);
    deleteMutation.mutate(chapterId);
  }

  // Порядок — данные сервера (`position`), сортировка защищает отображение от
  // случайной перестановки в ответе: позиции в книге всегда `0…N-1`.
  const chapters = [...(structure?.chapters ?? [])].sort(
    (left, right) => left.position - right.position,
  );
  const totalWords =
    structure?.totalWords ??
    chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0);
  const activeChapterId = structure?.activeChapterId ?? null;
  const bookTitle = structure?.book?.title;
  const notFound = structureQuery.isError && isNotFound(structureQuery.error);

  return (
    <Screen labelledBy="chapters-title">
      <Header
        title="Главы"
        titleId="chapters-title"
        subtitle={bookTitle}
        backTo={PATHS.books}
        backLabel="Назад к книгам"
      />

      {/* Форму добавления не показываем, когда книгу не удалось прочитать:
          иначе автор отправлял бы главу в книгу, которой нет или которая
          чужая, и получал бы только «Не найдено.». */}
      {structureQuery.isError ? null : (
        <form
          className="chapters__form"
          onSubmit={handleCreate}
          noValidate
          aria-labelledby="chapters-form-title"
        >
          <h2 className="visually-hidden" id="chapters-form-title">
            Новая глава
          </h2>
          <Field
            label="Название главы"
            name="title"
            value={title}
            onChange={handleTitleChange}
            placeholder="Например, «Глава 1. Начало»"
            hint={`1…${TITLE_MAX_LENGTH} символов`}
            error={titleError}
            disabled={createPending}
            inputRef={titleInput}
          />
          <Button
            type="submit"
            fullWidth
            loading={createPending}
            disabled={busy}
          >
            Добавить главу
          </Button>
          {createError ? (
            <p className="field__error" role="alert">
              {createError}
            </p>
          ) : null}
        </form>
      )}

      {structureQuery.isPending ? <Loading label="Загрузка глав…" /> : null}

      {notFound ? (
        <ErrorState
          title="Не найдено."
          message="Книга не найдена среди ваших книг."
        />
      ) : null}

      {structureQuery.isError && !notFound ? (
        <ErrorState
          message={describeError(structureQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void structureQuery.refetch();
          }}
        />
      ) : null}

      {structureQuery.isSuccess && chapters.length === 0 ? (
        <EmptyState
          title="Добавьте первую главу"
          description="В книге пока нет глав. Назовите первую — она сразу станет активной."
          action={
            <Button variant="secondary" onClick={focusTitle}>
              Добавить первую главу
            </Button>
          }
        />
      ) : null}

      {structureQuery.isSuccess && chapters.length > 0 ? (
        <section className="chapters" aria-labelledby="chapters-list-title">
          <h2 className="visually-hidden" id="chapters-list-title">
            Главы книги
          </h2>
          <p className="chapters__total">
            {`Глав: ${chapters.length} · Всего: ${wordsLabel(totalWords)}`}
          </p>
          <ol className="chapters__list">
            {chapters.map((chapter, index) => {
              const isActive = chapter.id === activeChapterId;
              const isRenaming = chapter.id === renamingId;
              const isFirst = index === 0;
              const isLast = index === chapters.length - 1;

              return (
                <li
                  key={chapter.id}
                  className={isActive ? "chapter chapter--active" : "chapter"}
                  aria-label={`Глава ${chapter.position + 1}: ${chapter.title}`}
                  aria-current={isActive ? "true" : undefined}
                >
                  <div className="chapter__head">
                    <span className="chapter__position" aria-hidden="true">
                      {`${chapter.position + 1}.`}
                    </span>
                    {isRenaming ? null : (
                      <span className="chapter__title">{chapter.title}</span>
                    )}
                    {isActive && !isRenaming ? (
                      <span className="chapter__badge">Активная</span>
                    ) : null}
                  </div>

                  {isRenaming ? (
                    <form
                      className="chapter__rename"
                      onSubmit={(event) => {
                        handleRename(event, chapter.id);
                      }}
                      noValidate
                      aria-label={`Переименование главы «${chapter.title}»`}
                    >
                      <Field
                        label="Новое название главы"
                        name="rename-title"
                        value={renameTitle}
                        onChange={(value) => {
                          setRenameTitle(value);
                          setRenameError(undefined);
                        }}
                        hint={`1…${TITLE_MAX_LENGTH} символов`}
                        error={renameError}
                        disabled={renamePending}
                      />
                      <div className="chapter__actions">
                        <Button
                          type="submit"
                          loading={renamePending}
                          disabled={busy}
                        >
                          Сохранить
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={cancelRename}
                          disabled={renamePending}
                        >
                          Отмена
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="chapter__meta">
                        {`Позиция ${chapter.position + 1} · ${wordsLabel(chapter.wordCount)}`}
                      </p>
                      <div className="chapter__actions">
                        {isActive ? null : (
                          <Button
                            variant="secondary"
                            loading={activatingId === chapter.id}
                            disabled={busy}
                            onClick={() => {
                              handleActivate(chapter.id);
                            }}
                          >
                            Сделать активной
                            <span className="visually-hidden">
                              {` главу «${chapter.title}»`}
                            </span>
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          loading={movingId === chapter.id}
                          disabled={busy || isFirst}
                          onClick={() => {
                            handleMove(chapter.id, "up");
                          }}
                        >
                          Выше
                          <span className="visually-hidden">
                            {` главу «${chapter.title}»`}
                          </span>
                        </Button>
                        <Button
                          variant="secondary"
                          loading={movingId === chapter.id}
                          disabled={busy || isLast}
                          onClick={() => {
                            handleMove(chapter.id, "down");
                          }}
                        >
                          Ниже
                          <span className="visually-hidden">
                            {` главу «${chapter.title}»`}
                          </span>
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => {
                            startRename(chapter);
                          }}
                        >
                          Переименовать
                          <span className="visually-hidden">
                            {` главу «${chapter.title}»`}
                          </span>
                        </Button>
                        <Link
                          className="button button--secondary"
                          to={PATHS.chapter(chapter.id)}
                        >
                          Открыть
                          <span className="visually-hidden">
                            {` главу «${chapter.title}»`}
                          </span>
                        </Link>
                        <Button
                          variant="danger"
                          className="chapter__delete"
                          disabled={busy}
                          onClick={() => {
                            handleStartDelete(chapter.id);
                          }}
                        >
                          Удалить{" "}
                          <span className="visually-hidden">
                            {`главу «${chapter.title}»`}
                          </span>
                        </Button>
                      </div>
                      {confirmDeleteId === chapter.id ? (
                        <div
                          className="chapter__confirm"
                          role="group"
                          aria-label={`Удаление главы «${chapter.title}»`}
                        >
                          <p className="chapter__confirm-text">Удалить?</p>
                          <div className="chapter__actions">
                            <Button
                              variant="danger"
                              loading={deletingId === chapter.id}
                              disabled={busy}
                              onClick={() => {
                                handleDelete(chapter.id);
                              }}
                            >
                              Да
                            </Button>
                            <Button
                              variant="secondary"
                              disabled={deletePending}
                              onClick={handleCancelDelete}
                            >
                              Отмена
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}

      <Toast
        tone="error"
        message={actionError}
        onClose={() => {
          setActionError(undefined);
        }}
      />
    </Screen>
  );
}
