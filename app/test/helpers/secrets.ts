/**
 * Признаки настоящих секретов и строк подключения с паролем (T-017, T-021).
 *
 * Один источник истины для гейтов документации (`test/docs.test.ts`) и
 * артефактов деплоя (`test/deploy-config.test.ts`): списки шаблонов не
 * дублируются, и новый признак проверяется в обоих местах сразу.
 *
 * Шаблоны ищут значения, а не имена: пустые `KEY=` и подстановки `${KEY}` в
 * шаблонах и compose ошибкой не считаются.
 */

export interface ScannedFile {
  readonly name: string;
  readonly text: string;
}

/** Переменные, значения которых не должны попадать в репозиторий и бандл. */
export const SECRET_ENV_NAMES = [
  "TELEGRAM_BOT_TOKEN",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "OPENCODE_GO_API_KEY",
  "DATABASE_URL",
] as const;

export type SecretEnvName = (typeof SECRET_ENV_NAMES)[number];

/**
 * Характерные значения секретов — один источник истины для скана docs/deploy
 * (`SECRET_PATTERNS`) и клиентского бандла (`test/web-build.test.ts`).
 */
export const SECRET_VALUE_PATTERNS: Readonly<Record<SecretEnvName, RegExp>> = {
  TELEGRAM_BOT_TOKEN: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/u,
  GEMINI_API_KEY: /AIza[0-9A-Za-z_-]{30,}/u,
  GROQ_API_KEY: /gsk_[A-Za-z0-9]{20,}/u,
  OPENCODE_GO_API_KEY: /oc_sk_[A-Za-z0-9_-]{16,}/u,
  DATABASE_URL: /postgres(?:ql)?:\/\/[^\s"'<>:]+:[^\s"'<>@]+@/u,
};

export const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "токен Telegram Bot API", pattern: SECRET_VALUE_PATTERNS.TELEGRAM_BOT_TOKEN },
  { name: "ключ Google/Gemini", pattern: SECRET_VALUE_PATTERNS.GEMINI_API_KEY },
  { name: "ключ Groq", pattern: SECRET_VALUE_PATTERNS.GROQ_API_KEY },
  { name: "ключ opencode-go", pattern: SECRET_VALUE_PATTERNS.OPENCODE_GO_API_KEY },
  {
    name: "строка подключения Postgres с учётными данными",
    pattern: SECRET_VALUE_PATTERNS.DATABASE_URL,
  },
  {
    name: "непустое значение секретной переменной",
    pattern:
      /^[ \t]*(?:TELEGRAM_BOT_TOKEN|GEMINI_API_KEY|GROQ_API_KEY|OPENCODE_GO_API_KEY|OPENCODE_GO_SESSION|DATABASE_URL|TEST_DATABASE_URL|POSTGRES_DB|POSTGRES_USER|POSTGRES_PASSWORD)=.+$/mu,
  },
  {
    name: "секрет литералом в compose",
    pattern:
      /^[ \t]*(?:TELEGRAM_BOT_TOKEN|GEMINI_API_KEY|GROQ_API_KEY|OPENCODE_GO_API_KEY|OPENCODE_GO_SESSION|DATABASE_URL|POSTGRES_DB|POSTGRES_USER|POSTGRES_PASSWORD):[ \t]*(?![ \t]*\$\{)[^\n]+$/mu,
  },
  { name: "закрытый ключ", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
];

/** Найденные признаки: «файл: признак», без самих значений. */
export function findSecrets(files: ReadonlyArray<ScannedFile>): string[] {
  const findings: string[] = [];
  for (const file of files) {
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(file.text)) {
        findings.push(`${file.name}: ${name}`);
      }
    }
  }
  return findings;
}
