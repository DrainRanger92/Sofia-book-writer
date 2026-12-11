/**
 * Файловое хранилище исходного аудио: каталог `AUDIO_DIR` (по умолчанию
 * `./data/audio`), имя файла — UUID, права 0600, каталог 0700.
 *
 * Адаптер не знает про Telegram и базу: сюда попадает уже скачанное содержимое.
 * Ошибки записи возвращаются вызывающему, чтобы он показал сообщение и не
 * регистрировал недокачанный/несохранённый файл.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AudioStoragePort, StoredAudio } from "../../ports/audio.js";

/** Права файла аудио: читает и пишет только владелец процесса. */
export const AUDIO_FILE_MODE = 0o600;

/** Права каталога аудио: содержимое не должно быть доступно другим пользователям. */
export const AUDIO_DIR_MODE = 0o700;

const EXTENSION_PATTERN = /^[a-z0-9]{1,8}$/;

/** Минимальный набор файловых операций: в тестах подменяется для сбоя chmod. */
export type AudioStorageFs = Pick<
  typeof import("node:fs/promises"),
  "mkdir" | "writeFile" | "chmod" | "unlink"
>;

const DEFAULT_FS: AudioStorageFs = { mkdir, writeFile, chmod, unlink };

function safeExtension(extension: string): string {
  const normalized = extension.trim().toLowerCase();
  return EXTENSION_PATTERN.test(normalized) ? normalized : "ogg";
}

export function createFileAudioStorage(
  directory: string,
  fs: AudioStorageFs = DEFAULT_FS,
): AudioStoragePort {
  const root = resolve(directory);

  return {
    async save({ data, extension }): Promise<StoredAudio> {
      await fs.mkdir(root, { recursive: true, mode: AUDIO_DIR_MODE });
      // `mode` у mkdir действует только при создании: существующий AUDIO_DIR
      // тоже приводим к 0700, иначе старые права остаются навсегда.
      await fs.chmod(root, AUDIO_DIR_MODE);
      const path = join(root, `${randomUUID()}.${safeExtension(extension)}`);
      try {
        // `wx` не перезаписывает существующий файл, `mode` применяется при создании.
        await fs.writeFile(path, data, { mode: AUDIO_FILE_MODE, flag: "wx" });
        // umask может снять биты, но не добавить; chmod фиксирует ровно 0600.
        await fs.chmod(path, AUDIO_FILE_MODE);
      } catch (error) {
        // Файл мог успеть создаться: без записи в audio_files он никому не нужен.
        // Ошибку unlink не подменяет исходную причину сбоя сохранения.
        try {
          await fs.unlink(path);
        } catch {
          // ENOENT и ошибки прав не мешают сообщить исходную причину.
        }
        throw error;
      }
      return { path, sizeBytes: data.byteLength };
    },

    async remove(path): Promise<void> {
      try {
        await fs.unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    },
  };
}
