/**
 * Входной слой диктовки: приём загрузки аудио из TMA и текста.
 *
 * `handleAudioUpload` принимает сырое тело из WebView: проверки длительности
 * (1…600 с), MIME (`audio/webm|mp4|ogg`), пустого тела и размера 20 МБ идут до
 * записи, файл сохраняется аудиослоем, а `telegram_file_id` равен `null`, потому
 * что файла в Telegram нет. Файл регистрируется в `audio_files` только после
 * успешной записи на диск; если регистрация не удалась, сохранённый файл
 * удаляется, чтобы не оставлять мусор без записи. Логи содержат только
 * длительность, размер, статус и MIME — без содержимого аудио и текста.
 *
 * Приём заканчивается сохранённым аудио: сценарий «ASR → текст» живёт в
 * `services/dictation.ts` и получает содержимое файла в результате приёма.
 */
import {
  audioExpiresAt,
  audioExtension,
  isAudioDataTooLarge,
  isAudioUploadDurationAllowed,
  normalizeAudioMimeType,
  type AudioFile,
} from "../domain/audio.js";
import type { Author } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { AudioStoragePort } from "../ports/audio.js";
import type { AudioFileRepository } from "../ports/repositories.js";

/**
 * Загрузка из TMA: сырое тело от WebView, длительность из заголовка и время
 * приёма тела. `uploadMs` — метрика `download_ms`: у TMA нет скачивания из
 * Telegram, поэтому в метрику входит именно приём загрузки.
 */
export interface AudioUploadInput {
  data: Uint8Array;
  /** `Content-Type` загрузки; параметры (`codecs`) отбрасываются. */
  mimeType: string;
  durationSec: number;
  uploadMs: number;
}

export type AudioUploadResult =
  | {
      kind: "audio-saved";
      audioFile: AudioFile;
      ttlHours: number;
      /** Содержимое загруженного файла: дальше его получает ASR-сценарий. */
      data: Uint8Array;
      /** Время приёма загрузки — метрика `download_ms` прогона диктовки. */
      downloadMs: number;
    }
  | { kind: "audio-too-long"; durationSec: number }
  | { kind: "audio-unsupported-mime" }
  | { kind: "audio-empty" }
  | { kind: "audio-too-large"; sizeBytes: number }
  | { kind: "audio-not-stored" };

export type TextIntakeResult =
  | { kind: "text-accepted"; charCount: number }
  | { kind: "text-empty" };

export interface IntakeService {
  /**
   * TMA: проверяет длительность 1…600 с, MIME и размер, сохраняет аудио тем же
   * хранилищем и регистрирует его с `telegram_file_id = null` и TTL.
   */
  handleAudioUpload(
    author: Author,
    upload: AudioUploadInput,
  ): Promise<AudioUploadResult>;
  /** Принимает текст без требования активной главы; содержимое в лог не идёт. */
  handleText(author: Author, text: string): Promise<TextIntakeResult>;
}

