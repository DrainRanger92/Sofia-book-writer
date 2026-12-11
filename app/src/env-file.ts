import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Читает `app/.env`, если файл существует. Переменные уже заданного окружения
 * приоритетнее файла: `process.loadEnvFile` не перезаписывает существующие
 * ключи. В репозитории `.env` нет — гейты работают без него.
 *
 * Ошибка чтения не печатает содержимое файла: в нём могут быть секреты.
 */
export function loadDotEnvFile(cwd: string = process.cwd()): void {
  const envPath = resolve(cwd, ".env");
  if (!existsSync(envPath)) {
    return;
  }
  try {
    process.loadEnvFile(envPath);
  } catch {
    process.stderr.write("не удалось прочитать .env; используются переменные окружения\n");
  }
}
