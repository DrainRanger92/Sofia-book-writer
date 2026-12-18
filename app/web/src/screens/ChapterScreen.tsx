import { Fragment, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import type {
  ApiChapterText,
  ChapterStructure,
  ChapterTextResponse,
  EditUndoResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import {
  useBooksApi,
  useChaptersApi,
  useEditsApi,
  useSessionApi,
} from "../api/context";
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
import { putActivatedBook } from "../lib/books-cache";
import { describeError, isNotFound } from "../lib/errors";
import { splitParagraphs } from "../lib/paragraphs";
import { wordsLabel } from "../lib/words";
import { exportFromChapter, PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";
const UNDO_FAILED_MESSAGE = "Не удалось отменить правку. Попробуйте ещё раз.";
const PARAGRAPH_HINT = "Нажмите на абзац, чтобы поправить текст";

/**
 * Понятные автору сообщения для трёх отказов `/api/edits/undo` (T-015):
 * глава изменилась после правки, отменять нечего, нет активной главы. Тексты
 * повторяют смысл конверта API (`chapter_changed`, `nothing_to_undo`,
 * `no_active_chapter`), но объясняют следующий шаг.
 */
const CHAPTER_CHANGED_MESSAGE =
  "Глава изменилась после правки. Отмена невозможна — текст остался прежним.";
const NOTHING_TO_UNDO_MESSAGE = "Нечего отменять: применённых правок нет.";
const NO_ACTIVE_CHAPTER_MESSAGE =
  "Сначала выберите главу, затем повторите отмену.";

/**
 * Экран «Глава» (specs/003-tma/plan.md §5.1, specs/009-tma-prototype-redesign
 * plan §7.1): основной экран TMA на `/` для активной главы из сессии и экран
 * явной главы на `/chapters/:chapterId`.
 *
 * `GET /api/chapters/:chapterId` отдаёт книгу главы, её полный текст и объём.
 * Без параметра маршрута экран берёт активную главу из `GET /api/session`;
 * если активной книги/главы нет — объясняет это и ведёт в «Оглавление».
 * Владелец не передаётся из UI: сервер берёт его из проверенного `initData`, а
 * чужой/несуществующий id даёт одинаковый `404` — экран показывает
 * «Не найдено.» без названий и id.
 *
 * Текст разбивается на абзацы тем же правилом, что серверный
 * `splitParagraphs` (`lib/paragraphs.ts`). Каждый абзац — доступная кнопка
 * (`role="button"`, `tabIndex=0`, `Enter`/`Space`), тап открывает правку этого
 * абзаца `/chapters/:id/edit?paragraph=N`; «Правка главы» в шапке и нижняя
 * «Правка» открывают свободную правку по всей главе. «Диктовать» ведёт на
 * экран диктовки, «Экспорт» — на `/export` с предвыбором книги и главы.
 *
 * «Отменить последнюю правку» сохраняет прежнюю семантику (T-015): перед
 * отменой книга главы делается активной (если она не активна), затем активной
 * становится глава из URL — сервер ищет правку в активной главе активной
 * книги. Ответ обновляет кэши `chapter`/`structure`, а `chapter_changed`/
 * `nothing_to_undo`/`no_active_chapter` показываются русским текстом без потери
 * уже прочитанного текста.
 */
export function ChapterScreen(): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();

  if (chapterId) {
    return <ChapterReader chapterId={chapterId} mode="explicit" />;
  }
  return <ChapterHome />;
}

/** Рамка экрана для состояний, где данных главы ещё нет. */
function ChapterFrame({ children }: { children: ReactNode }): ReactNode {
  return (
    <Screen labelledBy="chapter-title">
      <Header title="Глава" titleId="chapter-title" />
      {children}
    </Screen>
  );
}

/**
 * Основной маршрут `/`: активная глава и книга из `GET /api/session`. Пока
 * сессия не ответила — скелетон; ошибка — русский текст с «Повторить»; нет
 * активной книги/главы — пустое состояние со ссылкой в «Оглавление».
 */
function ChapterHome(): ReactNode {
  const sessionApi = useSessionApi();
  const sessionQuery = useQuery({
    queryKey: queryKeys.session,
    queryFn: ({ signal }) => sessionApi.info({ signal }),
  });

  if (sessionQuery.isPending) {
    return (
      <ChapterFrame>
        <Loading label="Загрузка главы…" />
      </ChapterFrame>
    );
  }

  if (sessionQuery.isError) {
    if (isNotFound(sessionQuery.error)) {
      return (
        <ChapterFrame>
          <ErrorState
            title="Не найдено."
            message="Активная глава не найдена среди ваших глав."
          />
        </ChapterFrame>
      );
    }
    return (
      <ChapterFrame>
        <ErrorState
          message={describeError(sessionQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void sessionQuery.refetch();
          }}
        />
      </ChapterFrame>
    );
  }

  const activeBook = sessionQuery.data?.activeBook ?? null;
  const activeChapter = sessionQuery.data?.activeChapter ?? null;

  if (!activeBook || !activeChapter) {
    return (
      <ChapterFrame>
        <EmptyState
          title="Глава не выбрана"
          description="Активная глава пока не выбрана. Откройте «Оглавление» и выберите книгу или главу — текст появится здесь."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Оглавление
            </Link>
          }
        />
      </ChapterFrame>
    );
  }

  return <ChapterReader chapterId={activeChapter.id} mode="home" />;
}

interface ChapterReaderProps {
  chapterId: string;
  /** `explicit` — глава открыта по id из URL и возвращает к главам книги. */
  mode: "home" | "explicit";
}

/** Текст одной главы: запрос, абзацы, действия правки и возврат к главам книги. */
function ChapterReader({ chapterId, mode }: ChapterReaderProps): ReactNode {
  const booksApi = useBooksApi();
  const api = useChaptersApi();
  const editsApi = useEditsApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [notice, setNotice] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);

  const chapterQuery = useQuery({
    queryKey: queryKeys.chapter(chapterId),
    queryFn: ({ signal }) => api.text(chapterId, { signal }),
  });

  const data: ChapterTextResponse | undefined = chapterQuery.data;
  const notFound = chapterQuery.isError && isNotFound(chapterQuery.error);

  /**
   * Отмена последней правки. `/api/edits/undo` работает с активной главой
   * активной книги, поэтому сначала делаем активной книгу главы из URL, а потом
   * саму главу — одной активации главы мало, если открыта глава неактивной
   * книги: сервер искал бы главу в другой книге. Структура из ответа активации
   * сразу идёт в кэш, чтобы список глав показал новый выбор без второго запроса.
   */
  const undoMutation = useMutation({
    mutationFn: async (): Promise<EditUndoResponse> => {
      if (!data) {
        return editsApi.undo();
      }
      if (!data.book.isActive) {
        const activatedBook = await booksApi.activate(data.book.id);
        putActivatedBook(queryClient, activatedBook);
      }
      if (data.activeChapterId !== data.chapter.id) {
        const activated = await api.activate(data.chapter.id);
        queryClient.setQueryData(
          queryKeys.structure(activated.structure.book.id),
          activated.structure,
        );
      }
      return editsApi.undo();
    },
    onSuccess: (response) => {
      putChapterAfterUndo(queryClient, response.chapter, data?.book.id);
      // Любой сохранённый предпросмотр правки этой главы устарел: решение уже
      // принято на сервере, и возврат «назад» не должен показывать активные
      // кнопки по кэшу.
      queryClient.removeQueries({ queryKey: ["edit"] });
      setUndoError(null);
      setNotice(
        `Правка отменена. В главе снова ${wordsLabel(response.chapter.wordCount)}.`,
      );
    },
    onError: (failure: unknown) => {
      setNotice(null);
      setUndoError(describeUndoError(failure));
    },
  });

  // Пока книга главы неизвестна (загрузка, ошибка, 404), возврат ведёт к
  // списку книг: это единственный экран, гарантированно существующий. После
  // загрузки — к главам книги из ответа. На основном экране `/` возврата нет:
  // это корневой экран приложения. Ссылка в шапке и Telegram BackButton
  // используют один и тот же адрес (`Header`).
  const backTo = data ? PATHS.chapters(data.book.id) : PATHS.books;
  const backLabel = data ? "Назад к главам книги" : "Назад к книгам";
  const backProps: { backTo?: string; backLabel?: string } =
    mode === "explicit" ? { backTo, backLabel } : {};
  const headerAction = data ? (
    <Link
      className="button button--secondary"
      to={PATHS.edit(data.chapter.id)}
    >
      Правка главы
    </Link>
  ) : undefined;

  return (
    <Screen labelledBy="chapter-title">
      <Header
        title="Глава"
        titleId="chapter-title"
        subtitle={data?.book.title}
        action={headerAction}
        {...backProps}
      />

      {chapterQuery.isPending ? <Loading label="Загрузка главы…" /> : null}

      {notFound ? (
        <ErrorState
          title="Не найдено."
          message="Глава не найдена среди ваших глав."
        />
      ) : null}

      {chapterQuery.isError && !notFound ? (
        <ErrorState
          message={describeError(chapterQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void chapterQuery.refetch();
          }}
        />
      ) : null}

      {chapterQuery.isSuccess && data ? (
        <ChapterTextView
          bookId={data.book.id}
          chapter={data.chapter}
          undoPending={undoMutation.isPending}
          notice={notice}
          undoError={undoError}
          onOpenParagraph={(paragraphIndex) => {
            navigate(PATHS.editParagraph(data.chapter.id, paragraphIndex));
          }}
          onUndo={() => {
            setNotice(null);
            setUndoError(null);
            undoMutation.mutate();
          }}
          onCloseNotice={() => {
            setNotice(null);
          }}
          onCloseError={() => {
            setUndoError(null);
          }}
        />
      ) : null}
    </Screen>
  );
}