export interface IntakeServiceDeps {
  audioFiles: AudioFileRepository;
  storage: AudioStoragePort;
  logger: Logger;
  /** TTL аудио в часах (`AUDIO_TTL_HOURS`, по умолчанию 24). */
  audioTtlHours: number;
  /** Фейковые часы в тестах: от них считаются `created_at` и `expires_at`. */
  now?: () => Date;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function createIntakeService(deps: IntakeServiceDeps): IntakeService {
  const { audioFiles, storage, logger, audioTtlHours } = deps;
  const now = deps.now ?? (() => new Date());

  return {
    /**
     * TMA: аудиохранилище и таблица `audio_files`. Порядок проверок — от самого
     * дешёвого: длительность, MIME, пустое тело, размер. Файл появляется на
     * диске только после успешных проверок, а запись в `audio_files` — только
     * после записи файла: при сбое регистрации файл удаляется, чтобы не
     * осталось аудио без владельца.
     *
     * `telegram_file_id` у загрузки TMA — `null`: файла в Telegram нет.
     * `download_ms` диктовки равен `uploadMs` — времени приёма загрузки.
     */
    async handleAudioUpload(author, upload): Promise<AudioUploadResult> {
      const durationSec = Math.trunc(upload.durationSec);

      // 1. Лимит 10 минут: 600 с принимается, 601 с — отказ до записи.
      if (!isAudioUploadDurationAllowed(durationSec)) {
        logger.warn("загрузка TMA отклонена по длительности", {
          status: "too-long",
          durationSec,
          limitSec: 600,
        });
        return { kind: "audio-too-long", durationSec };
      }

      // 2. MediaRecorder присылает webm, mp4 или ogg; остальное не расшифруем.
      const mimeType = normalizeAudioMimeType(upload.mimeType);
      if (mimeType === null) {
        logger.warn("загрузка TMA отклонена по MIME", {
          status: "unsupported-mime",
          durationSec,
          mimeType: upload.mimeType,
        });
        return { kind: "audio-unsupported-mime" };
      }

      // 3. Пустое тело — не диктовка: файл и запись не создаются.
      if (upload.data.byteLength === 0) {
        logger.warn("загрузка TMA отклонена: пустое аудио", {
          status: "audio-empty",
          durationSec,
          sizeBytes: 0,
          mimeType,
        });
        return { kind: "audio-empty" };
      }

      // 4. Тот же лимит 20 МБ, что и у Telegram Bot API.
      if (isAudioDataTooLarge(upload.data)) {
        logger.warn("загрузка TMA больше лимита", {
          status: "too-large",
          durationSec,
          sizeBytes: upload.data.byteLength,
          mimeType,
        });
        return { kind: "audio-too-large", sizeBytes: upload.data.byteLength };
      }
      const sizeBytes = upload.data.byteLength;
      const downloadMs = Math.max(0, Math.round(upload.uploadMs));

      // 5. Запись на диск аудиослоем приложения.
      let stored;
      try {
        stored = await storage.save({ data: upload.data, extension: audioExtension(mimeType) });
      } catch (error) {
        logger.error("не удалось сохранить загрузку TMA", {
          status: "store-failed",
          durationSec,
          sizeBytes,
          mimeType,
          reason: errorName(error),
        });
        return { kind: "audio-not-stored" };
      }

      // 6. Регистрация с TTL от приёма; при сбое файл удаляется.
      const receivedAt = now();
      try {
        const audioFile = await audioFiles.create(author.id, {
          telegramFileId: null,
          path: stored.path,
          mimeType,
          durationSec,
          sizeBytes: stored.sizeBytes,
          createdAt: receivedAt,
          expiresAt: audioExpiresAt(receivedAt, audioTtlHours),
        });
        // В лог идут только метаданные: путь к файлу не нужен HTTP-пути TMA.
        logger.info("загрузка TMA сохранена", {
          status: "saved",
          durationSec,
          sizeBytes: stored.sizeBytes,
          mimeType,
          uploadMs: downloadMs,
        });
        return {
          kind: "audio-saved",
          audioFile,
          ttlHours: audioTtlHours,
          data: upload.data,
          downloadMs,
        };
      } catch (error) {
        logger.error("не удалось зарегистрировать загрузку TMA", {
          status: "registration-failed",
          durationSec,
          sizeBytes,
          mimeType,
          reason: errorName(error),
        });
        try {
          await storage.remove(stored.path);
        } catch (cleanupError) {
          logger.warn("не удалось удалить несохранённое аудио", {
            status: "cleanup-failed",
            reason: errorName(cleanupError),
          });
        }
        return { kind: "audio-not-stored" };
      }
    },

    async handleText(author, text): Promise<TextIntakeResult> {
      const normalized = text.trim();
      if (normalized === "") {
        logger.warn("пустой текст не принят", { status: "text-empty" });
        return { kind: "text-empty" };
      }
      const charCount = [...normalized].length;
      // В лог идут только метаданные: содержимое текста — данные автора.
      logger.info("текст принят", { status: "text-accepted", charCount });
      return { kind: "text-accepted", charCount };
    },
  };
}
