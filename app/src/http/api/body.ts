/**
 * Чтение тела HTTP-запроса с жёсткими лимитами (specs/003-tma/plan.md §4.4).
 *
 * Тело читается потоком с жёстким счётчиком байт: при превышении лимита чтение
 * прекращается, остаток отбрасывается, а наружу уходит `413`. Таймауты (90 с для
 * JSON и 180 с для аудио) ограничивают только **чтение тела**: обработка после
 * прочитанного тела ими не ограничена и живёт по своим бюджетам (p95 ASR/LLM).
 * Таймаут чтения не отменяет обработчик и не заменяет клиентский таймаут
 * запроса. Содержимое тела не логируется.
 *
 * Аудио TMA сначала пишется в `.part`-файл каталога временных загрузок: так
 * недописанное тело не остаётся мусором после `413`, `408`, обрыва клиента и
 * ошибки записи. Файл удаляется **до** того, как обработчик получит результат
 * (и, значит, до `response.end()`): дескриптор открыт заранее и закрывается
 * раньше `unlink`, поэтому отложенный `open` не может «воскресить» файл после
 * удаления.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";

/** Таймаут чтения JSON-тела: 90 с, согласован с бюджетом p95 и прокси. */
export const JSON_BODY_TIMEOUT_MS = 90_000;

/** Таймаут чтения тела аудио: 180 с; обработка после чтения не ограничена. */
export const AUDIO_BODY_TIMEOUT_MS = 180_000;

/** Права каталога временных загрузок: недописанное аудио не читают другие. */
export const AUDIO_TEMP_DIR_MODE = 0o700;

/** Права `.part`-файла: как у сохранённого аудио. */
export const AUDIO_TEMP_FILE_MODE = 0o600;

/** Расширение незавершённой загрузки: по нему видно, что файл временный. */
export const AUDIO_TEMP_SUFFIX = ".part";

/**
 * Причина отказа чтения тела. `storage_failed` — сбой файловой системы при
 * записи/удалении `.part`: это внутренняя ошибка, а не ошибка клиента.
 */
export type BodyReadFailure =
  | "too_large"
  | "timeout"
  | "aborted"
  | "invalid_json"
  | "storage_failed";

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

export interface ReadAudioBodyOptions extends ReadRawBodyOptions {
  /** Каталог временных загрузок (`AUDIO_DIR/incoming` в приложении). */
  tempDir: string;
  /** Подмена файловых операций в тестах; по умолчанию `node:fs/promises`. */
  fs?: AudioTempFs;
}

/** Прочитанное аудио: содержимое, размер и время приёма тела. */
export interface AudioBody {
  /** Полное содержимое: `.part`-файл уже удалён. */
  data: Buffer;
  sizeBytes: number;
  /**
   * Сколько миллисекунд принималось тело. Для TMA-диктовки это метрика
   * `download_ms`: у загрузки из WebView нет скачивания из Telegram.
   */
  receivedMs: number;
}

/** Файловые операции временной загрузки: в тестах подменяются для сбоя. */
export interface AudioTempFs {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  open(path: string, flags: "wx", mode: number): Promise<AudioTempFile>;
  readFile(path: string): Promise<Buffer>;
  unlink(path: string): Promise<void>;
}

/** Минимальный набор операций с открытым `.part`-файлом. */
export interface AudioTempFile {
  write(buffer: Buffer): Promise<unknown>;
  close(): Promise<void>;
}

