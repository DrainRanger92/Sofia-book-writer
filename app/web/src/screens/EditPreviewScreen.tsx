/**
 * Экран «Предпросмотр правки» (specs/003-tma/plan.md §5.1, US-4, T-015).
 *
 * Открывается по `/edits/:editId` и восстанавливает предпросмотр из
 * `GET /api/edits/:editId`: `summary` плана и затронутый фрагмент «до/после».
 * Один и тот же ответ сервер пересчитывает по сохранённому плану, поэтому
 * перезагрузка страницы не теряет правку; чужая или несуществующая правка даёт
 * `404` и «Не найдено.» без названий, текста и id.
 *
 * «Применить» вызывает `POST /api/edits/:editId/apply`, кладёт обновлённую главу
 * в кэш и возвращает на `/chapters/:chapterId`; «Отменить» вызывает `reject`,
 * текст главы не меняется, и экран тоже возвращает к главе. Устаревший план и
 * повторное решение (`409 edit_stale`/`edit_already_decided`) показываются
 * русским текстом: экран не теряет введённое, не блокирует возврат и предлагает
 * построить правку заново.
 *
 * Фрагмент прокручивается внутри блока (`max-height` и `overflow-y` в
 * `styles/components.css`), но текст не обрезается: сервер отдаёт абзац
 * целиком, а полный текст главы автор увидит по возврату.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import type {
  ApiChapterText,
  ChapterStructure,
  ChapterTextResponse,
  EditPreviewResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import { useEditsApi } from "../api/context";
import { queryKeys } from "../api/query";
import {
  Button,
  EmptyState,
  ErrorState,
  Header,
  Loading,
  Screen,
} from "../components";
import { forgetEditChapter, readEditChapter } from "../lib/edit-chapter";
import { describeError, isNotFound } from "../lib/errors";
import { PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить предпросмотр. Попробуйте ещё раз.";
const APPLY_FAILED_MESSAGE = "Не удалось применить правку. Попробуйте ещё раз.";
const REJECT_FAILED_MESSAGE = "Не удалось отменить правку. Попробуйте ещё раз.";

/** Русские подсказки для решений, которые уже нельзя принять. */
const STALE_MESSAGE = "Глава изменилась после предпросмотра. Постройте правку заново.";
const ALREADY_DECIDED_MESSAGE = "Решение по правке уже принято.";

export function EditPreviewScreen(): ReactNode {
  const { editId } = useParams<{ editId: string }>();

  // Маршрут всегда содержит editId (`routes.tsx`), но без него экран объясняет,
  // откуда открыть правку, а не запрашивает пустой id.
  if (!editId) {
    return (
      <Screen labelledBy="edit-preview-title">
        <Header
          title="Предпросмотр правки"
          titleId="edit-preview-title"
          backTo={PATHS.books}
          backLabel="Назад к книгам"
        />
        <EmptyState
          title="Правка не выбрана"
          description="Откройте главу, скажите или напишите инструкцию — предпросмотр появится здесь."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Выбрать книгу
            </Link>
          }
        />
      </Screen>
    );
  }

  return <EditPreviewView editId={editId} />;
}

interface EditPreviewViewProps {
  editId: string;
}

