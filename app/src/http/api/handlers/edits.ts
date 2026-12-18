/**
 * Обработчики правок TMA (specs/003-tma/plan.md §4, T-011, T-012):
 * `POST /api/edits/text|audio`, `GET /api/edits/:editId`,
 * `POST /api/edits/:editId/apply`, `POST /api/edits/:editId/reject` и
 * `POST /api/edits/undo`.
 *
 * Бизнес-логики здесь нет: владелец приходит из проверенной подписи `initData`
 * (`context.author()`), план строит и сохраняет `EditService` — тот же сервис,
 * что и у правки голосом в боте. Отличается только вход: текст инструкции из
 * JSON или сырое аудио WebView с заголовками `Content-Type` и
 * `X-Audio-Duration-Sec`.
 *
 * Ответ предпросмотра — `{ editId, chapterTitle, summary, fragment }`: только
 * `summary` и затронутый абзац. Полный текст главы наружу не отдаётся и в
 * `chapters.text` до подтверждения не меняется, поэтому ответ нельзя
 * использовать как чтение рукописи. `GET` возвращает тот же предпросмотр после
 * перезагрузки страницы; чужая, несуществующая и не-UUID правка дают одинаковый
 * `404 not_found`.
 *
 * Решение (T-012) вызывается без `Idempotency-Key`: применение, отказ и отмена
 * идемпотентны естественно (условный статус и compare-and-set по тексту).
 * Применение и отмена отдают обновлённую главу владельца — единственное место,
 * где в ответе есть текст рукописи; отказ и ошибки его не содержат.
 *
 * Ошибки провайдеров — `502` (`asr_failed`/`planning_failed`) без создания
 * правки; `Idempotency-Key` при этом освобождается слоем идемпотентности, и
 * отправку можно повторить.
 *
 * Путь `GET /api/edits/text|audio` совпадает с шаблоном `:editId`: это не id
 * правки, поэтому ответ — тот же `404 not_found`, что и на несуществующую.
 */
import {
  EDIT_INSTRUCTION_REQUIRED_MESSAGE,
  EDIT_PARAGRAPH_INDEX_HEADER,
  EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
  EDIT_SCOPE_VIOLATION_MESSAGE,
  editIdParamSchema,
  editInstructionRequestSchema,
  editParagraphIndexHeaderSchema,
  type EditApplyResponse,
  type EditPreviewFragment,
  type EditPreviewResponse,
  type EditRejectResponse,
  type EditUndoResponse,
} from "../../../api/contracts.js";
import type {
  EditConfirmResult,
  EditRejectResult,
  EditService,
  EditUndoResult,
  EditUploadProposeResult,
} from "../../../services/edits.js";
import { audioIntakeError, readAudioUpload } from "../audio-upload.js";
import { toApiChapterText } from "../dto.js";
import {
  ApiError,
  ASR_FAILED_MESSAGE,
  AUDIO_UNAVAILABLE_MESSAGE,
  CHAPTER_CHANGED_MESSAGE,
  EDIT_ALREADY_DECIDED_MESSAGE,
  EDIT_NOT_ACTIVE_CHAPTER_MESSAGE,
  EDIT_STALE_MESSAGE,
  NO_ACTIVE_CHAPTER_MESSAGE,
  NOT_FOUND_MESSAGE,
  NOTHING_TO_UNDO_MESSAGE,
  PLANNING_FAILED_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "../errors.js";
import type { ApiRequestContext, ApiResponse, ApiRoute } from "../router.js";
import { parseApiInput } from "../validation.js";

export interface EditHandlersDeps {
  /** Сервис правок; без базы и провайдеров его нет — маршруты отвечают 503. */
  edits: EditService | undefined;
}

/** Модуль правок в таблице маршрутов API. */
export function createEditRoutes({ edits }: EditHandlersDeps): ApiRoute[] {
  /** Без базы данных и провайдеров правок нет: это недоступность TMA. */
  function requireService(): EditService {
    if (edits === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    return edits;
  }

  return [
    {
      method: "POST",
      pattern: "/api/edits/text",
      handler: (context) => proposeTextEdit(requireService(), context),
    },
    {
      method: "POST",
      pattern: "/api/edits/audio",
      handler: (context) => proposeAudioEdit(requireService(), context),
    },
    // Отмена идёт раньше шаблона `:editId`: тогда access-лог показывает
    // собственный шаблон, а не вид правки с id `undo`.
    {
      method: "POST",
      pattern: "/api/edits/undo",
      handler: (context) => undoEdit(requireService(), context),
    },
    {
      method: "POST",
      pattern: "/api/edits/:editId/apply",
      handler: (context) => applyEdit(requireService(), context),
    },
    {
      method: "POST",
      pattern: "/api/edits/:editId/reject",
      handler: (context) => rejectEdit(requireService(), context),
    },
    {
      method: "GET",
      pattern: "/api/edits/:editId",
      handler: (context) => getEditPreview(requireService(), context),
    },
  ];
}

/**
 * `POST /api/edits/text`: инструкция текстом. План строится для активной главы
 * владельца; повтор с тем же `Idempotency-Key` получает сохранённый ответ и не
 * создаёт вторую правку.
 */
async function proposeTextEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const input = parseApiInput(
    editInstructionRequestSchema,
    await context.jsonBody(),
  );
  const author = await context.author();
  return proposedResponse(
    await edits.handleTextInstruction(
      author,
      input.instruction,
      input.paragraphIndex,
    ),
  );
}

/**
 * `POST /api/edits/audio`: инструкция голосом. Заголовки (включая
 * необязательный `X-Edit-Paragraph-Index`) проверяются до чтения тела, аудио
 * проходит ASR и планирование правки активной главы.
 */
async function proposeAudioEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  let paragraphIndex: number | undefined;
  try {
    paragraphIndex = parseParagraphIndexHeader(context);
  } catch (error) {
    // Тело не читаем: дренируем его, чтобы клиент получил ответ на запрос.
    context.request.resume();
    throw error;
  }
  const upload = await readAudioUpload(context);
  const author = await context.author();
  return proposedResponse(
    await edits.handleAudioInstruction(author, upload, paragraphIndex),
  );
}