const DEFAULT_AUDIO_TEMP_FS: AudioTempFs = {
  mkdir: (path, options) => mkdir(path, options),
  open: (path, flags, mode) => open(path, flags, mode),
  readFile: (path) => readFile(path),
  unlink: (path) => unlink(path),
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** Закрывает дескриптор; уже закрытый дескриптор — не ошибка. */
async function closeQuietly(file: AudioTempFile): Promise<void> {
  try {
    await file.close();
  } catch {
    // EBADF/ENOENT: файл уже закрыт или удалён — уборка продолжается.
  }
}

/** Удаляет `.part`-файл; отсутствующий файл — не ошибка (повторная уборка). */
async function removeTempFile(fs: AudioTempFs, path: string): Promise<void> {
  try {
    await fs.unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function elapsedMs(startedAt: bigint): number {
  const nanos = process.hrtime.bigint() - startedAt;
  return Math.max(0, Math.round(Number(nanos) / 1_000_000));
}

/**
 * Читает аудио TMA в `.part`-файл каталога временных загрузок и возвращает его
 * содержимое. Файл удаляется детерминированно во всех исходах:
 * - успех — до `resolve`, поэтому к моменту ответа каталог пуст;
 * - `413` (`too_large`), `408` (`timeout`), обрыв (`aborted`) и `storage_failed`
 *   — до `reject`, поэтому ответ уходит уже после уборки.
 *
 * Дескриптор открывается **до** подписки на данные, а закрывается **раньше**
 * `unlink`. Это исключает гонку «unlink раньше отложенного open write stream»:
 * `.part`-файл не может появиться снова после удаления.
 */
export async function readAudioBody(
  request: IncomingMessage,
  options: ReadAudioBodyOptions,
): Promise<AudioBody> {
  // Пустое тело могло быть прочитано до вызова обработчика: файл не нужен.
  if (request.readableEnded) {
    return { data: Buffer.alloc(0), sizeBytes: 0, receivedMs: 0 };
  }

  const fs = options.fs ?? DEFAULT_AUDIO_TEMP_FS;
  let path: string;
  let file: AudioTempFile;
  try {
    await fs.mkdir(options.tempDir, { recursive: true, mode: AUDIO_TEMP_DIR_MODE });
    path = join(options.tempDir, `${randomUUID()}${AUDIO_TEMP_SUFFIX}`);
    file = await fs.open(path, "wx", AUDIO_TEMP_FILE_MODE);
  } catch {
    // Каталог недоступен: тело не прочитано, но и файла нет — 500 без деталей.
    throw new BodyReadError("storage_failed");
  }

  // Клиент мог оборвать соединение, пока открывался `.part`: событие
  // `aborted` уже прошло, и подписка ниже его не увидит. Проверка без `await`
  // перед подпиской закрывает эту гонку — иначе запрос висел бы до таймаута.
  if (request.destroyed) {
    await closeQuietly(file);
    await removeTempFile(fs, path).catch(() => undefined);
    throw new BodyReadError("aborted");
  }

  const startedAt = process.hrtime.bigint();
  const sizeBytes = await receiveIntoFile(request, file, {
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs ?? AUDIO_BODY_TIMEOUT_MS,
    fs,
    path,
  });

  let data: Buffer;
  try {
    data = await fs.readFile(path);
  } catch {
    await removeTempFile(fs, path).catch(() => undefined);
    throw new BodyReadError("storage_failed");
  }
  try {
    await removeTempFile(fs, path);
  } catch {
    // Не смогли убрать временный файл — не отдаём аудио и не отвечаем успехом.
    throw new BodyReadError("storage_failed");
  }
  return { data, sizeBytes, receivedMs: elapsedMs(startedAt) };
}

interface ReceiveOptions {
  maxBytes: number;
  timeoutMs: number;
  fs: AudioTempFs;
  path: string;
}

/**
 * Пишет поток тела в открытый `.part`-файл и возвращает число байт. Любой
 * отказ сначала закрывает дескриптор и удаляет файл, и только потом сообщает об
 * ошибке: к моменту ответа временного файла уже нет.
 */
function receiveIntoFile(
  request: IncomingMessage,
  file: AudioTempFile,
  options: ReceiveOptions,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let total = 0;
    let settled = false;
    let writeChain: Promise<void> = Promise.resolve();

    const detach = (): void => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
    };

    /** Закрывает дескриптор, удаляет файл и сообщает причину отказа. */
    const discardAndFail = (reason: BodyReadFailure): void => {
      void (async () => {
        // Дожидаемся уже начатых записей, чтобы close не оборвал их молча.
        await writeChain.catch(() => undefined);
        await closeQuietly(file);
        try {
          await removeTempFile(options.fs, options.path);
        } catch {
          // Исходная причина отказа важнее сбоя уборки: файл уже не нужен.
        }
        reject(new BodyReadError(reason));
      })();
    };

    const fail = (reason: BodyReadFailure): void => {
      if (settled) {
        return;
      }
      settled = true;
      detach();
      // Остаток отклонённого тела не нужен: соединение дренируется, а ответ
      // уйдёт с `connection: close`.
      if (reason === "too_large") {
        request.resume();
      }
      discardAndFail(reason);
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      detach();
      void (async () => {
        try {
          await writeChain;
        } catch {
          discardAndFail("storage_failed");
          return;
        }
        await closeQuietly(file);
        resolve(total);
      })();
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.byteLength;
      if (total > options.maxBytes) {
        fail("too_large");
        return;
      }
      writeChain = writeChain.then(async () => {
        await file.write(buffer);
      });
      // Ошибка записи — внутренняя: файл и дескриптор убираются, ответ 500.
      writeChain.catch(() => fail("storage_failed"));
    };

    const onEnd = (): void => finish();
    const onError = (): void => fail("aborted");
    const onAborted = (): void => fail("aborted");

    const timer = setTimeout(() => fail("timeout"), options.timeoutMs);
    timer.unref?.();

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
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
