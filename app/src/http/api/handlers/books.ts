/**
 * Обработчики книг TMA (specs/003-tma/plan.md §4.2):
 * `GET /api/books`, `POST /api/books`, `POST /api/books/:bookId/activate`,
 * `PATCH /api/books/:bookId`, `DELETE /api/books/:bookId`.
 *
 * Бизнес-логики здесь нет: владелец приходит из проверенной подписи `initData`
 * (`context.author()`), операции выполняет `BookService`, поэтому HTTP-слой и
 * бот работают с одними и теми же книгами и одной активной книгой в
 * `author_settings`. Обработчик только валидирует вход схемами контракта и
 * переводит доменную модель в DTO (`ApiBook`), не раскрывая `ownerId`.
 *
 * Чужой и несуществующий `bookId` неотличимы: `BookService` ищет книгу с
 * `ownerId`, а невалидный UUID отклоняется до запроса в базу. Оба случая дают
 * одинаковый `404 not_found` без названий и id. `PATCH` переименовывает книгу
 * владельца без смены активной книги/главы, глав и черновиков, а `DELETE`
 * каскадно снимает главы и сбрасывает активные настройки схемой. Оба не требуют
 * `Idempotency-Key`: повтор переименования идемпотентен, повтор удаления даёт
 * тот же `404`.
 */
import {
  bookIdParamSchema,
  createBookRequestSchema,
  renameBookRequestSchema,
  type BookResponse,
  type BooksResponse,
  type RenameBookResponse,
} from "../../../api/contracts.js";
import type { Book } from "../../../domain/types.js";
import type { BookService } from "../../../services/books.js";
import { toApiBook } from "../dto.js";
import {
  ApiError,
  NOT_FOUND_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "../errors.js";
import type { ApiRequestContext, ApiResponse, ApiRoute } from "../router.js";
import { parseApiInput } from "../validation.js";

export interface BookHandlersDeps {
  /** Сервис книг автора; без базы данных его нет — API отвечает 503. */
  books: BookService | undefined;
}

/**
 * Модуль книг в таблице маршрутов. `GET` и `POST` делят один путь, поэтому
 * роутер сам ответит `405` с `Allow` на неподдерживаемый метод.
 */
export function createBookRoutes({ books }: BookHandlersDeps): ApiRoute[] {
  /** Без базы данных книг нет: это недоступность TMA, а не пустой список. */
  function requireBooks(): BookService {
    if (books === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    return books;
  }

  return [
    {
      method: "GET",
      pattern: "/api/books",
      handler: (context) => listBooks(requireBooks(), context),
    },
    {
      method: "POST",
      pattern: "/api/books",
      handler: (context) => createBook(requireBooks(), context),
    },
    {
      method: "POST",
      pattern: "/api/books/:bookId/activate",
      handler: (context) => activateBook(requireBooks(), context),
    },
    {
      method: "PATCH",
      pattern: "/api/books/:bookId",
      handler: (context) => renameBook(requireBooks(), context),
    },
    {
      method: "DELETE",
      pattern: "/api/books/:bookId",
      handler: (context) => deleteBook(requireBooks(), context),
    },
  ];
}

/** `GET /api/books`: пустой список — валидное состояние, а не ошибка. */
async function listBooks(
  books: BookService,
  context: ApiRequestContext,
): Promise<{ status: number; body: BooksResponse }> {
  const author = await context.author();
  const list = await books.listBooks(author.id);
  return {
    status: 200,
    body: {
      books: list.books.map((book) => toApiBook(book, list.activeBookId)),
      activeBookId: list.activeBookId,
    },
  };
}

/**
 * `POST /api/books`: название 1…200 символов после `trim`; книга сразу
 * становится активной. Вызывается только под `Idempotency-Key`: повтор
 * получает сохранённый ответ и второй книги не создаёт.
 */
async function createBook(
  books: BookService,
  context: ApiRequestContext,
): Promise<{ status: number; body: BookResponse }> {
  const input = parseApiInput(createBookRequestSchema, await context.jsonBody());
  const author = await context.author();
  const book = await books.createBook(author.id, input.title);
  return { status: 201, body: toBookResponse(book) };
}

/** `POST /api/books/:bookId/activate`: книга проверяется с `ownerId` владельца. */
async function activateBook(
  books: BookService,
  context: ApiRequestContext,
): Promise<{ status: number; body: BookResponse }> {
  const bookId = requireBookId(context.params["bookId"]);
  const author = await context.author();
  const book = await books.switchActiveBook(author.id, bookId);
  return { status: 200, body: toBookResponse(book) };
}

/**
 * `PATCH /api/books/:bookId`: переименование книги владельца. Владелец — только
 * из `initData`; чужой, несуществующий и невалидный id дают одинаковый
 * `404 not_found`. Название проверяется схемой `renameBookRequestSchema`
 * (1…200 символов после `trim`), сервис нормализует пробелы. Активность книги
 * не меняется и возвращается фактической (`isActive`), `activeBookId`,
 * главы и черновики в ответ не входят и не меняются. `Idempotency-Key` не
 * требуется: повтор с тем же названием идемпотентен.
 */
async function renameBook(
  books: BookService,
  context: ApiRequestContext,
): Promise<{ status: number; body: RenameBookResponse }> {
  const bookId = requireBookId(context.params["bookId"]);
  const input = parseApiInput(renameBookRequestSchema, await context.jsonBody());
  const author = await context.author();
  const book = await books.renameBook(author.id, bookId, input.title);
  const active = await books.getActiveBook(author.id);
  return { status: 200, body: { book: toApiBook(book, active?.id ?? null) } };
}

/**
 * `DELETE /api/books/:bookId`: удаляет книгу владельца и отвечает `204` без
 * тела. Главы книги, активная книга автора и активная глава сбрасываются
 * каскадом схемы (`on delete cascade`/`set null`), черновики владельца остаются
 * активными с обнулённой целью. `Idempotency-Key` не требуется: повторное
 * удаление, чужой и невалидный id неотличимы и дают `404 not_found`.
 */
async function deleteBook(
  books: BookService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const bookId = requireBookId(context.params["bookId"]);
  const author = await context.author();
  await books.deleteBook(author.id, bookId);
  return { status: 204, body: null };
}

/**
 * `:bookId` приходит от клиента: не-UUID не должен доходить до SQL (иначе
 * `invalid input syntax for type uuid` стал бы 500). Ответ тот же, что у чужой
 * книги, — «не найдено» без подсказки о формате id.
 */
function requireBookId(raw: string | undefined): string {
  const parsed = bookIdParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
  return parsed.data;
}

/** DTO книги: без `ownerId` и без чужих данных. */
function toBookResponse(book: Book): BookResponse {
  return { book: toApiBook(book, book.id), activeBookId: book.id };
}