interface ChapterTextViewProps {
  /** Книга главы: нужна ссылкам «Все главы →» и «Экспорт». */
  bookId: string;
  chapter: ChapterTextResponse["chapter"];
  undoPending: boolean;
  notice: string | null;
  undoError: string | null;
  onOpenParagraph: (paragraphIndex: number) => void;
  onUndo: () => void;
  onCloseNotice: () => void;
  onCloseError: () => void;
}

/** Разметка прочитанной главы по прототипу: мета, карточка с абзацами, действия. */
function ChapterTextView({
  bookId,
  chapter,
  undoPending,
  notice,
  undoError,
  onOpenParagraph,
  onUndo,
  onCloseNotice,
  onCloseError,
}: ChapterTextViewProps): ReactNode {
  // Абзацы разбиваются тем же правилом, что на сервере: индекс в
  // `?paragraph=N` совпадает с 0-основанным индексом валидации области правки.
  const paragraphs = splitParagraphs(chapter.text);
  const hasText = paragraphs.length > 0;

  return (
    <>
      <div className="chapter-view__top">
        <p className="chapter-view__meta">
          {`Позиция ${chapter.position + 1} · ${wordsLabel(chapter.wordCount)}`}
        </p>
        <Link
          className="chapter-view__all"
          to={PATHS.chapters(bookId)}
        >
          Все главы →
        </Link>
      </div>
      <article className="chapter-view" aria-labelledby="chapter-heading">
        <div className="chapter-view__head">
          <h2 className="chapter-view__title" id="chapter-heading">
            {chapter.title}
          </h2>
        </div>
        {hasText ? (
          <>
            {/* `white-space: pre-wrap` (components.css) сохраняет переводы
                строк рукописи; высота блока не ограничена — длинный текст
                читается прокруткой страницы и не обрезается. Пустые строки
                между абзацами остаются в текстовом содержимом контейнера. */}
            <div className="chapter-view__text">
              {paragraphs.map((paragraph, index) => (
                <Fragment key={`${index}-${paragraph}`}>
                  {index > 0 ? "\n\n" : null}
                  <p
                    className="chapter-view__paragraph"
                    role="button"
                    tabIndex={0}
                    data-paragraph-index={index}
                    onClick={() => {
                      onOpenParagraph(index);
                    }}
                    onKeyDown={(event) => {
                      handleParagraphKeyDown(event, index, onOpenParagraph);
                    }}
                  >
                    {paragraph}
                  </p>
                </Fragment>
              ))}
            </div>
            <p className="chapter-view__hint">{PARAGRAPH_HINT}</p>
          </>
        ) : (
          <EmptyState
            title="Глава пока пустая"
            description="Текст появится здесь, когда вы запишете первую диктовку."
          />
        )}
      </article>
      <div className="chapter-view__actions">
        <Link className="button button--primary" to={PATHS.dictate(chapter.id)}>
          Диктовать
        </Link>
        <Link className="button button--secondary" to={PATHS.edit(chapter.id)}>
          Правка
        </Link>
        {/* Открывает экран экспорта с предвыбором этой книги и главы (T-016):
            файл уйдёт в чат бота, активная глава при этом не меняется. */}
        <Link
          className="button button--secondary"
          to={exportFromChapter(bookId, chapter.id)}
        >
          Экспорт
        </Link>
        <Button
          variant="secondary"
          loading={undoPending}
          onClick={onUndo}
        >
          Отменить последнюю правку
        </Button>
      </div>
      <Toast message={notice ?? undefined} onClose={onCloseNotice} />
      <Toast tone="error" message={undoError ?? undefined} onClose={onCloseError} />
    </>
  );
}

