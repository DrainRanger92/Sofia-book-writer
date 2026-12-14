/**
 * HTTP-ошибки API и русские сообщения (specs/003-tma/plan.md §4.3).
 *
 * Сообщения не содержат чужих id, названий, текста рукописи, `initData` и
 * ключей: для чужого и несуществующего объекта ответ одинаковый.
 */
import {
  ChapterBusyError,
  ExportDeliveryError,
  NotFoundError,
  PlanningError,
  TranscriptionError,
  ValidationError,
} from "../../domain/errors.js";

export const UNAUTHORIZED_MESSAGE = "Откройте мини-приложение из бота.";
export const TMA_UNAVAILABLE_MESSAGE = "Мини-приложение недоступно.";
export const FORBIDDEN_ORIGIN_MESSAGE = "Запрос отклонён.";
export const NOT_FOUND_MESSAGE = "Не найдено.";
export const METHOD_NOT_ALLOWED_MESSAGE = "Метод не поддерживается.";
export const VALIDATION_ERROR_MESSAGE = "Некорректный запрос.";
export const PAYLOAD_TOO_LARGE_MESSAGE = "Слишком большой запрос.";
export const REQUEST_TIMEOUT_MESSAGE = "Превышено время ожидания запроса.";
export const INTERNAL_ERROR_MESSAGE = "Внутренняя ошибка сервиса.";
export const IDEMPOTENCY_KEY_MISSING_MESSAGE = "Не хватает ключа идемпотентности.";
export const IDEMPOTENCY_KEY_INVALID_MESSAGE =
  "Ключ идемпотентности должен быть UUID.";
export const IDEMPOTENCY_BUSY_MESSAGE =
  "Запрос уже выполняется. Попробуйте ещё раз.";
export const IDEMPOTENCY_CONFLICT_MESSAGE =
  "Ключ уже использован для другого запроса.";

/**
 * Диктовка TMA (T-010). Тексты — часть контракта: клиент показывает их как
 * есть и не разбирает коды. Детали провайдера, аудио и текста в них не попадают.
 */
export const DICTATION_BUSY_MESSAGE = "Дождитесь окончания обработки.";
export const ASR_FAILED_MESSAGE = "Не удалось расшифровать аудио.";
export const LLM_FAILED_MESSAGE = "Не удалось получить ответ модели.";
export const EMPTY_RESULT_MESSAGE = "Не удалось получить текст. Попробуйте ещё раз.";
export const AUDIO_UNAVAILABLE_MESSAGE = "Аудио недоступно. Запишите ещё раз.";
export const AUDIO_UPLOAD_FAILED_MESSAGE = "Не удалось принять аудио.";

/**
 * Правки TMA (T-011). Тексты — часть контракта: клиент показывает их как есть.
 * Детали модели, инструкции и текста рукописи в них не попадают.
 */
export const NO_ACTIVE_CHAPTER_MESSAGE = "Сначала выберите главу.";
export const PLANNING_FAILED_MESSAGE = "Не удалось построить правку. Попробуйте ещё раз.";

/**
 * Решение по правке TMA (T-012). Тексты — часть контракта: экран показывает их
 * как есть. Ни текст рукописи, ни инструкция, ни детали плана сюда не попадают.
 */
export const EDIT_ALREADY_DECIDED_MESSAGE = "Решение по правке уже принято.";
export const EDIT_STALE_MESSAGE =
  "Глава изменилась после предпросмотра. Постройте правку заново.";
export const EDIT_NOT_ACTIVE_CHAPTER_MESSAGE =
  "Правка относится к другой главе. Выберите её и повторите.";
export const CHAPTER_CHANGED_MESSAGE =
  "Глава изменилась после правки. Отмена невозможна.";
export const NOTHING_TO_UNDO_MESSAGE = "Нечего отменять.";
/**
 * Дописывание в главу не удалось: текст главы менялся непрерывно, поэтому
 * compare-and-set не применил фрагмент за отведённое число попыток. Это не
 * сбой сервера: текст не потерян (диктовка сохраняется отложенной), автору
 * достаточно повторить действие.
 */
export const CHAPTER_BUSY_MESSAGE =
  "Глава меняется слишком часто. Попробуйте ещё раз.";

/**
 * Экспорт TMA (T-013). Ошибка отправки файла в чат — внешний сбой, а не ошибка
 * запроса: `502` с русским текстом, без названия книги, пути и деталей Telegram.
 */
export const EXPORT_FAILED_MESSAGE =
  "Не удалось отправить файл в чат. Попробуйте ещё раз.";

/** Единый конверт ошибки API: `{ error: { code, message } }`. */
export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}

export function errorEnvelope(code: string, message: string): ApiErrorEnvelope {
  return { error: { code, message } };
}

/**
 * Ошибка HTTP-слоя: статус, машинный код и русский текст. Наследуется от
 * `Error`, чтобы её можно было бросить из обработчика и поймать в роутере.
 */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface HttpErrorDescription {
  status: number;
  code: string;
  message: string;
  /**
   * Неожиданный сбой (не `ApiError` и не известная доменная ошибка): тело
   * ответа остаётся общим `500`, а причину пишет в лог роутер через
   * `describeError`. Данные запроса в лог при этом не добавляются.
   */
  unexpected?: true;
}

/**
 * Доменные ошибки → HTTP-ответ. Неизвестная ошибка становится `500` без
 * деталей: причина уходит в лог (`unexpected`), а не в тело ответа. Ожидаемые
 * ошибки — `ApiError` и доменные классы — в лог не пишутся: это не сбой
 * сервера, а отказ запросу.
 */
export function describeHttpError(error: unknown): HttpErrorDescription {
  if (error instanceof ApiError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof NotFoundError) {
    return { status: 404, code: "not_found", message: NOT_FOUND_MESSAGE };
  }
  if (error instanceof ValidationError) {
    return {
      status: 400,
      code: "validation_error",
      message: VALIDATION_ERROR_MESSAGE,
    };
  }
  // Дописывание не прошло из-за непрерывной смены текста: это конфликт
  // состояния, а не внутренняя ошибка. Фрагмент не потерян (диктовка уходит
  // в `pending_dictations`), поэтому `409`, а не `500`.
  if (error instanceof ChapterBusyError) {
    return {
      status: 409,
      code: "chapter_busy",
      message: CHAPTER_BUSY_MESSAGE,
    };
  }
  if (error instanceof TranscriptionError) {
    return { status: 502, code: "asr_failed", message: "Не удалось расшифровать аудио." };
  }
  if (error instanceof PlanningError) {
    return {
      status: 502,
      code: "planning_failed",
      message: "Не удалось получить ответ модели.",
    };
  }
  if (error instanceof ExportDeliveryError) {
    return {
      status: 502,
      code: "export_failed",
      message: EXPORT_FAILED_MESSAGE,
    };
  }
  return {
    status: 500,
    code: "internal_error",
    message: INTERNAL_ERROR_MESSAGE,
    unexpected: true,
  };
}
