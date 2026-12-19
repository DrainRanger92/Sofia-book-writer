/**
 * Экран «Экспорт» (specs/003-tma/plan.md §5.1, US-5, T-016;
 * specs/009-tma-prototype-redesign/plan.md §7.6, 009/T-015).
 *
 * Экран собирает файл через `POST /api/export` и не скачивает его: сервер
 * сам отправляет Markdown/DOCX в личный чат автора (ADR-025), а TMA получает
 * квитанцию — имя файла и формат. Поэтому здесь нет предпросмотра содержимого
 * и ссылки на скачивание, только подтверждение «Файл отправлен в чат бота».
 *
 * Данные — только владельца: `GET /api/books` даёт книги и активную книгу,
 * `GET /api/books/:bookId/chapters` — главы выбранной книги. По умолчанию
 * выбирается активная книга, но экран работает и без неё: тогда автор сам
 * выбирает книгу. Открытие из экрана «Глава» (`/export?bookId=…&chapterId=…`)
 * предвыбирает книгу, главу и вариант «глава»; чужая или исчезнувшая цель не
 * подставляется и объясняется сообщением «Не найдено.».
 *
 * Область («вся книга»/«глава») и формат — карточки-сегменты с явным активным
 * состоянием; под ними показывается предпросмотр имени файла «Будет отправлен:
 * …» по тому же правилу, что у сервера (`<слаг>-<дата UTC>.<расширение>`), а
 * пока формат не выбран — только название цели. Оформление — в терминах
 * токенов дизайн-системы (шрифты `--font-display`/`--font-body`, зоны ≥44 px,
 * 320–430 px без горизонтальной прокрутки), каркас — `AppLayout` и `Header` с
 * возвратом.
 *
 * Экспорт ничего не меняет: экран не вызывает `activate`, не пишет структуру в
 * кэш и не трогает текст главы. Формат выбирается явно (по умолчанию не
 * выбран), кнопка блокируется на время запроса, а `Idempotency-Key` живёт на
 * всю попытку для выбранной цели и формата: повтор после обрыва и повторное
 * нажатие возвращают сохранённый ответ и не отправляют второй файл. Ошибка
 * показывается русским текстом с «Повторить» и не сбрасывает выбор, `404` —
 * «Не найдено.» без повтора.
 */
