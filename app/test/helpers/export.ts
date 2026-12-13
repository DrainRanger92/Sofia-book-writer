/**
 * Фейковый сервис экспорта для тестов, которые экспорт не проверяют.
 *
 * Сценарии экспорта собирают настоящий `ExportService` поверх `pg-mem` и
 * временного каталога; остальным тестам роутера достаточно заглушки, которая
 * явно падает, если сценарий неожиданно зайдёт в экспорт.
 */
import type { ExportService } from "../../src/services/export.js";

export function createFakeExportService(
  overrides: Partial<ExportService> = {},
): ExportService {
  const notConfigured = (): never => {
    throw new Error("сервис экспорта не настроен в этом тесте");
  };
  return {
    exportBook: async () => notConfigured(),
    exportChapter: async () => notConfigured(),
    ...overrides,
  };
}
