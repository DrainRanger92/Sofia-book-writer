import { ValidationError } from "../domain/errors.js";
import type { Author, AuthorProfile } from "../domain/types.js";
import type { AuthorRepository } from "../ports/repositories.js";

export interface AuthorService {
  /** Создаёт автора по telegram id или обновляет его профиль (идемпотентно). */
  ensureAuthor(profile: AuthorProfile): Promise<Author>;
  /** Автор по telegram id; `null` — автора ещё нет (явное пустое состояние). */
  findByTelegramId(telegramId: number): Promise<Author | null>;
}

/** Пустая строка и строка из пробелов от Telegram считаются отсутствующим полем. */
function normalizeOptional(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Автор — владелец данных, поэтому сам он опознаётся по `telegram_id` из
 * обновления Telegram. Чужого автора нельзя «найти по id»: такого метода нет.
 */
export function createAuthorService(repository: AuthorRepository): AuthorService {
  return {
    async ensureAuthor(profile) {
      if (!Number.isSafeInteger(profile.telegramId) || profile.telegramId <= 0) {
        throw new ValidationError("telegram_id должен быть положительным целым числом");
      }
      return repository.ensureByTelegramId({
        telegramId: profile.telegramId,
        username: normalizeOptional(profile.username),
        firstName: normalizeOptional(profile.firstName),
      });
    },
    findByTelegramId: (telegramId) => repository.findByTelegramId(telegramId),
  };
}
