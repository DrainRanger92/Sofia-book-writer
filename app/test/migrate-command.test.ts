import { describe, expect, it } from "vitest";
import { runMigrateCommand } from "./helpers/migrate-command.js";

describe("npm run migrate", () => {
  it(
    "без DATABASE_URL завершается кодом 1 и просит задать переменную",
    async () => {
      // Пустая строка не даёт локальному .env подставить значение.
      const result = await runMigrateCommand({ DATABASE_URL: "" });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("DATABASE_URL не задан");
      expect(result.stderr).toContain("миграции не применены");
      expect(result.stderr).not.toMatch(/postgres(?:ql)?:\/\//);
    },
    40_000,
  );

  it(
    "некорректный DATABASE_URL не раскрывает своё значение",
    async () => {
      const result = await runMigrateCommand({
        DATABASE_URL: "mysql://unit:hunter2@localhost:3306/sofia",
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("DATABASE_URL");
      expect(`${result.stdout}${result.stderr}`).not.toContain("hunter2");
      expect(`${result.stdout}${result.stderr}`).not.toContain("mysql://");
    },
    40_000,
  );

  it(
    "недоступная база даёт код 1 без строки подключения и пароля",
    async () => {
      const result = await runMigrateCommand({
        DATABASE_URL: "postgresql://unit:hunter2@127.0.0.1:1/sofia",
        DATABASE_SSL: "disable",
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("не удалось применить миграции");
      const output = `${result.stdout}${result.stderr}`;
      expect(output).not.toContain("hunter2");
      expect(output).not.toContain("postgresql://unit:hunter2");
    },
    40_000,
  );
});
