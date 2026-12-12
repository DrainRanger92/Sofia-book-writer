/**
 * Обработчики предпросмотра правки TMA (specs/003-tma/plan.md §4, T-011):
 * `POST /api/edits/text|audio`, `GET /api/edits/:editId`.
 *
 * Бизнес-логики здесь нет: владелец приходит из проверенной подписи `initData`
 * (`context.author()`), план строит и сохраняет `EditService` — тот же сервис,
 * что и у правки голосом в боте. Отличается только вход: текст инструкции из
 * JSON или сырое аудио WebView с заголовками `Content-Type` и
 * `X-Audio-Duration-Sec`.
 *
 * Ответ — `{ editId, chapterTitle, summary, fragment }`: только `summary` и
 * затронутый абзац. Полный текст главы наружу не отдаётся и в `chapters.text` до
 * подтверждения не меняется, поэтому ответ нельзя использовать как чтение
 * рукописи. `GET` возвращает тот же предпросмотр после перезагрузки страницы;
 * чужая, несуществующая и не-UUID правка дают одинаковый `404 not_found`.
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
  editIdParamSchema,
  editInstructionRequestSchema,
  type EditPreviewFragment,
  type EditPreviewResponse,
} from "../../../api/contracts.js";
import type {
  EditService,
  EditUploadProposeResult,
} from "../../../services/edits.js";
import { audioIntakeError, readAudioUpload } from "../audio-upload.js";
import {
  ApiError,
  ASR_FAILED_MESSAGE,
  AUDIO_UNAVAILABLE_MESSAGE,
  NO_ACTIVE_CHAPTER_MESSAGE,
  NOT_FOUND_MESSAGE,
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
  return proposedResponse(await edits.handleTextInstruction(author, input.instruction));
}

/**
 * `POST /api/edits/audio`: инструкция голосом. Заголовки проверяются до чтения
 * тела, аудио проходит тот же ASR, что и голосовое бота.
 */
async function proposeAudioEdit(
  edits: EditService,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const upload = await readAudioUpload(context);
  const author = await context.author();
  return proposedResponse(await edits.handleAudioInstruction(author, upload));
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
    case "planning-failed":
      throw new ApiError(502, "planning_failed", PLANNING_FAILED_MESSAGE);
    case "asr-failed":
      throw new ApiError(502, "asr_failed", ASR_FAILED_MESSAGE);
    case "audio-unavailable":
      throw new ApiError(409, "audio_unavailable", AUDIO_UNAVAILABLE_MESSAGE);
    case "voice-rejected":
    case "audio-rejected":
      throw audioIntakeError(result.reason.kind);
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
