import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import type { ChapterTextResponse } from "@contracts";
import { useChaptersApi } from "../api/context";
import { queryKeys } from "../api/query";
import { EmptyState, ErrorState, Header, Loading, Screen } from "../components";
import { describeError, isNotFound } from "../lib/errors";
import { wordsLabel } from "../lib/words";
import { PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";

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
 * Действие «Диктовать» ведёт на экран диктовки (T-014); «Правка голосом» и
 * «Экспорт» появятся вместе со своими задачами (T-015, T-016), поэтому сейчас
 * других мёртвых кнопок здесь нет.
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

/** Текст одной главы: запрос, состояния и возврат к главам книги. */
function ChapterReader({ chapterId }: ChapterReaderProps): ReactNode {
  const api = useChaptersApi();

  const chapterQuery = useQuery({
    queryKey: queryKeys.chapter(chapterId),
    queryFn: ({ signal }) => api.text(chapterId, { signal }),
  });

  const data: ChapterTextResponse | undefined = chapterQuery.data;
  const notFound = chapterQuery.isError && isNotFound(chapterQuery.error);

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
        <ChapterTextView chapter={data.chapter} />
      ) : null}
    </Screen>
  );
}

interface ChapterTextViewProps {
  chapter: ChapterTextResponse["chapter"];
}

/** Разметка прочитанной главы: заголовок, объём и полный текст. */
function ChapterTextView({ chapter }: ChapterTextViewProps): ReactNode {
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
      </div>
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