/**
 * Необязательный заголовок области правки: целое ≥ 0. Повтор заголовка
 * неоднозначен и даёт тот же `400 validation_error`.
 */
function parseParagraphIndexHeader(context: ApiRequestContext): number | undefined {
  const header = context.request.headers[EDIT_PARAGRAPH_INDEX_HEADER];
  if (header === undefined) {
    return undefined;
  }
  const raw = Array.isArray(header) ? undefined : header;
  return parseApiInput(editParagraphIndexHeaderSchema, raw);
}

/**
 * `GET /api/edits/:editId`: предпросмотр сохранённой правки. Не-UUID
 * отклоняется до SQL (иначе `invalid input syntax for type uuid` стал бы 500) и
 * даёт тот же `404`, что и чужая правка.
 */
async function getEditPreview(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const editId = requireEditId(context.params["editId"]);
  const author = await context.author();
  const preview = await edits.getPreview(author.id, editId);
  if (preview.kind === "not-found") {
    throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
  return { status: 200, body: previewBody(preview) };
}

/**
 * `POST /api/edits/:editId/apply`: применяет план, если глава не менялась с
 * момента предпросмотра. `EditService.confirm` делает это одной транзакцией с
 * блокировкой главы, поэтому повтор и устаревший план не меняют текст.
 */
async function applyEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const editId = requireEditId(context.params["editId"]);
  const author = await context.author();
  return appliedResponse(await edits.confirm(author.id, editId));
}

/**
 * `POST /api/edits/:editId/reject`: отказ не трогает текст. Повторный отказ
 * видит уже принятое решение и текст не переписывает.
 */
async function rejectEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const editId = requireEditId(context.params["editId"]);
  const author = await context.author();
  return rejectedResponse(await edits.reject(author.id, editId));
}

/**
 * `POST /api/edits/undo`: отмена последней применённой правки активной главы.
 * Текст восстанавливается только если он всё ещё равен `after_text`.
 */
async function undoEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const author = await context.author();
  return undoneResponse(await edits.undo(author.id));
}

/**
 * Результат предложения правки → HTTP-ответ. Успех — `201`: правка создана в
 * статусе `proposed` и ждёт подтверждения. Ошибки модели и ASR — `502` без
 * создания правки; без активной главы — `409`, инструкция не тратится.
 */
