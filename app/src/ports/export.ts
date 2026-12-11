/**
 * Порт временного файла экспорта. Сервис экспорта не работает с файловой
 * системой напрямую: в приложении порт реализует адаптер `EXPORT_DIR`, в тестах —
 * временный каталог с теми же правилами.
 *
 * Файл живёт только между рендером и отправкой в чат: после `sendDocument`
 * сервис вызывает `remove`, в том числе при ошибке отправки.
 */
export interface SaveExportFileInput {
  /** Готовое содержимое файла: Markdown в UTF-8 или DOCX (OOXML-архив). */
  data: Uint8Array;
  /** Расширение без точки: `md` для Markdown, `docx` для DOCX. */
  extension: string;
}

export interface StoredExportFile {
  /** Абсолютный путь временного файла; в лог и в чат идёт только имя файла. */
  path: string;
  /** Размер записанного файла в байтах. */
  sizeBytes: number;
}

export interface ExportStoragePort {
  /** Пишет временный файл с правами 0600 и возвращает путь. */
  save(input: SaveExportFileInput): Promise<StoredExportFile>;
  /** Удаляет временный файл; отсутствующий файл — не ошибка (повторная очистка). */
  remove(path: string): Promise<void>;
}
