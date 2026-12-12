/**
 * Аудио диктовки: лимит длительности, TTL и доступность
 * (specs/002-mvp/plan.md §5.4).
 *
 * Здесь только чистые правила домена, поэтому их можно проверить без Telegram,
 * файловой системы и базы: лимит 10 минут проверяется до скачивания, TTL
 * считается от получения файла, а истёкшее аудио не считается доступным даже
 * до физического удаления (удалением занимается retention, T-018).
 */
import type { IncomingVoice } from "./types.js";

/** Лимит длительности голосового: 10 минут. Проверяется до скачивания. */
export const MAX_VOICE_DURATION_SEC = 600;

/**
 * Bot API отдаёт боту файлы не больше 20 МБ. Более крупный файл не скачать,
 * поэтому такой voice отклоняется до запроса, а не после ошибки.
 */
export const BOT_API_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Исходное аудио диктовки; живёт в `audio_files` до `expires_at`. */
export interface AudioFile {
  id: string;
  authorId: string;
  /** id файла в Telegram; может отсутствовать для уже сохранённого аудио. */
  telegramFileId: string | null;
  /** Абсолютный путь в каталоге `AUDIO_DIR`; наружу (в ASR) отдаётся только доступный файл. */
  path: string;
  mimeType: string | null;
  /** Длительность в секундах, 0…600: то же ограничение, что и `CHECK` в схеме. */
  durationSec: number;
  sizeBytes: number | null;
  /** Момент получения файла — от него считается TTL. */
  createdAt: Date;
  /** `createdAt + AUDIO_TTL_HOURS` (24 ч по умолчанию). */
  expiresAt: Date;
  /** Проставляется физическим удалением файла (T-018); `null` — ещё не удалён. */
  deletedAt: Date | null;
}

/**
 * Признак доступности аудио. `expired` — TTL истёк (файл может ещё лежать на
 * диске), `deleted` — файл уже удалён retention. Отсутствие записи у автора —
 * уже не свойство файла, а результат поиска в сервисе (`unavailable`).
 */
export type AudioAvailability = "available" | "expired" | "deleted";

/** Момент истечения TTL: получение + `ttlHours`; TTL отсчитывается от получения. */
export function audioExpiresAt(receivedAt: Date, ttlHours: number): Date {
  return new Date(receivedAt.getTime() + ttlHours * 60 * 60 * 1000);
}

/**
 * Доступно ли аудио для ASR. Граница включительная: ровно в `expires_at` файл
 * уже недоступен, поэтому аудио не используется дольше TTL ни секунды.
 */
export function audioAvailability(file: AudioFile, now: Date): AudioAvailability {
  if (file.deletedAt !== null) {
    return "deleted";
  }
  if (file.expiresAt.getTime() <= now.getTime()) {
    return "expired";
  }
  return "available";
}

/** 600 с принимается, 601 с — отклоняется; NaN и отрицательные — тоже отказ. */
export function isVoiceDurationAllowed(durationSec: number): boolean {
  return (
    Number.isFinite(durationSec) &&
    durationSec >= 0 &&
    durationSec <= MAX_VOICE_DURATION_SEC
  );
}

/**
 * Длительность загруженного из TMA аудио: 1…600 с. Пустая запись (0 с) — не
 * диктовка, поэтому нижняя граница строгая, в отличие от голосового Telegram,
 * где `duration` может быть 0 у слишком короткого сообщения.
 */
export function isAudioUploadDurationAllowed(durationSec: number): boolean {
  return (
    Number.isInteger(durationSec) &&
    durationSec >= 1 &&
    durationSec <= MAX_VOICE_DURATION_SEC
  );
}

/** MIME-типы, которые TMA присылает из MediaRecorder: только они принимаются. */
export const TMA_AUDIO_MIME_TYPES = ["audio/webm", "audio/mp4", "audio/ogg"] as const;

/**
 * Нормализует `Content-Type` загрузки: отбрасывает параметры (`;codecs=opus`),
 * регистр и пробелы. `null` — тип не поддерживается: тело не читается и файл не
 * создаётся.
 */
export function normalizeAudioMimeType(raw: string | null | undefined): string | null {
  const normalized = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return (TMA_AUDIO_MIME_TYPES as readonly string[]).includes(normalized)
    ? normalized
    : null;
}

/**
 * Длительность из update: Telegram присылает целые секунды, но для защиты от
 * мусора значение приводится к целому и неотрицательному виду.
 */
export function voiceDurationSec(voice: IncomingVoice): number {
  const duration = Math.trunc(voice.durationSec);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/** Telegram не передал `file_id` — скачивать нечего, это ошибка, а не «нет голоса». */
export function isVoiceFileIdMissing(voice: IncomingVoice): boolean {
  return voice.fileId.trim() === "";
}

/** Размер из update больше лимита Bot API — отклоняем до скачивания. */
export function isVoiceTooLarge(voice: IncomingVoice): boolean {
  return (
    voice.fileSizeBytes !== null && voice.fileSizeBytes > BOT_API_MAX_DOWNLOAD_BYTES
  );
}

/** Размер скачанных данных из Bot API больше допустимого (защита от доверия update). */
export function isAudioDataTooLarge(data: Uint8Array): boolean {
  return data.byteLength > BOT_API_MAX_DOWNLOAD_BYTES;
}

/**
 * Расширение файла по MIME. Неизвестный/пустой тип считается OGG/Opus — это
 * формат голосовых Telegram; расширение не влияет на путь пользователя и не
 * используется как доверенные данные (имя файла — UUID).
 */
export function audioExtension(mimeType: string | null): string {
  const normalized = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
      return "m4a";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/webm":
      return "webm";
    default:
      return "ogg";
  }
}
