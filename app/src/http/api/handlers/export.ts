/**
 * Экспорт TMA (specs/003-tma/plan.md §4.2, T-013): `POST /api/export`.
 *
 * TMA присылает только цель (`scope` + `targetId`) и формат; владелец берётся
 * из проверенной подписи `initData`, поэтому `ownerId` и `chatId` в теле нет.
 * Сценарий выполняет та же реализация `ExportService`, что и меню `/export` в
 * боте (в composition root — отдельный экземпляр и `MessagingPort` без long
 * polling): сервис читает книгу или главу с `ownerId`, рендерит формат MVP и
 * отправляет файл в личный чат автора (`chatId = author.telegramId`).
 *
 * TMA не получает содержимое файла: `summarizeExport` отбрасывает байты до
 * HTTP-слоя, в успешном ответе только `filename` и `format`. Пустая книга
 * возвращает `{ kind: "empty-book", message }` без пустого файла и без
 * отдельного сообщения в чат — текст показывает UI.
 *
 * Чужая, несуществующая и не-UUID цель дают одинаковый `404 not_found` без
 * названий и id (сервис ищет объект с `ownerId`). Сбой доставки в Telegram —
 * `502 export_failed`, а внутренняя ошибка (пул, диск, рендерер) — `500` с
 * причиной в логе, чтобы не выдавать её за проблему канала. `Idempotency-Key`
 * обязателен, поэтому повтор не отправляет второй файл.
 */
import {
  exportRequestSchema,
  exportTargetIdSchema,
  type ExportResponse,
} from "../../../api/contracts.js";
import {
  ExportDeliveryError,
  NotFoundError,
  ValidationError,
} from "../../../domain/errors.js";
import { summarizeExport } from "../../../domain/export.js";
import { describeError, type Logger } from "../../../logging.js";
import type { ExportService } from "../../../services/export.js";
import {
  ApiError,
  INTERNAL_ERROR_MESSAGE,
  NOT_FOUND_MESSAGE,
  TMA_UNAVAILABLE_MESSAGE,
} from "../errors.js";
import type { ApiRequestContext, ApiResponse, ApiRoute } from "../router.js";
import { parseApiInput } from "../validation.js";

export interface ExportHandlersDeps {
  /** Сервис экспорта; без базы и Telegram-канала его нет — маршрут отвечает 503. */
  exporter: ExportService | undefined;
  /** Логгер приложения: причина внутреннего сбоя, без названий и текста. */
  logger: Logger;
}

/** Модуль экспорта в таблице маршрутов API. */
export function createExportRoutes({
  exporter,
  logger,
}: ExportHandlersDeps): ApiRoute[] {
  function requireExporter(): ExportService {
    if (exporter === undefined) {
      throw new ApiError(503, "tma_unavailable", TMA_UNAVAILABLE_MESSAGE);
    }
    return exporter;
  }

  return [
    {
      method: "POST",
      pattern: "/api/export",
      handler: (context) => exportHandler(requireExporter(), logger, context),
    },
  ];
}

/**
 * `POST /api/export`: разбор тела схемой контракта, вызов сервиса и маппинг
 * результата в DTO. Содержимое файла остаётся только в сервисе: наружу идут
 * имя файла и формат либо сообщение пустой книги.
 */
async function exportHandler(
  exporter: ExportService,
  logger: Logger,
  context: ApiRequestContext,
): Promise<ApiResponse> {
  const input = parseApiInput(exportRequestSchema, await context.jsonBody());
  // Не-UUID не доходит до SQL (иначе был бы 500) и неотличим от чужого id.
  const target = exportTargetIdSchema.safeParse(input.targetId);
  if (!target.success) {
    throw new ApiError(404, "not_found", NOT_FOUND_MESSAGE);
  }
  const author = await context.author();
  // Чат — личный чат автора из подписи, а не значение из запроса.
  const chatId = author.telegramId;

  try {
    const result =
      input.scope === "book"
        ? await exporter.exportBook(author.id, chatId, target.data, input.format)
        : await exporter.exportChapter(
            author.id,
            chatId,
            target.data,
            input.format,
          );

    // Байты файла не проходят через HTTP-слой даже транзитом.
    const summary = summarizeExport(result);
    if (summary.kind === "empty-book") {
      const body: ExportResponse = {
        kind: "empty-book",
        message: summary.message,
      };
      return { status: 200, body };
    }

    // `data` и `mimeType` намеренно не отдаются: файл приходит в чат бота,
    // и мини-приложение не должно его скачивать или показывать содержимое.
    const body: ExportResponse = {
      kind: "sent",
      filename: summary.filename,
      format: summary.format,
    };
    return { status: 200, body };
  } catch (error) {
    // Доменные ошибки уже имеют свой код: чужое — 404, неверный формат — 400.
    if (error instanceof NotFoundError || error instanceof ValidationError) {
      throw error;
    }
    if (error instanceof ExportDeliveryError) {
      // Внешний канал: 502 (маппинг в `describeHttpError`) и причина в логе для
      // диагностики, без названия книги и текста рукописи.
      logger.warn("экспорт не доставлен", {
        scope: input.scope,
        format: input.format,
        reason: describeError(error),
      });
      throw error;
    }
    // Пул, диск или рендерер: 500 и причина в логе. Наружу — только общий текст.
    logger.error("экспорт не выполнен", {
      scope: input.scope,
      format: input.format,
      reason: describeError(error),
    });
    throw new ApiError(500, "internal_error", INTERNAL_ERROR_MESSAGE);
  }
}
