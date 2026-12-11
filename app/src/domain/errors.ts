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
