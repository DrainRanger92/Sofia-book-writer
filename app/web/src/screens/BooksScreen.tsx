import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { BookResponse, BooksResponse } from "@contracts";
import { useBooksApi } from "../api/context";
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
import { describeError } from "../lib/errors";
import {
  TITLE_MAX_LENGTH,
  validateBookTitle,
} from "../lib/validation";
import { newIdempotencyKey } from "../lib/uuid";
import { PATHS } from "../paths";

const CREATE_FAILED_MESSAGE = "Не удалось создать книгу. Попробуйте ещё раз.";
const LOAD_FAILED_MESSAGE = "Не удалось загрузить книги. Попробуйте ещё раз.";
const ACTIVATE_FAILED_MESSAGE = "Не удалось переключить книгу. Попробуйте ещё раз.";

/**
 * Экран «Книги» (specs/003-tma/plan.md §5.1): список книг владельца, создание
 * новой и переключение активной.
 *
 * Владелец не передаётся из UI: `GET /api/books` возвращает только книги
 * автора из проверенного `initData`. Экран показывает загрузку, пустое
 * состояние, ошибку с повтором и блокирует действия на время запроса.
 * Создание идёт под `Idempotency-Key`, один ключ на логическую попытку, поэтому
 * двойное нажатие и повтор после обрыва не создают вторую книгу.
 */
export function BooksScreen(): ReactNode {
  const api = useBooksApi();
  const queryClient = useQueryClient();
  const titleInput = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState("");
  const [titleError, setTitleError] = useState<string | undefined>(undefined);
  const [createError, setCreateError] = useState<string | undefined>(undefined);
  const [activateError, setActivateError] = useState<string | undefined>(undefined);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  // Синхронный guard: второй submit до перерисовки не отправляет запрос.
  const submitting = useRef(false);
  // Ключ переиспользуется при повторе после сетевой ошибки и сбрасывается,
  // когда автор меняет название или книга создана.
  const idempotencyKey = useRef<string | null>(null);

  const booksQuery = useQuery({
    queryKey: queryKeys.books,
    queryFn: ({ signal }) => api.list({ signal }),
  });

  const applyBooksResponse = (response: BookResponse): void => {
    queryClient.setQueryData<BooksResponse>(queryKeys.books, (current) => {
      const books = current?.books ?? [];
      const exists = books.some((book) => book.id === response.book.id);
      const next = exists
        ? books.map((book) => ({ ...book, isActive: book.id === response.activeBookId }))
        : [...books, response.book];
      return {
        books: next.map((book) => ({
          ...book,
          isActive: book.id === response.activeBookId,
        })),
        activeBookId: response.activeBookId,
      };
    });
    // Список перечитывается с сервера: порядок и активная книга — его данные.
    void queryClient.invalidateQueries({ queryKey: queryKeys.books });
  };

  const createMutation = useMutation({
    mutationFn: ({ value, key }: { value: string; key: string }) =>
      api.create(value, key),
    onSuccess: (response) => {
      idempotencyKey.current = null;
      setTitle("");
      setTitleError(undefined);
      setCreateError(undefined);
      applyBooksResponse(response);
    },
    onError: (error) => {
      setCreateError(describeError(error, CREATE_FAILED_MESSAGE));
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  const activateMutation = useMutation({
    mutationFn: (bookId: string) => api.activate(bookId),
    onSuccess: (response) => {
      setActivateError(undefined);
      applyBooksResponse(response);
    },
    onError: (error) => {
      setActivateError(describeError(error, ACTIVATE_FAILED_MESSAGE));
    },
    onSettled: () => {
      setActivatingId(null);
    },
  });

  const createPending = createMutation.isPending;
  const activatePending = activateMutation.isPending;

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

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (submitting.current) {
      return;
    }
    const validation = validateBookTitle(title);
    if (!validation.ok) {
      setTitleError(validation.error);
      setCreateError(undefined);
      return;
    }
    const key = idempotencyKey.current ?? newIdempotencyKey();
    idempotencyKey.current = key;
    submitting.current = true;
    setTitleError(undefined);
    setCreateError(undefined);
    createMutation.mutate({ value: validation.value, key });
  }

  function handleActivate(bookId: string): void {
    if (activatePending) {
      return;
    }
    setActivatingId(bookId);
    setActivateError(undefined);
    activateMutation.mutate(bookId);
  }

  const books = booksQuery.data?.books ?? [];

  return (
    <Screen labelledBy="books-title">
      <Header
        title="Книги"
        titleId="books-title"
        action={
          <Link className="button button--secondary" to={PATHS.drafts}>
            Черновики
          </Link>
        }
      />

      <form
        className="books__form"
        onSubmit={handleSubmit}
        noValidate
        aria-labelledby="books-form-title"
      >
        <h2 className="visually-hidden" id="books-form-title">
          Новая книга
        </h2>
        <Field
          label="Название книги"
          name="title"
          value={title}
          onChange={handleTitleChange}
          placeholder="Например, «Моя первая книга»"
          hint={`1…${TITLE_MAX_LENGTH} символов`}
          error={titleError}
          disabled={createPending}
          inputRef={titleInput}
        />
        <Button
          type="submit"
          fullWidth
          loading={createPending}
          disabled={createPending}
        >
          Создать
        </Button>
        {createError ? (
          <p className="field__error" role="alert">
            {createError}
          </p>
        ) : null}
      </form>

      {booksQuery.isPending ? <Loading label="Загрузка книг…" /> : null}

      {booksQuery.isError ? (
        <ErrorState
          message={describeError(booksQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void booksQuery.refetch();
          }}
        />
      ) : null}

      {booksQuery.isSuccess && books.length === 0 ? (
        <EmptyState
          title="У вас пока нет книг"
          description="Создайте первую книгу — она сразу станет активной."
          action={
            <Button variant="secondary" onClick={focusTitle}>
              Создать книгу
            </Button>
          }
        />
      ) : null}

      {booksQuery.isSuccess && books.length > 0 ? (
        <section className="books" aria-labelledby="books-list-title">
          <h2 className="visually-hidden" id="books-list-title">
            Ваши книги
          </h2>
          {/* Жёсткого лимита нет: список растёт и прокручивается страницей. */}
          <ul className="books__list">
            {books.map((book) => (
              <li
                key={book.id}
                className={book.isActive ? "book book--active" : "book"}
                aria-current={book.isActive ? "true" : undefined}
              >
                <div className="book__head">
                  <span className="book__title">{book.title}</span>
                  {book.isActive ? (
                    <span className="book__badge">Активная</span>
                  ) : null}
                </div>
                <div className="book__actions">
                  {book.isActive ? null : (
                    <Button
                      variant="secondary"
                      loading={activatingId === book.id}
                      disabled={activatePending}
                      onClick={() => {
                        handleActivate(book.id);
                      }}
                    >
                      Сделать активной
                      <span className="visually-hidden">
                        {` книгу «${book.title}»`}
                      </span>
                    </Button>
                  )}
                  <Link
                    className="button button--secondary"
                    to={PATHS.chapters(book.id)}
                  >
                    Главы
                    <span className="visually-hidden">{` книги «${book.title}»`}</span>
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Toast
        tone="error"
        message={activateError}
        onClose={() => {
          setActivateError(undefined);
        }}
      />
    </Screen>
  );
}
