/**
 * Обработчики не подтверждённых текстов и черновиков TMA
 * (specs/007-dictation-drafts/plan.md §6.2): список с поиском, детали,
 * переименование, постановка форматирования, перевод в черновик, подтверждение
 * записи в главу и удаление.
 *
 * Бизнес-логики здесь нет: владелец приходит только из проверенной подписи
 * `initData` (`context.author()`), жизненный цикл записи и подтверждение
 * выполняет `DictationTextService`. HTTP-слой валидирует параметры/тело по
 * `zod`-контрактам, маппит результат в DTO и доменные ошибки в русские коды:
 * чужая/несуществующая запись и чужая явная глава дают одинаковый
 * `404 not_found` без названий, текста и id; `format_not_ready` и
 * `chapter_busy` — `409` без деталей провайдера.
 *
 * Мутирующие POST (`format`, `draft`, `confirm`) входят в `IDEMPOTENT_ROUTES`:
 * повтор с тем же ключом получает сохранённый ответ и не создаёт вторую задачу,
 * запись или текст в главе. `DELETE`, `PATCH` и `GET` идемпотентны по смыслу и
 * работают без `Idempotency-Key`; повтор `PATCH` с тем же названием возвращает
 * тот же результат, `DELETE` своей записи — `204`, чужая/несуществующая — `404`.
 */
