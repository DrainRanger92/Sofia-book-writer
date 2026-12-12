/**
 * Русский текст ошибки экрана (specs/003-tma/plan.md §5.2).
 *
 * Экраны не показывают технические коды и чужие данные: если сервер вернул
 * конверт `{ error: { code, message } }`, клиент уже превратил его в `ApiError`
 * с русским сообщением, и экран показывает именно его. Любая другая ошибка
 * (падение кода, неожиданное исключение) заменяется запасной фразой экрана,
 * чтобы автор не увидел стек.
 */
import { ApiError } from "../api/client";

/** Сообщение API, если оно есть, иначе запасной текст экрана. */
export function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return fallback;
}

/**
 * Книга/глава не найдена: сервер отвечает одинаковым `404` на чужой,
 * несуществующий и невалидный id. Экран показывает «Не найдено.» без названий
 * и id и не предлагает бессмысленный повтор.
 */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}
