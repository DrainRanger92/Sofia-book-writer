/**
 * Файловое хранилище временных файлов экспорта: каталог `EXPORT_DIR` (по
 * умолчанию `./data/exports`), имя файла — UUID, права файла 0600, каталог 0700.
 *
 * Адаптер не знает про Telegram и содержимое рукописи: сюда приходит уже
 * отрендеренный Markdown. Временный файл нужен только до `sendDocument`, поэтому
 * его удаление выполняет сервис в `finally`; адаптер лишь не оставляет мусор,
 * если запись оборвалась на середине.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExportStoragePort, StoredExportFile } from "../../ports/export.js";

/** Права временного файла: читает и пишет только владелец процесса. */
export const EXPORT_FILE_MODE = 0o600;

/** Права каталога экспорта: содержимое не должно быть доступно другим. */
export const EXPORT_DIR_MODE = 0o700;

const EXTENSION_PATTERN = /^[a-z0-9]{1,8}$/;

/** Минимальный набор файловых операций: в тестах подменяется для сбоя записи. */
export type ExportStorageFs = Pick<
  typeof import("node:fs/promises"),
  "mkdir" | "writeFile" | "chmod" | "unlink"
>;

const DEFAULT_FS: ExportStorageFs = { mkdir, writeFile, chmod, unlink };

export function createFileExportStorage(
  directory: string,
  fs: ExportStorageFs = DEFAULT_FS,
): ExportStoragePort {
  const root = resolve(directory);

  return {
    async save({ data, extension }): Promise<StoredExportFile> {
      const normalized = extension.trim().toLowerCase();
      const safeExtension = EXTENSION_PATTERN.test(normalized) ? normalized : "md";
      await fs.mkdir(root, { recursive: true, mode: EXPORT_DIR_MODE });
      // `mode` у mkdir действует только при создании: существующий каталог тоже
      // приводим к 0700, иначе старые права остались бы навсегда.
      await fs.chmod(root, EXPORT_DIR_MODE);

      const path = join(root, `${randomUUID()}.${safeExtension}`);
      try {
        // `wx` не перезаписывает существующий файл, `mode` применяется при создании.
        await fs.writeFile(path, data, { mode: EXPORT_FILE_MODE, flag: "wx" });
        // umask может снять биты, но не добавить; chmod фиксирует ровно 0600.
        await fs.chmod(path, EXPORT_FILE_MODE);
      } catch (error) {
        // Файл мог успеть создаться: без успешной записи он никому не нужен.
        try {
          await fs.unlink(path);
        } catch {
          // ENOENT и ошибки прав не заменяют исходную причину сбоя.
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