/** Предпросмотр одной правки: загрузка, решение и возврат к главе. */
function EditPreviewView({ editId }: EditPreviewViewProps): ReactNode {
  const editsApi = useEditsApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Глава правки известна из этой вкладки (экран правки запомнил её до
  // перезагрузки): `reject` id главы не возвращает, а `apply` — возвращает.
  const [chapterId] = useState<string | null>(() => readEditChapter(editId));
  const [actionError, setActionError] = useState<string | null>(null);

  const previewQuery = useQuery({
    queryKey: queryKeys.edit(editId),
    queryFn: ({ signal }) => editsApi.preview(editId, { signal }),
  });

  const applyMutation = useMutation({
    mutationFn: () => editsApi.apply(editId),
    onSuccess: (response) => {
      forgetEditChapter(editId);
      // Решение принято: сохранённый предпросмотр устарел, возврат «назад» не
      // должен показывать кэш с активными кнопками.
      queryClient.removeQueries({ queryKey: queryKeys.edit(editId) });
      putAppliedChapter(queryClient, response.chapter);
      navigate(PATHS.chapter(response.chapter.id));
    },
    onError: (failure: unknown) => {
      setActionError(describeDecisionError(failure, APPLY_FAILED_MESSAGE));
    },
  });

  const rejectMutation = useMutation({
    mutationFn: () => editsApi.reject(editId),
    onSuccess: () => {
      forgetEditChapter(editId);
      queryClient.removeQueries({ queryKey: queryKeys.edit(editId) });
      // Текст главы не менялся: возвращаемся к нему без перезагрузки данных.
      navigate(chapterId ? PATHS.chapter(chapterId) : PATHS.books);
    },
    onError: (failure: unknown) => {
      setActionError(describeDecisionError(failure, REJECT_FAILED_MESSAGE));
    },
  });

  const data: EditPreviewResponse | undefined = previewQuery.data;
  const notFound = previewQuery.isError && isNotFound(previewQuery.error);

  // Правка уже решена или удалена: подсказка о её главе больше не нужна.
  useEffect(() => {
    if (notFound) {
      forgetEditChapter(editId);
    }
  }, [editId, notFound]);

  const busy = applyMutation.isPending || rejectMutation.isPending;
  const backTo = chapterId ? PATHS.chapter(chapterId) : PATHS.books;
  const backLabel = chapterId ? "Назад к главе" : "Назад к книгам";

  return (
    <Screen labelledBy="edit-preview-title">
      <Header
        title="Предпросмотр правки"
        titleId="edit-preview-title"
        subtitle={data?.chapterTitle}
        backTo={backTo}
        backLabel={backLabel}
      />

      {previewQuery.isPending ? (
        <Loading label="Загружаю предпросмотр…" />
      ) : null}

      {notFound ? (
        <ErrorState title="Не найдено." message="Правка не найдена среди ваших правок." />
      ) : null}

      {previewQuery.isError && !notFound ? (
        <ErrorState
          message={describeError(previewQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void previewQuery.refetch();
          }}
        />
      ) : null}

      {data ? (
        <>
          <section className="edit-preview" aria-labelledby="edit-preview-summary">
            <h2 className="edit-preview__title" id="edit-preview-summary">
              Что изменится
            </h2>
            <p className="edit-preview__summary">{data.summary}</p>
            <p className="edit-preview__meta">
              {`Абзац ${data.fragment.paragraphIndex + 1} · глава «${data.chapterTitle}»`}
            </p>
            <div className="edit-preview__fragment">
              <div className="edit-preview__fragment-part edit-preview__fragment-part--before">
                <h3 className="edit-preview__fragment-title">До</h3>
                <p className="edit-preview__fragment-text">{data.fragment.before}</p>
              </div>
              <div className="edit-preview__fragment-part edit-preview__fragment-part--after">
                <h3 className="edit-preview__fragment-title">После</h3>
                <p className="edit-preview__fragment-text">{data.fragment.after}</p>
              </div>
            </div>
          </section>

          <div className="edit-preview__actions">
            <Button
              variant="primary"
              fullWidth
              loading={applyMutation.isPending}
              disabled={busy}
              onClick={() => {
                setActionError(null);
                applyMutation.mutate();
              }}
            >
              Применить
            </Button>
            <Button
              variant="secondary"
              fullWidth
              loading={rejectMutation.isPending}
              disabled={busy}
              onClick={() => {
                setActionError(null);
                rejectMutation.mutate();
              }}
            >
              Отменить
            </Button>
          </div>

          {actionError !== null ? (
            <>
              <ErrorState
                title="Не удалось завершить правку"
                message={actionError}
              />
              <p className="edit-preview__hint">
                {chapterId ? (
                  <Link className="button button--secondary" to={PATHS.edit(chapterId)}>
                    Построить правку заново
                  </Link>
                ) : (
                  <Link className="button button--secondary" to={PATHS.books}>
                    Открыть книги
                  </Link>
                )}
              </p>
            </>
          ) : null}
        </>
      ) : null}
    </Screen>
  );
}

/**
 * Русский текст ошибки решения. Устаревший план и повторное решение приходят
 * как `409` с понятным сообщением сервера; экран только уточняет формулировку,
 * чтобы автор понимал следующий шаг.
 */
function describeDecisionError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.code === "edit_stale") {
      return STALE_MESSAGE;
    }
    if (error.code === "edit_already_decided") {
      return ALREADY_DECIDED_MESSAGE;
    }
  }
  return describeError(error, fallback);
}

/**
 * Кладёт главу из ответа применения в кэш: экран «Глава» показывает новый текст
 * и объём без второго `GET`, а структура книги — новый объём главы.
 */
function putAppliedChapter(queryClient: QueryClient, chapter: ApiChapterText): void {
  queryClient.setQueryData<ChapterTextResponse>(
    queryKeys.chapter(chapter.id),
    (previous) => (previous ? { ...previous, chapter } : previous),
  );

  queryClient.setQueriesData<ChapterStructure>(
    { queryKey: ["structure"] },
    (previous) => {
      if (!previous) {
        return previous;
      }
      const existing = previous.chapters.find((entry) => entry.id === chapter.id);
      if (!existing) {
        return previous;
      }
      return {
        ...previous,
        chapters: previous.chapters.map((entry) =>
          entry.id === chapter.id ? { ...entry, wordCount: chapter.wordCount } : entry,
        ),
        totalWords: Math.max(
          0,
          previous.totalWords + chapter.wordCount - existing.wordCount,
        ),
      };
    },
  );
}
