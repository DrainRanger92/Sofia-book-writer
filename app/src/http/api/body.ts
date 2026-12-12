/**
 * Чтение тела HTTP-запроса с жёсткими лимитами (specs/003-tma/plan.md §4.4).
 *
 * Тело читается потоком с жёстким счётчиком байт: при превышении лимита чтение
 * прекращается, остаток отбрасывается, а наружу уходит `413`. JSON-запрос
 * ограничен 90 с, загрузка аудио — 180 с. Содержимое тела не логируется.
 */
import type { IncomingMessage } from "node:http";

/** Таймаут JSON-запроса: 90 с, согласован с бюджетом p95 и прокси. */
export const JSON_BODY_TIMEOUT_MS = 90_000;

/** Таймаут загрузки аудио вместе с обработкой: 180 с. */
export const AUDIO_BODY_TIMEOUT_MS = 180_000;

export type BodyReadFailure = "too_large" | "timeout" | "aborted" | "invalid_json";

/** Тело не прочитано: причина нужна для HTTP-кода, но не для тела ответа. */
export class BodyReadError extends Error {
  override readonly name = "BodyReadError";

  constructor(readonly reason: BodyReadFailure) {
    super(`тело запроса отклонено: ${reason}`);
  }
}

export interface ReadJsonBodyOptions {
  maxBytes: number;
  /** Инъекция таймаута для тестов; по умолчанию `JSON_BODY_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export interface ReadRawBodyOptions {
  maxBytes: number;
  /** Инъекция таймаута для тестов; по умолчанию `AUDIO_BODY_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Читает JSON-тело с лимитом байт. Невалидный JSON — `invalid_json`, пустое
 * тело — тоже: обработчики ожидают объект и валидируют его `zod`-схемой.
 */
export async function readJsonBody(
  request: IncomingMessage,
  options: ReadJsonBodyOptions,
): Promise<unknown> {
  const buffer = await readBody(request, options.maxBytes, options.timeoutMs ?? JSON_BODY_TIMEOUT_MS);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new BodyReadError("invalid_json");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BodyReadError("invalid_json");
  }
}

/**
 * Читает сырое тело (аудио) потоковым счётчиком. Буфер не превышает
 * `maxBytes`: как только счётчик больше лимита, чтение останавливается.
 */
export async function readRawBody(
  request: IncomingMessage,
  options: ReadRawBodyOptions,
): Promise<Buffer> {
  return readBody(request, options.maxBytes, options.timeoutMs ?? AUDIO_BODY_TIMEOUT_MS);
}

function readBody(
  request: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  // Пустое тело могло быть прочитано до вызова обработчика: не ждём таймаут.
  if (request.readableEnded) {
    return Promise.resolve(Buffer.alloc(0));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
    };

    const fail = (reason: BodyReadFailure): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // Остаток большого тела не копим: соединение либо дренируется, либо
      // закрывается HTTP-слоем после ответа.
      if (reason === "too_large") {
        request.resume();
      }
      reject(new BodyReadError(reason));
    };

    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.byteLength;
      if (total > maxBytes) {
        fail("too_large");
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (): void => fail("aborted");
    const onAborted = (): void => fail("aborted");

    const timer = setTimeout(() => fail("timeout"), timeoutMs);
    timer.unref?.();

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
}
