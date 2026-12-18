/**
 * Типизированные ошибки домена. Тексты не содержат данных чужих объектов:
 * сообщение «книга не найдена» одинаково для несуществующего и для чужого id,
 * поэтому по нему нельзя узнать о существовании чужих данных.
 */

export type ResourceKind = "author" | "book" | "chapter";

const RESOURCE_LABELS: Record<ResourceKind, string> = {
  author: "автор",
  book: "книга",
  chapter: "глава",
};

/** Объект не найден или принадлежит другому автору. */
export class NotFoundError extends Error {
  override readonly name = "NotFoundError";

  constructor(
    readonly resource: ResourceKind,
    readonly resourceId: string,
  ) {
    super(`${RESOURCE_LABELS[resource]} не найдена`);
  }
}

/** Некорректный ввод пользователя: название, telegram_id и т.п. */
export class ValidationError extends Error {
  override readonly name = "ValidationError";
}

/**
 * Глава меняется слишком часто: compare-and-set дописывания не применил
 * фрагмент за отведённое число попыток (подтверждение/отмена правки или соседняя
 * диктовка пишут непрерывно). Текст главы при этом не перезаписан.
 *
 * Это не внутренняя ошибка (`500`): вызывающий код обязан сохранить фрагмент —
 * диктовка уходит в `pending_dictations`, как и при исчезнувшей главе, — а
 * HTTP-слой отвечает `409 chapter_busy` с русским текстом.
 */
export class ChapterBusyError extends Error {
  override readonly name = "ChapterBusyError";

  constructor() {
    super("глава меняется слишком часто: фрагмент не добавлен");
  }
}

/**
 * Почему расшифровка не удалась. Различие нужно для понятного сообщения автору
 * (T-009): `gemini-unavailable` — fallback отключён без `GROQ_API_KEY`,
 * `providers-unavailable` — не смогли ни Gemini, ни Groq.
 */
export type TranscriptionFailureReason =
  | "gemini-unavailable"
  | "providers-unavailable";

/**
 * Аудио не расшифровано ни одним провайдером. Расшифровка не создаётся, глава
 * не меняется, а исходное аудио остаётся доступным до `expires_at` (TTL 24 ч).
 */
export class TranscriptionError extends Error {
  override readonly name = "TranscriptionError";

  constructor(readonly reason: TranscriptionFailureReason) {
    super("не удалось расшифровать аудио");
  }
}

/**
 * Почему LLM-шаг не дал результата. Различие нужно для русского сообщения
 * автору и для логов (T-009, T-010): `empty-response`, `invalid-json` и
 * `invalid-schema` — модель ответила не по контракту; `inapplicable-plan` —
 * план синтаксически верный, но не применяется к тексту главы;
 * `scope-violation` — план пытается изменить текст вне выбранного абзаца или
 * структуру главы; `timeout` и `provider-unavailable` — сбой провайдера;
 * `quota-exhausted` — исчерпана
 * дневная квота LLM (`429` с маркером `generate_content_free_tier_requests`
 * или повторный `429` после единственного разрешённого повтора): диктовка
 * сохраняет сырой текст без форматирования, план правки не создаётся;
 * `no-api-key` — запрос не отправлялся.
 */
export type PlanningFailureReason =
  | "empty-response"
  | "invalid-json"
  | "invalid-schema"
  | "inapplicable-plan"
  | "scope-violation"
  | "timeout"
  | "provider-unavailable"
  | "quota-exhausted"
  | "no-api-key";

/**
 * Не удалось отформатировать расшифровку или построить план правки. План не
 * создаётся, глава не меняется: невалидный ответ модели не может испортить
 * рукопись.
 */
export class PlanningError extends Error {
  override readonly name = "PlanningError";

  constructor(readonly reason: PlanningFailureReason) {
    super("не удалось получить ответ модели");
  }
}

/**
 * Файл не удалось доставить во внешний канал (Telegram). Отличается от сбоя
 * внутри приложения: HTTP-слой отвечает `502 export_failed` («попробуйте ещё
 * раз»), а не `500`, и не выдаёт причину за внутреннюю ошибку. Сообщение
 * сохраняет исходную причину для диагностики, но наружу не отдаётся.
 */
export class ExportDeliveryError extends Error {
  override readonly name = "ExportDeliveryError";

  constructor(readonly reason: unknown) {
    super(
      reason instanceof Error
        ? reason.message
        : "не удалось отправить файл в чат",
    );
  }
}