/** `Enter`/`Space` активируют абзац так же, как тап. */
function handleParagraphKeyDown(
  event: KeyboardEvent<HTMLParagraphElement>,
  paragraphIndex: number,
  onOpenParagraph: (paragraphIndex: number) => void,
): void {
  if (
    event.key === "Enter" ||
    event.key === " " ||
    event.key === "Spacebar"
  ) {
    event.preventDefault();
    onOpenParagraph(paragraphIndex);
  }
}

/**
 * Текст и объём после отмены правки: ответ `/api/edits/undo` содержит главу
 * целиком, поэтому экран «Глава» и структура книги обновляются без второго
 * `GET`.
 */
function putChapterAfterUndo(
  queryClient: QueryClient,
  chapter: ApiChapterText,
  bookId: string | undefined,
): void {
  queryClient.setQueryData<ChapterTextResponse>(
    queryKeys.chapter(chapter.id),
    (previous) => (previous ? { ...previous, chapter } : previous),
  );

  if (!bookId) {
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
      entry.id === chapter.id ? { ...entry, wordCount: chapter.wordCount } : entry,
    ),
    totalWords: Math.max(0, structure.totalWords + chapter.wordCount - previousWords),
  });
}

/**
 * Русский текст отказа отмены. Три доменных исхода (`chapter_changed`,
 * `nothing_to_undo`, `no_active_chapter`) получают собственную формулировку,
 * остальные ошибки показывают сообщение API или запасной текст экрана.
 */
function describeUndoError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "chapter_changed":
        return CHAPTER_CHANGED_MESSAGE;
      case "nothing_to_undo":
        return NOTHING_TO_UNDO_MESSAGE;
      case "no_active_chapter":
        return NO_ACTIVE_CHAPTER_MESSAGE;
      default:
        break;
    }
  }
  return describeError(error, UNDO_FAILED_MESSAGE);
}
