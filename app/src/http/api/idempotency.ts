/**
 * HTTP-механизм идемпотентности (specs/003-tma/plan.md §4.4).
 *
 * `Idempotency-Key` обязателен для создающих операций: книги, главы, текстовой
 * и голосовой диктовки, действий с не подтверждёнными текстами (форматирование,
 * черновик, подтверждение), предложения правки и экспорта — список ниже. Ключ
 * проверяется до резервирования и до создания автора: отсутствующий или
 * невалидный UUID даёт `400 validation_error` без side-effect.
 *
 * Дальше решение принимает `IdempotencyService`: повтор получает сохранённый
 * ответ, параллельный дубль — `409 busy`, тот же ключ на другом маршруте —
 * `409`. Ошибка обработчика освобождает резервирование, чтобы автор мог
 * повторить отправку. Ключ, тело и текст в лог не попадают: access-лог пишет
 * только шаблон маршрута, статус и время.
 */
import type { IncomingMessage } from "node:http";
import { parseIdempotencyKey } from "../../domain/idempotency.js";
import type { IdempotencyService } from "../../services/idempotency.js";
import {
  ApiError,
  IDEMPOTENCY_BUSY_MESSAGE,
  IDEMPOTENCY_CONFLICT_MESSAGE,
  IDEMPOTENCY_KEY_INVALID_MESSAGE,
  IDEMPOTENCY_KEY_MISSING_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "./errors.js";
import type { ApiHandler, ApiRequestContext, ApiResponse } from "./router.js";

/** Заголовок ключа; node приводит имена заголовков к нижнему регистру. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

/**
 * Дочитывает тело, которое обработчик уже не будет читать (повтор, `busy`,
 * `conflict`): большой запрос не должен обрываться сбросом соединения.
 */
function drainRequest(context: ApiRequestContext): void {
  if (!context.request.readableEnded) {
    context.request.resume();
  }
}

export interface IdempotentRoute {
  method: string;
  /** Шаблон пути, а не запрошенный URL: в `api_requests.route` нет id объектов. */
  pattern: string;
}

/**
 * Маршруты, для которых `Idempotency-Key` обязателен. Список — часть контракта
 * API: обработчики этих операций добавляются следующими задачами, а требование
 * ключа действует с этого момента.
 */
export const IDEMPOTENT_ROUTES: readonly IdempotentRoute[] = [
  { method: "POST", pattern: "/api/books" },
  { method: "POST", pattern: "/api/books/:bookId/chapters" },
  { method: "POST", pattern: "/api/dictation/text" },
  { method: "POST", pattern: "/api/dictation/audio" },
  { method: "POST", pattern: "/api/dictation/texts/:textId/format" },
  { method: "POST", pattern: "/api/dictation/texts/:textId/draft" },
  { method: "POST", pattern: "/api/dictation/texts/:textId/confirm" },
  { method: "POST", pattern: "/api/edits/text" },
  { method: "POST", pattern: "/api/edits/audio" },
  { method: "POST", pattern: "/api/export" },
];

export function requiresIdempotencyKey(method: string, pattern: string): boolean {
  return IDEMPOTENT_ROUTES.some(
    (route) => route.method === method && route.pattern === pattern,
  );
}

/**
 * Читает и валидирует ключ до обращения к базе и операциям. Бросает
 * `ApiError(400 validation_error)`: отсутствие заголовка и невалидный UUID
 * различаются только сообщением, но не создают side-effect.
 */
export function requireIdempotencyKey(request: IncomingMessage): string {
  const header = request.headers[IDEMPOTENCY_KEY_HEADER];
  if (header === undefined) {
    throw new ApiError(400, "validation_error", IDEMPOTENCY_KEY_MISSING_MESSAGE);
  }
  // Повтор заголовка неоднозначен: не выбираем один из ключей молча.
  const raw = Array.isArray(header) ? undefined : header;
  const key = raw === undefined ? null : parseIdempotencyKey(raw);
  if (key === null) {
    throw new ApiError(400, "validation_error", IDEMPOTENCY_KEY_INVALID_MESSAGE);
  }
  return key;
}

export interface IdempotentRequestOptions {
  context: ApiRequestContext;
  /** Шаблон маршрута из таблицы роутов. */
  route: string;
  authorId: string;
  /** Уже проверенный и нормализованный ключ. */
  key: string;
  service: IdempotencyService | undefined;
  handler: ApiHandler;
}

/**
 * Выполняет операцию под ключом идемпотентности. Ошибка обработчика сначала
 * освобождает ключ (если это ещё наше резервирование), затем пробрасывается
 * дальше: HTTP-слой отдаёт русскую ошибку, а повтор с тем же ключом разрешён.
 */
export async function handleIdempotentRequest(
  options: IdempotentRequestOptions,
): Promise<ApiResponse> {
  const { context, route, authorId, key, service, handler } = options;
  if (service === undefined) {
    // Без базы негде хранить ключи: создающие операции недоступны целиком.
    drainRequest(context);
    throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
  }

  const decision = await service.begin(authorId, key, route);
  switch (decision.kind) {
    case "replay":
      // Обработчик не выполняется и тело не читает: загрузку аудио в 20 МБ
      // нужно дренировать, иначе клиент получит сброс соединения.
      drainRequest(context);
      return { status: decision.status, body: decision.response };
    case "busy":
      drainRequest(context);
      throw new ApiError(409, "busy", IDEMPOTENCY_BUSY_MESSAGE);
    case "conflict":
      drainRequest(context);
      throw new ApiError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MESSAGE);
    case "execute": {
      let result: ApiResponse;
      try {
        result = await handler(context);
      } catch (error) {
        // Ошибка провайдера/валидации не кэшируется: освобождаем ключ.
        await service
          .release({ authorId, requestId: key, reservedAt: decision.reservedAt })
          .catch(() => undefined);
        throw error;
      }
      try {
        if (result.status >= 200 && result.status < 300) {
          await service.complete({
            authorId,
            requestId: key,
            route,
            reservedAt: decision.reservedAt,
            status: result.status,
            response: result.body,
          });
        } else {
          // Ошибочный ответ не кэшируется: ключ снова свободен для повтора.
          await service
            .release({ authorId, requestId: key, reservedAt: decision.reservedAt })
            .catch(() => undefined);
        }
      } catch {
        // Побочный эффект уже выполнен, ответ сформирован. Сбой записи результата
        // не должен превращать успех в 500; повтор увидит резервирование.
      }
      return result;
    }
  }
}
