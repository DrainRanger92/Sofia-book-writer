/**
 * Идемпотентность операций HTTP API (specs/003-tma/plan.md §4.4, §8).
 *
 * `begin` резервирует ключ или сообщает, что операцию выполнять не нужно:
 * готовый ответ возвращается повторно, параллельный дубль получает `busy`,
 * тот же ключ на другом маршруте — `conflict`. Зависшее резервирование старше
 * 120 с перехватывается, истёкшее по TTL (24 ч) — тоже: падение процесса не
 * блокирует автора навсегда. `complete` сохраняет ответ (без `initData`,
 * токенов и аудио), `release` освобождает ключ после ошибки провайдера, чтобы
 * отправку можно было повторить с тем же ключом.
 *
 * Сервис не знает про HTTP: ключ уже проверен слоем API, `route` — шаблон
 * маршрута, время инжектируется в тестах.
 */
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  apiRequestExpiresAt,
  isCompletedApiRequest,
  isStaleApiRequest,
  parseIdempotencyKey,
  sanitizeIdempotentResponse,
} from "../domain/idempotency.js";
import { ValidationError } from "../domain/errors.js";
import type { ApiRequestRecord, ApiRequestRepository } from "../ports/repositories.js";

export type IdempotencyDecision =
  | { kind: "execute"; reservedAt: Date }
  | { kind: "replay"; status: number; response: unknown }
  | { kind: "busy" }
  | { kind: "conflict" };

export interface CompleteIdempotentRequest {
  authorId: string;
  requestId: string;
  route: string;
  /** Момент резервирования из `begin`: чужое резервирование не перезаписывается. */
  reservedAt: Date;
  status: number;
  response: unknown;
}

export interface ReleaseIdempotentRequest {
  authorId: string;
  requestId: string;
  reservedAt: Date;
}

export interface IdempotencyService {
  /** Резервирует ключ или возвращает готовый ответ/отказ без side-effect. */
  begin(authorId: string, requestId: string, route: string): Promise<IdempotencyDecision>;
  /** Сохраняет успешный ответ; `false` — резервирование уже не наше. */
  complete(input: CompleteIdempotentRequest): Promise<boolean>;
  /** Освобождает свежее резервирование после ошибки; повтор разрешён. */
  release(input: ReleaseIdempotentRequest): Promise<boolean>;
}

export interface IdempotencyServiceDeps {
  repository: ApiRequestRepository;
  /** Фейковые часы в тестах; по умолчанию `new Date()`. */
  now?: () => Date;
  ttlMs?: number;
  staleMs?: number;
}

export function createIdempotencyService(deps: IdempotencyServiceDeps): IdempotencyService {
  const { repository } = deps;
  const now = deps.now ?? (() => new Date());
  const ttlMs = deps.ttlMs ?? IDEMPOTENCY_TTL_MS;
  const staleMs = deps.staleMs ?? IDEMPOTENCY_STALE_MS;

  /**
   * Решение по уже существующей строке. Проверки идут от самого сильного
   * состояния: истёкшая строка не блокирует ключ, чужой маршрут — конфликт,
   * готовый ответ — повтор, свежее резервирование — `busy`.
   */
  async function decide(
    existing: ApiRequestRecord,
    authorId: string,
    requestId: string,
    route: string,
    at: Date,
  ): Promise<IdempotencyDecision> {
    const expiresAt = apiRequestExpiresAt(at, ttlMs);

    if (existing.expiresAt.getTime() <= at.getTime()) {
      const taken = await repository.takeOverExpired(
        authorId,
        requestId,
        route,
        at,
        expiresAt,
        at,
      );
      return taken ? { kind: "execute", reservedAt: at } : { kind: "busy" };
    }

    if (existing.route !== route) {
      return { kind: "conflict" };
    }

    if (isCompletedApiRequest(existing.status)) {
      return { kind: "replay", status: existing.status, response: existing.response };
    }

    if (isStaleApiRequest(existing.createdAt, at, staleMs)) {
      const staleBefore = new Date(at.getTime() - staleMs);
      const taken = await repository.takeOverStale(
        authorId,
        requestId,
        route,
        at,
        expiresAt,
        staleBefore,
      );
      return taken ? { kind: "execute", reservedAt: at } : { kind: "busy" };
    }

    return { kind: "busy" };
  }

  return {
    async begin(authorId, requestId, route) {
      if (parseIdempotencyKey(requestId) === null) {
        throw new ValidationError("ключ идемпотентности должен быть UUID");
      }

      const at = now();
      const existing = await repository.find(authorId, requestId);
      if (existing !== null) {
        return decide(existing, authorId, requestId, route, at);
      }

      const reserved = await repository.reserve(authorId, {
        requestId,
        route,
        createdAt: at,
        expiresAt: apiRequestExpiresAt(at, ttlMs),
      });
      if (reserved) {
        return { kind: "execute", reservedAt: at };
      }

      // Между find и reserve вклинился параллельный запрос. Читаем ещё раз:
      // готовый ответ отдаём, свежее резервирование — `busy`, зависшее — перехватываем.
      const raced = await repository.find(authorId, requestId);
      if (raced === null) {
        return { kind: "busy" };
      }
      return decide(raced, authorId, requestId, route, at);
    },

    async complete(input) {
      // Даже если обработчик вернул лишнее, в БД попадает только безопасный JSON.
      const response = sanitizeIdempotentResponse(input.response);
      return repository.complete(
        input.authorId,
        input.requestId,
        input.route,
        input.reservedAt,
        input.status,
        response,
        apiRequestExpiresAt(now(), ttlMs),
      );
    },

    release(input) {
      return repository.release(input.authorId, input.requestId, input.reservedAt);
    },
  };
}