function proposedResponse(result: EditUploadProposeResult): ApiResponse {
  switch (result.kind) {
    case "proposed":
      return { status: 201, body: previewBody(result) };
    case "no-active-chapter":
      throw new ApiError(409, "no_active_chapter", NO_ACTIVE_CHAPTER_MESSAGE);
    case "instruction-empty":
      // Пустая расшифровка или пустая инструкция: правка не создаётся.
      throw new ApiError(400, "validation_error", EDIT_INSTRUCTION_REQUIRED_MESSAGE);
    case "scope-invalid":
      // Индекс абзаца не найден в главе (или глава пуста): LLM не вызывался.
      throw new ApiError(
        400,
        "invalid_paragraph",
        EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
      );
    case "planning-failed":
      if (result.reason === "scope-violation") {
        // План вышел за выбранный абзац: правка не сохранена, глава не изменена.
        throw new ApiError(422, "scope_violation", EDIT_SCOPE_VIOLATION_MESSAGE);
      }
      throw new ApiError(502, "planning_failed", PLANNING_FAILED_MESSAGE);
    case "asr-failed":
      throw new ApiError(502, "asr_failed", ASR_FAILED_MESSAGE);
    case "audio-unavailable":
      throw new ApiError(409, "audio_unavailable", AUDIO_UNAVAILABLE_MESSAGE);
    case "audio-rejected":
      throw audioIntakeError(result.reason.kind);
  }
}

/**
 * Итог применения → HTTP. Успех — `200` с обновлённой главой: это единственный
 * ответ правок, где есть полный текст, и только текст главы самого владельца.
 */
function appliedResponse(result: EditConfirmResult): ApiResponse {
  switch (result.kind) {
    case "applied":
      return {
        status: 200,
        body: { kind: "applied", chapter: toApiChapterText(result.chapter) } satisfies EditApplyResponse,
      };
    case "stale":
      throw new ApiError(409, "edit_stale", EDIT_STALE_MESSAGE);
    case "invalid-plan":
      // План не применяется к текущему тексту, хотя хеш совпал: это тот же
      // «устаревший план» для автора — строим правку заново, текст не меняем.
      throw new ApiError(409, "edit_stale", EDIT_STALE_MESSAGE);
    case "no-active-chapter":
      throw new ApiError(409, "no_active_chapter", NO_ACTIVE_CHAPTER_MESSAGE);
    case "not-active-chapter":
      throw new ApiError(
        409,
        "edit_not_active_chapter",
        EDIT_NOT_ACTIVE_CHAPTER_MESSAGE,
      );
    case "already-decided":
      throw new ApiError(409, "edit_already_decided", EDIT_ALREADY_DECIDED_MESSAGE);
    case "not-found":
      throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
}

/** Итог отказа → HTTP: `200 { kind: "rejected" }`, текст главы в ответе не идёт. */
function rejectedResponse(result: EditRejectResult): ApiResponse {
  switch (result.kind) {
    case "rejected":
      return { status: 200, body: { kind: "rejected" } satisfies EditRejectResponse };
    case "already-decided":
      throw new ApiError(409, "edit_already_decided", EDIT_ALREADY_DECIDED_MESSAGE);
    case "not-found":
      throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
}

/** Итог отмены → HTTP: глава с восстановленным текстом и объём `before_text`. */
function undoneResponse(result: EditUndoResult): ApiResponse {
  switch (result.kind) {
    case "undone":
      return {
        status: 200,
        body: {
          kind: "undone",
          chapter: toApiChapterText(result.chapter),
          restoredWords: result.restoredWords,
        } satisfies EditUndoResponse,
      };
    case "nothing-to-undo":
      throw new ApiError(409, "nothing_to_undo", NOTHING_TO_UNDO_MESSAGE);
    case "chapter-changed":
      throw new ApiError(409, "chapter_changed", CHAPTER_CHANGED_MESSAGE);
    case "no-active-chapter":
      throw new ApiError(409, "no_active_chapter", NO_ACTIVE_CHAPTER_MESSAGE);
  }
}

/** DTO предпросмотра: без плана, текста главы, id владельца и служебных полей. */
function previewBody(preview: {
  editId: string;
  chapterTitle: string;
  summary: string;
  fragment: EditPreviewFragment;
}): EditPreviewResponse {
  return {
    editId: preview.editId,
    chapterTitle: preview.chapterTitle,
    summary: preview.summary,
    fragment: preview.fragment,
  };
}

/**
 * `:editId` приходит от клиента: не-UUID не должен доходить до SQL. Ответ тот
 * же, что у чужой правки, — «не найдено» без подсказки о формате id.
 */
function requireEditId(raw: string | undefined): string {
  const parsed = editIdParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
  return parsed.data;
}
