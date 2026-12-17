import type { ReactNode } from "react";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import type {
  ApiChapterText,
  ChapterStructure,
  ChapterTextResponse,
  EditUndoResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import { useBooksApi, useChaptersApi, useEditsApi } from "../api/context";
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
import { wordsLabel } from "../lib/words";
import { exportFromChapter, PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";
const UNDO_FAILED_MESSAGE = "Не удалось отменить правку. Попробуйте ещё раз.";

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
 * Экран «Глава» (specs/003-tma/plan.md §5.1, US-4): чтение выбранной главы.
 *
 * `GET /api/chapters/:chapterId` отдаёт книгу главы, её полный текст и объём,
 * поэтому экран показывает название книги, название главы, объём и текст
 * целиком — без полей ручного редактирования и без обрезки. Владелец не
 * передаётся из UI: сервер берёт его из проверенного `initData`, а
 * чужой/несуществующий id даёт одинаковый `404` — экран показывает
 * «Не найдено.» без названий и id.
 *
 * Действия (T-015): «Диктовать» ведёт на экран диктовки (T-014), «Правка
 * голосом» — на экран инструкции, а «Отменить последнюю правку» вызывает
 * `POST /api/edits/undo`. Перед отменой книга главы делается активной (если она
 * не активна), а затем активной становится глава из URL: сервер ищет правку в
 * активной главе активной книги, поэтому одной активации главы мало. Ответ
 * обновляет текст и объём в кэше, а
 * `chapter_changed`/`nothing_to_undo`/`no_active_chapter` показываются
 * русским текстом без потери уже прочитанного текста.
 */
export function ChapterScreen(): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();

  // Маршрут всегда содержит chapterId (`routes.tsx`), но экран умеет жить и без
  // него: тогда автору предлагается открыть главу из книги, а не показывается
  // пустой экран с запросом в никуда.
  if (!chapterId) {
    return (
      <Screen labelledBy="chapter-title">
        <Header
          title="Глава"
          titleId="chapter-title"
          backTo={PATHS.books}
          backLabel="Назад к книгам"
          action={
            <Link className="button button--secondary" to={PATHS.drafts}>
              Черновики
            </Link>
          }
        />
        <EmptyState
          title="Глава не выбрана"
          description="Откройте главу из списка глав книги — текст и объём появятся здесь."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Выбрать книгу
            </Link>
          }
        />
      </Screen>
    );
  }

  return <ChapterReader chapterId={chapterId} />;
}

interface ChapterReaderProps {
  chapterId: string;
}

/** Текст одной главы: запрос, действия правки и возврат к главам книги. */
function ChapterReader({ chapterId }: ChapterReaderProps): ReactNode {
  const booksApi = useBooksApi();
  const api = useChaptersApi();
  const editsApi = useEditsApi();
  const queryClient = useQueryClient();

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
  // загрузки — к главам книги из ответа. Ссылка в шапке и Telegram BackButton
  // используют один и тот же адрес (`Header`).
  const backTo = data ? PATHS.chapters(data.book.id) : PATHS.books;
  const backLabel = data ? "Назад к главам книги" : "Назад к книгам";

  return (
    <Screen labelledBy="chapter-title">
      <Header
        title="Глава"
        titleId="chapter-title"
        subtitle={data?.book.title}
        backTo={backTo}
        backLabel={backLabel}
        action={
          <Link className="button button--secondary" to={PATHS.drafts}>
            Черновики
          </Link>
        }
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
  /** Книга главы: нужна ссылке «Экспорт» для предвыбора цели. */
  bookId: string;
  chapter: ChapterTextResponse["chapter"];
  undoPending: boolean;
  notice: string | null;
  undoError: string | null;
  onUndo: () => void;
  onCloseNotice: () => void;
  onCloseError: () => void;
}

/** Разметка прочитанной главы: заголовок, объём, действия и полный текст. */
function ChapterTextView({
  bookId,
  chapter,
  undoPending,
  notice,
  undoError,
  onUndo,
  onCloseNotice,
  onCloseError,
}: ChapterTextViewProps): ReactNode {
  // Пробельный текст считаем пустым: показывать пустую область вместо
  // подсказки автору нечего, а сами пробелы не несут содержания.
  const hasText = chapter.text.trim() !== "";

  return (
    <article className="chapter-view" aria-labelledby="chapter-heading">
      <div className="chapter-view__head">
        <h2 className="chapter-view__title" id="chapter-heading">
          {chapter.title}
        </h2>
        <p className="chapter-view__meta">
          {`Позиция ${chapter.position + 1} · ${wordsLabel(chapter.wordCount)}`}
        </p>
      </div>
      <div className="chapter-view__actions">
        <Link className="button button--primary" to={PATHS.dictate(chapter.id)}>
          Диктовать
        </Link>
        <Link className="button button--secondary" to={PATHS.edit(chapter.id)}>
          Правка голосом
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
      {hasText ? (
        // `white-space: pre-wrap` (components.css) сохраняет переводы строк
        // рукописи; высота блока не ограничена — длинный текст читается
        // прокруткой страницы и не обрезается.
        <div className="chapter-view__text">{chapter.text}</div>
      ) : (
        <EmptyState
          title="Глава пока пустая"
          description="Текст появится здесь, когда вы запишете первую диктовку."
        />
      )}
    </article>
  );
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