import {
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import type { BooksResponse, ExportResponse } from "@contracts";
import { useBooksApi, useChaptersApi, useExportApi } from "../api/context";
import {
  EXPORT_FORMAT_OPTIONS,
  EXPORT_FORMAT_REQUIRED_MESSAGE,
  type ExportFormat,
  type ExportScope,
} from "../api/export";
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
import {
  exportFileName,
  type ExportFileExtension,
} from "../lib/export-filename";
import { isUuid, newIdempotencyKey } from "../lib/uuid";
import { wordsLabel } from "../lib/words";
import { PATHS } from "../paths";

const BOOKS_LOAD_FAILED_MESSAGE =
  "Не удалось загрузить книги. Попробуйте ещё раз.";
const CHAPTERS_LOAD_FAILED_MESSAGE =
  "Не удалось загрузить главы книги. Попробуйте ещё раз.";
const EXPORT_FAILED_MESSAGE = "Не удалось отправить файл. Попробуйте ещё раз.";
const NOT_FOUND_MESSAGE =
  "Книга или глава не найдена среди ваших. Выберите другую цель.";
const PRESELECT_NOT_FOUND_MESSAGE =
  "Не найдено. Книга или глава из ссылки недоступна — выберите цель вручную.";
const PICK_BOOK_MESSAGE = "Выберите книгу.";
const PICK_CHAPTER_MESSAGE = "Выберите главу.";
const SENT_MESSAGE = "Файл отправлен в чат бота";
const PREVIEW_LABEL = "Предпросмотр файла";

/** Расширение файла в предпросмотре имени: совпадает с рендерерами сервера. */
const FORMAT_EXTENSION: Readonly<Record<ExportFormat, ExportFileExtension>> = {
  markdown: "md",
  docx: "docx",
};

/** Параметры ссылки из экрана «Глава»: ids проверяются до запросов. */
interface Preselection {
  bookId: string | null;
  chapterId: string | null;
}

/** Выбор автора: книга, глава (если экспортируем главу) и что экспортируем. */
interface Selection {
  bookId: string;
  chapterId: string | null;
  scope: ExportScope;
}

/** Одна попытка экспорта: цель, формат и ключ идемпотентности этой попытки. */
interface ExportAttempt {
  scope: ExportScope;
  targetId: string;
  format: ExportFormat;
  idempotencyKey: string;
}

/** Отказ экспорта: русский текст и признак «не найдено» (без повтора). */
interface ExportFailure {
  message: string;
  notFound: boolean;
}

/**
 * Экран `/export`. Параметры `bookId`/`chapterId` — предвыбор из главы; без них
 * экран открывается на активной книге, а при её отсутствии — на пустом выборе.
 */
export function ExportScreen(): ReactNode {
  const [searchParams] = useSearchParams();
  const preselect: Preselection = {
    bookId: readUuidParam(searchParams, "bookId"),
    chapterId: readUuidParam(searchParams, "chapterId"),
  };
  // Возврат из предвыбора ведёт в ту главу, откуда автор пришёл; иначе — к
  // книгам. Адрес не зависит от текущего выбора, иначе «назад» прыгал бы.
  const backTo =
    preselect.chapterId !== null
      ? PATHS.chapter(preselect.chapterId)
      : PATHS.books;

  return (
    <Screen labelledBy="export-title">
      <Header title="Экспорт" titleId="export-title" backTo={backTo} />
      <ExportForm preselect={preselect} />
    </Screen>
  );
}

interface ExportFormProps {
  preselect: Preselection;
}

/**
 * Форма экспорта: книги владельца, главы выбранной книги, цель, формат и
 * отправка. Все запросы идут через `ApiClientProvider`, поэтому компонентный
 * тест подменяет транспорт и не выходит в сеть.
 */
function ExportForm({ preselect }: ExportFormProps): ReactNode {
  const booksApi = useBooksApi();
  const chaptersApi = useChaptersApi();
  const exportApi = useExportApi();

  const booksQuery = useQuery({
    queryKey: queryKeys.books,
    queryFn: ({ signal }) => booksApi.list({ signal }),
  });

  // `picked === null` — автор ещё ничего не менял, поэтому действует предвыбор
  // (книга из ссылки, затем активная). После первого выбора состояние автора
  // важнее ссылки и ответов сервера.
  const [picked, setPicked] = useState<Selection | null>(null);
  const [format, setFormat] = useState<ExportFormat | null>(null);
  const [result, setResult] = useState<ExportResponse | null>(null);
  const [failure, setFailure] = useState<ExportFailure | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  // Ключ идемпотентности на выбранную цель и формат; сбрасывается при смене
  // выбора, чтобы другой запрос не получил чужой сохранённый ответ.
  const keyRef = useRef<string | null>(null);
  // Синхронный барьер от второго submit до перерисовки: `disabled` появляется
  // только после ответа React, а два клика могут прийти подряд.
  const submittingRef = useRef(false);

  const booksData: BooksResponse | undefined = booksQuery.data;
  const books = booksData?.books ?? [];

  const preselectBook =
    preselect.bookId === null
      ? null
      : (books.find((book) => book.id === preselect.bookId) ?? null);
  const activeBook =
    booksData?.activeBookId == null
      ? null
      : (books.find((book) => book.id === booksData.activeBookId) ?? null);
  const defaultBookId = preselectBook?.id ?? activeBook?.id ?? null;
  const selectedBookId = picked !== null ? picked.bookId : defaultBookId;
  // Книга нужна только для подсказки пустой книги; при исчезнувшей книге
  // структура ответит `404` и покажет «Не найдено.».
  const selectedBook =
    selectedBookId === null
      ? null
      : (books.find((book) => book.id === selectedBookId) ?? null);

  // Пустой id отключает запрос: без выбранной книги главы не читаются.
  const structureBookId = selectedBookId ?? "";
  const structureQuery = useQuery({
    queryKey: queryKeys.structure(structureBookId),
    enabled: structureBookId !== "",
    queryFn: ({ signal }) => chaptersApi.structure(structureBookId, { signal }),
  });
  const structure = structureQuery.data;

  // Глава из ссылки действует, только пока автор не сделал свой выбор и только
  // если она принадлежит предвыбранной книге: иначе чужой id молча подставился
  // бы к активной книге.
  const preselectChapter =
    picked === null &&
    preselect.bookId !== null &&
    preselect.chapterId !== null &&
    structure !== undefined &&
    structure.book.id === preselect.bookId
      ? (structure.chapters.find(
          (chapter) => chapter.id === preselect.chapterId,
        ) ?? null)
      : null;
  const selectedChapterId =
    picked !== null ? picked.chapterId : (preselectChapter?.id ?? null);
  const scope: ExportScope =
    picked !== null ? picked.scope : preselectChapter !== null ? "chapter" : "book";
  // Цель предпросмотра: книга или выбранная глава, чьё название попадёт в имя
  // файла. Пока формат не выбран, показываем только цель — без расширения.
  const selectedChapter =
    selectedChapterId === null
      ? null
      : (structure?.chapters.find(
          (chapter) => chapter.id === selectedChapterId,
        ) ?? null);
  const previewTargetTitle =
    scope === "book"
      ? (selectedBook?.title ?? null)
      : (selectedChapter?.title ?? null);
  const previewFileName =
    previewTargetTitle !== null && format !== null
      ? exportFileName(
          previewTargetTitle,
          new Date(),
          scope === "book" ? "book" : "chapter",
          FORMAT_EXTENSION[format],
        )
      : null;
  const previewText =
    previewFileName !== null
      ? `Будет отправлен: ${previewFileName}`
      : previewTargetTitle !== null
        ? `Будет отправлен: ${previewTargetTitle}`
        : "Будет отправлен: выберите цель";
  // Экспорт возможен, когда книги загрузились и структура выбранной книги уже
  // известна: без глав нельзя проверить цель «глава» и показать формат.
  const ready = selectedBookId !== null && structure !== undefined;

  const preselectBookMissing =
    booksData !== undefined &&
    preselect.bookId !== null &&
    preselectBook === null;
  const preselectChapterMissing =
    picked === null &&
    preselect.bookId !== null &&
    preselect.chapterId !== null &&
    structure !== undefined &&
    structure.book.id === preselect.bookId &&
    !structure.chapters.some(
      (chapter) => chapter.id === preselect.chapterId,
    );

  const mutation = useMutation({
    mutationFn: (attempt: ExportAttempt) =>
      exportApi.send(
        {
          scope: attempt.scope,
          targetId: attempt.targetId,
          format: attempt.format,
        },
        attempt.idempotencyKey,
      ),
    onSuccess: (response) => {
      setFailure(null);
      setResult(response);
    },
    onError: (error: unknown) => {
      setResult(null);
      setFailure(
        isNotFound(error)
          ? { notFound: true, message: NOT_FOUND_MESSAGE }
          : {
              notFound: false,
              message: describeError(error, EXPORT_FAILED_MESSAGE),
            },
      );
    },
  });
  const pending = mutation.isPending;

  /**
   * Смена цели или формата начинает новую попытку: прошлая квитанция и ошибка
   * больше не относятся к выбору, а старый ключ получил бы чужой ответ.
   */
  function clearRequest(): void {
    keyRef.current = null;
    setResult(null);
    setFailure(null);
    setValidation(null);
  }

  function handleBookChange(event: ChangeEvent<HTMLSelectElement>): void {
    clearRequest();
    const bookId = event.target.value;
    setPicked(
      bookId === ""
        ? null
        : { bookId, chapterId: null, scope: "book" },
    );
  }

  function handleScopeChange(next: ExportScope): void {
    if (selectedBookId === null) {
      return;
    }
    clearRequest();
    // При переходе к главе подставляется первая глава книги, чтобы экспорт
    // главы работал без лишнего шага; автор может выбрать другую.
    const firstChapterId = structure?.chapters[0]?.id ?? null;
    setPicked({
      bookId: selectedBookId,
      chapterId:
        next === "chapter" ? (selectedChapterId ?? firstChapterId) : selectedChapterId,
      scope: next,
    });
  }

  function handleChapterChange(event: ChangeEvent<HTMLSelectElement>): void {
    if (selectedBookId === null) {
      return;
    }
    clearRequest();
    setPicked({
      bookId: selectedBookId,
      chapterId: event.target.value,
      scope: "chapter",
    });
  }

  function handleFormatChange(next: ExportFormat): void {
    clearRequest();
    setFormat(next);
  }

  /** Проверяет выбор до запроса: ошибки формы не отправляют пустую цель. */
  function submit(): void {
    if (submittingRef.current || mutation.isPending) {
      return;
    }
    if (selectedBookId === null) {
      setValidation(PICK_BOOK_MESSAGE);
      return;
    }
    const targetId = scope === "book" ? selectedBookId : selectedChapterId;
    if (targetId === null) {
      setValidation(PICK_CHAPTER_MESSAGE);
      return;
    }
    if (format === null) {
      setValidation(EXPORT_FORMAT_REQUIRED_MESSAGE);
      return;
    }

    setValidation(null);
    setResult(null);
    setFailure(null);
    submittingRef.current = true;
    const idempotencyKey = keyRef.current ?? newIdempotencyKey();
    keyRef.current = idempotencyKey;
    mutation.mutate(
      { scope, targetId, format, idempotencyKey },
      {
        onSettled: () => {
          submittingRef.current = false;
        },
      },
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    submit();
  }

  return (
    <form className="export" onSubmit={handleSubmit} noValidate>
      {preselectBookMissing || preselectChapterMissing ? (
        <Toast tone="error" message={PRESELECT_NOT_FOUND_MESSAGE} />
      ) : null}

      {booksQuery.isPending ? <Loading label="Загрузка книг…" /> : null}

      {booksQuery.isError ? (
        <ErrorState
          message={describeError(booksQuery.error, BOOKS_LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void booksQuery.refetch();
          }}
        />
      ) : null}

      {booksQuery.isSuccess && books.length === 0 ? (
        <EmptyState
          title="Нет книг для экспорта"
          description="Создайте книгу и добавьте главы — затем вернитесь на этот экран."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              К книгам
            </Link>
          }
        />
      ) : null}

      {booksQuery.isSuccess && books.length > 0 ? (
        <>
          <div className="field export__field">
            <label className="field__label" htmlFor="export-book">
              Книга
            </label>
            <select
              id="export-book"
              className="field__control export__select"
              value={selectedBookId ?? ""}
              onChange={handleBookChange}
              disabled={pending}
            >
              <option value="" disabled>
                Выберите книгу
              </option>
              {books.map((book) => (
                <option key={book.id} value={book.id}>
                  {book.isActive ? `${book.title} · активная` : book.title}
                </option>
              ))}
            </select>
          </div>

          {selectedBookId === null ? (
            <p className="field__hint">
              Выберите книгу — покажем её главы и варианты «вся книга» или
              «глава».
            </p>
          ) : null}

          {selectedBookId !== null && structureQuery.isPending ? (
            <Loading label="Загрузка глав…" />
          ) : null}

          {selectedBookId !== null && structureQuery.isError ? (
            isNotFound(structureQuery.error) ? (
              <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
            ) : (
              <ErrorState
                message={describeError(
                  structureQuery.error,
                  CHAPTERS_LOAD_FAILED_MESSAGE,
                )}
                onRetry={() => {
                  void structureQuery.refetch();
                }}
              />
            )
          ) : null}

          {selectedBookId !== null && structure !== undefined ? (
            <>
              <fieldset className="export__group" disabled={pending}>
                <legend className="export__legend">Что экспортировать</legend>
                <p className="export__summary">
                  {`Глав: ${structure.chapters.length} · Всего: ${wordsLabel(
                    structure.totalWords,
                  )}`}
                </p>
                <div className="export__options">
                  <label
                    className={
                      scope === "book"
                        ? "export__option export__option--active"
                        : "export__option"
                    }
                  >
                    <input
                      type="radio"
                      name="export-scope"
                      value="book"
                      checked={scope === "book"}
                      onChange={() => {
                        handleScopeChange("book");
                      }}
                    />
                    <span className="export__option-text">Вся книга</span>
                  </label>
                  <label
                    className={
                      scope === "chapter"
                        ? "export__option export__option--active"
                        : "export__option"
                    }
                  >
                    <input
                      type="radio"
                      name="export-scope"
                      value="chapter"
                      checked={scope === "chapter"}
                      disabled={structure.chapters.length === 0}
                      onChange={() => {
                        handleScopeChange("chapter");
                      }}
                    />
                    <span className="export__option-text">Глава</span>
                  </label>
                </div>

                {structure.chapters.length === 0 ? (
                  <p className="field__hint">
                    {selectedBook
                      ? `В книге «${selectedBook.title}» пока нет глав — файл не будет создан.`
                      : "В книге пока нет глав."}
                  </p>
                ) : (
                  <div className="field export__field">
                    <label className="field__label" htmlFor="export-chapter">
                      Глава
                    </label>
                    <select
                      id="export-chapter"
                      className="field__control export__select"
                      value={selectedChapterId ?? ""}
                      onChange={handleChapterChange}
                      disabled={pending || scope !== "chapter"}
                    >
                      {selectedChapterId === null ? (
                        <option value="" disabled>
                          Выберите главу
                        </option>
                      ) : null}
                      {structure.chapters.map((chapter) => (
                        <option key={chapter.id} value={chapter.id}>
                          {chapter.title}
                        </option>
                      ))}
                    </select>
                    {scope !== "chapter" ? (
                      <p className="field__hint">
                        Выберите «Глава», чтобы отправить одну главу.
                      </p>
                    ) : null}
                  </div>
                )}
              </fieldset>

              <fieldset className="export__group" disabled={pending}>
                <legend className="export__legend">Формат</legend>
                <div className="export__options">
                  {EXPORT_FORMAT_OPTIONS.map((option) => (
                    <label
                      className={
                        format === option.value
                          ? "export__option export__option--active"
                          : "export__option"
                      }
                      key={option.value}
                    >
                      <input
                        type="radio"
                        name="export-format"
                        value={option.value}
                        checked={format === option.value}
                        onChange={() => {
                          handleFormatChange(option.value);
                        }}
                      />
                      <span className="export__option-text">
                        {option.label}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="export__preview" aria-live="polite">
                <p className="export__preview-label">{PREVIEW_LABEL}</p>
                <p className="export__preview-name">{previewText}</p>
              </div>
            </>
          ) : null}

          {validation !== null ? (
            <p className="field__error" role="alert">
              {validation}
            </p>
          ) : null}

          <Button
            type="submit"
            fullWidth
            loading={pending}
            disabled={!ready}
          >
            Отправить файл в чат
          </Button>

          {result?.kind === "sent" ? (
            <div className="export__result export__result--sent" role="status">
              <p className="export__result-title">{SENT_MESSAGE}</p>
              <p className="export__result-file">{result.filename}</p>
              <p className="field__hint">
                Скачивания в мини-приложении нет — файл уже в чате бота.
              </p>
            </div>
          ) : null}

          {result?.kind === "empty-book" ? (
            <div className="export__result export__result--empty" role="status">
              <p className="export__result-title">Экспортировать нечего</p>
              <p className="export__result-text">{result.message}</p>
            </div>
          ) : null}

          {failure !== null ? (
            <div className="state state--error" role="alert">
              <p className="state__title">
                {failure.notFound ? "Не найдено." : "Не удалось отправить файл"}
              </p>
              <p className="state__text">{failure.message}</p>
              {failure.notFound ? null : (
                <Button variant="secondary" onClick={submit}>
                  Повторить
                </Button>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </form>
  );
}

/** UUID из query-параметра: невалидный id не попадает в предвыбор и запросы. */
function readUuidParam(params: URLSearchParams, name: string): string | null {
  const value = params.get(name) ?? undefined;
  return isUuid(value) ? value : null;
}