import {
  DICTATION_FORMAT_NOT_READY_MESSAGE,
  DICTATION_TITLE_TOO_LONG_MESSAGE,
  dictationTextConfirmRequestSchema,
  dictationTextIdParamSchema,
  dictationTextsListQuerySchema,
  dictationTextTitleRequestSchema,
  type DictationTextConfirmResponse,
  type DictationTextDetailResponse,
  type DictationTextDraftResponse,
  type DictationTextFormatResponse,
  type DictationTextsListResponse,
  type DictationTextTarget,
} from "../../../api/contracts.js";
import type {
  DictationConfirmOutcome,
  DictationText,
} from "../../../domain/dictation-texts.js";
import {
  DictationTextNotFoundError,
  DictationTitleTooLongError,
  EmptyDictationTextError,
  FormatNotReadyError,
} from "../../../domain/dictation-texts.js";
import { NotFoundError } from "../../../domain/errors.js";
import type { ChapterService } from "../../../services/chapters.js";
import type { DictationTextService } from "../../../services/dictation-texts.js";
import type { FormattingQueue } from "../../../services/formatting-queue.js";
import {
  toApiChapterText,
  toApiDictationTextDetail,
  toApiDictationTextListItem,
} from "../dto.js";
import {
  ApiError,
  EMPTY_RESULT_MESSAGE,
  NOT_FOUND_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "../errors.js";
import type { ApiRequestContext, ApiResponse, ApiRoute } from "../router.js";
import { parseApiInput } from "../validation.js";

export interface DictationTextHandlersDeps {
  /** Сервис текстов и черновиков; без базы его нет — маршруты отвечают 503. */
  dictationTexts: DictationTextService | undefined;
  /** Главы владельца для названий целевой главы/книги в DTO. */
  chapters?: ChapterService;
  /** Фоновая очередь форматирования: `wake()` после постановки задачи. */
  formattingQueue?: FormattingQueue;
}

/** Модуль не подтверждённых текстов и черновиков в таблице маршрутов API. */
export function createDictationTextRoutes({
  dictationTexts,
  chapters,
  formattingQueue,
}: DictationTextHandlersDeps): ApiRoute[] {
  function requireService(): DictationTextService {
    if (dictationTexts === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    return dictationTexts;
  }

  return [
    {
      method: "GET",
      pattern: "/api/dictation/texts",
      handler: (context) =>
        listDictationTexts(requireService(), chapters, context),
    },
    {
      method: "POST",
      pattern: "/api/dictation/texts/:textId/format",
      handler: (context) =>
        formatDictationText(
          requireService(),
          chapters,
          formattingQueue,
          context,
        ),
    },
    {
      method: "POST",
      pattern: "/api/dictation/texts/:textId/draft",
      handler: (context) =>
        draftDictationText(requireService(), chapters, context),
    },
    {
      method: "POST",
      pattern: "/api/dictation/texts/:textId/confirm",
      handler: (context) =>
        confirmDictationText(requireService(), chapters, context),
    },
    {
      method: "GET",
      pattern: "/api/dictation/texts/:textId",
      handler: (context) =>
        getDictationText(requireService(), chapters, context),
    },
    {
      method: "PATCH",
      pattern: "/api/dictation/texts/:textId",
      handler: (context) =>
        renameDictationText(requireService(), chapters, context),
    },
    {
      method: "DELETE",
      pattern: "/api/dictation/texts/:textId",
      handler: (context) => deleteDictationText(requireService(), context),
    },
  ];
}

/**
 * Разрешает цель записи в DTO с названиями книги и главы. Чтение идёт только
 * через owner-scoped `ChapterService`; удалённая/чужая глава даёт `null`, а
 * записи с одинаковой целевой главой переиспользуют один запрос.
 */
async function resolveTarget(
  ownerId: string,
  chapters: ChapterService | undefined,
  text: DictationText,
  cache: Map<string, Promise<DictationTextTarget | null>>,
): Promise<DictationTextTarget | null> {
  const chapterId = text.targetChapterId;
  if (chapterId === null || chapters === undefined) {
    return null;
  }
  let resolved = cache.get(chapterId);
  if (resolved === undefined) {
    resolved = chapters
      .getChapterContext(ownerId, chapterId)
      .then((context): DictationTextTarget => ({
        bookId: context.book.id,
        bookTitle: context.book.title,
        chapterId: context.chapter.id,
        chapterTitle: context.chapter.title,
      }))
      .catch((error: unknown) => {
        // Глава удалена между чтением записи и разрешением цели: цель `null`.
        if (error instanceof NotFoundError) {
          return null;
        }
        throw error;
      });
    cache.set(chapterId, resolved);
  }
  return resolved;
}

function targetCache(): Map<string, Promise<DictationTextTarget | null>> {
  return new Map<string, Promise<DictationTextTarget | null>>();
}

async function detailResponse(
  ownerId: string,
  chapters: ChapterService | undefined,
  text: DictationText,
): Promise<DictationTextDetailResponse> {
  const target = await resolveTarget(ownerId, chapters, text, targetCache());
  return { text: toApiDictationTextDetail(text, target) };
}

/**
 * `GET /api/dictation/texts`: активные записи владельца, новые первыми.
 * Необязательный `q` читается из query через схему и уходит в
 * `DictationTextService.searchActive`: пустой/пробельный запрос возвращает
 * весь активный список, иначе — поиск по названию и сырому тексту без учёта
 * регистра. Состав, статусы и порядок записей не меняются.
 */
async function listDictationTexts(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const input = parseApiInput(dictationTextsListQuerySchema, {
    q: context.url.searchParams.get("q") ?? undefined,
  });
  const author = await context.author();
  const texts = await service.searchActive(author.id, input.q);
  const cache = targetCache();
  const items = await Promise.all(
    texts.map(async (text) =>
      toApiDictationTextListItem(
        text,
        await resolveTarget(author.id, chapters, text, cache),
      ),
    ),
  );
  const body: DictationTextsListResponse = { items };
  return { status: 200, body };
}

/** `GET /api/dictation/texts/:textId`: детали записи владельца. */
async function getDictationText(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = requireTextId(context.params["textId"]);
  const author = await context.author();
  const text = await service.get(author.id, textId);
  if (text === null) {
    throw notFound();
  }
  return { status: 200, body: await detailResponse(author.id, chapters, text) };
}

/**
 * `PATCH /api/dictation/texts/:textId`: `{ title: string | null }`.
 *
 * Идемпотентно и не требует `Idempotency-Key`: повтор с тем же названием
 * возвращает тот же результат. Невалидный id отсекается до SQL и вместе с
 * чужой/несуществующей/удалённой/подтверждённой записью даёт одинаковый
 * `404 not_found` без названий, текста и id. Нормализацию (`null`, пустая и
 * пробельная строка → `null`) и предел 200 code points выполняет
 * `DictationTextService.rename`; превышение — `400 title_too_long` без потери
 * текста.
 */
async function renameDictationText(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = parseTextIdOrNotFound(context.params["textId"]);
  const input = parseApiInput(
    dictationTextTitleRequestSchema,
    await context.jsonBody(),
  );
  const author = await context.author();
  let text: DictationText | null;
  try {
    text = await service.rename(author.id, textId, input.title);
  } catch (error) {
    if (error instanceof DictationTitleTooLongError) {
      throw new ApiError(
        400,
        "title_too_long",
        DICTATION_TITLE_TOO_LONG_MESSAGE,
      );
    }
    throw error;
  }
  if (text === null) {
    throw notFound();
  }
  return { status: 200, body: await detailResponse(author.id, chapters, text) };
}

/**
 * `POST /api/dictation/texts/:textId/format`: ставит фоновую задачу (`202`),
 * не меняя главу и сырой текст. Повтор для `queued`/`running` возвращает
 * текущее состояние без второй задачи; после `failed`/`ready` снова ставит.
 */
async function formatDictationText(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  formattingQueue: FormattingQueue | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = requireTextId(context.params["textId"]);
  const author = await context.author();
  const text = await service.requestFormat(author.id, textId);
  if (text === null) {
    throw notFound();
  }
  if (text.formatStatus === "queued") {
    // Сервис также уведомляет очередь через `onFormatRequested`; вызов из
    // HTTP-слоя будит воркер и в конфигурациях без этого колбэка.
    formattingQueue?.wake();
  }
  const body: DictationTextFormatResponse = await detailResponse(
    author.id,
    chapters,
    text,
  );
  return { status: 202, body };
}

/** `POST /api/dictation/texts/:textId/draft`: перевод в черновик без глав. */
async function draftDictationText(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = requireTextId(context.params["textId"]);
  const author = await context.author();
  const text = await service.saveDraft(author.id, textId);
  if (text === null) {
    throw notFound();
  }
  const body: DictationTextDraftResponse = await detailResponse(
    author.id,
    chapters,
    text,
  );
  return { status: 200, body };
}

/**
 * `POST /api/dictation/texts/:textId/confirm`: запись выбранного варианта в
 * главу. Повтор уже подтверждённой записи (в том числе с другим ключом) не
 * добавляет текст второй раз; при удалённой/отсутствующей целевой главе
 * возвращает `draft_saved`, не меняя ни одну главу.
 */
async function confirmDictationText(
  service: DictationTextService,
  chapters: ChapterService | undefined,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = requireTextId(context.params["textId"]);
  const input = parseApiInput(
    dictationTextConfirmRequestSchema,
    await context.jsonBody(),
  );
  const author = await context.author();

  let outcome: DictationConfirmOutcome;
  try {
    outcome = await service.confirm(author.id, textId, {
      variant: input.variant,
      chapterId: input.chapterId ?? null,
    });
  } catch (error) {
    throw mapConfirmError(error);
  }

  if (outcome.kind === "appended") {
    const body: DictationTextConfirmResponse = {
      kind: "appended",
      textId: outcome.textId,
      chapter: toApiChapterText(outcome.chapter),
      addedWords: outcome.addedWords,
    };
    return { status: 200, body };
  }
  const target = await resolveTarget(
    author.id,
    chapters,
    outcome.text,
    targetCache(),
  );
  const body: DictationTextConfirmResponse = {
    kind: "draft_saved",
    textId: outcome.textId,
    text: toApiDictationTextDetail(outcome.text, target),
    message: outcome.message,
  };
  return { status: 200, body };
}

/**
 * `DELETE /api/dictation/texts/:textId`: мягкое удаление и очистка текста.
 * `204` без тела; повторное удаление своей записи тоже `204`, чужая или
 * несуществующая — `404 not_found`.
 */
async function deleteDictationText(
  service: DictationTextService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const textId = requireTextId(context.params["textId"]);
  const author = await context.author();
  const removed = await service.remove(author.id, textId);
  if (!removed) {
    throw notFound();
  }
  return { status: 204, body: null };
}

function requireTextId(raw: string | undefined): string {
  return parseApiInput(dictationTextIdParamSchema, raw);
}

/**
 * `PATCH` невалидный id трактует как «не найдено»: до SQL не доходит и
 * неотличим от чужой/несуществующей записи (как `:chapterId`/`:editId`).
 */
function parseTextIdOrNotFound(raw: string | undefined): string {
  const parsed = dictationTextIdParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw notFound();
  }
  return parsed.data;
}

function notFound(): ApiError {
  return new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
}

/**
 * Доменные ошибки подтверждения → русские коды API. `ChapterBusyError` и
 * `NotFoundError` (явная чужая глава) уже маппятся общим `describeHttpError`;
 * здесь — только ошибки текстов, которых там нет.
 */
function mapConfirmError(error: unknown): unknown {
  if (error instanceof FormatNotReadyError) {
    return new ApiError(
      409,
      "format_not_ready",
      DICTATION_FORMAT_NOT_READY_MESSAGE,
    );
  }
  if (error instanceof DictationTextNotFoundError) {
    return notFound();
  }
  if (error instanceof EmptyDictationTextError) {
    return new ApiError(422, "empty_result", EMPTY_RESULT_MESSAGE);
  }
  return error;
}
