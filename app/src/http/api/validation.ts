/**
 * Валидация входа API по `zod`-схемам из `src/api/contracts.ts`.
 *
 * Ошибка схемы превращается в `400 validation_error` с русским текстом: первое
 * сообщение `zod` (схемы контрактов задают их явно) либо общий текст запроса.
 * Технические подробности (`path`, `code`, значения полей) наружу не уходят:
 * они не нужны клиенту и не должны попадать в логи.
 */
import type { ZodType } from "zod";
import { ApiError, VALIDATION_ERROR_MESSAGE } from "./errors.js";

/**
 * Разбирает уже прочитанное тело запроса схемой контракта.
 *
 * @throws {ApiError} `400 validation_error`, если тело не соответствует схеме.
 */
export function parseApiInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }
  const message = result.error.issues
    .map((issue) => issue.message.trim())
    .find((text) => text !== "");
  throw new ApiError(
    400,
    "validation_error",
    message === undefined ? VALIDATION_ERROR_MESSAGE : message,
  );
}
