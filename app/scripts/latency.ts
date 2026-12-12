/**
 * `npm run latency` — отчёт p50/p95 по записанным метрикам диктовок (T-016).
 *
 * Два источника данных:
 * - `DATABASE_URL` — читает `dictation_runs` живого пилота (см. `app/README.md`);
 * - `--fixture <JSON>` — тот же расчёт на сохранённой фикстуре, без базы и сети.
 *
 * Печатает количество записей, p50/p95/max по скачиванию, ASR, LLM и общему
 * времени, а также цель 60 с и запас/превышение. Текст рукописи, расшифровки,
 * инструкции и данные автора в отчёт не попадают: выборка содержит только
 * статус и миллисекунды.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "../src/config.js";
import { closePool, createPool } from "../src/db/pool.js";
import { loadDotEnvFile } from "../src/env-file.js";
import { describeError } from "../src/logging.js";
import {
  formatLatencyReport,
  latencySampleFromRow,
  summarizeLatency,
  type LatencyRunRow,
  type LatencySample,
} from "../src/metrics/latency.js";

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5_000;

const USAGE = [
  "Использование: npm run latency -- [--fixture <путь.json>] [--limit <1…5000>]",
  "  --fixture  JSON-массив строк dictation_runs вместо запроса к базе",
  "  --limit    сколько последних записей читать из dictation_runs (по умолчанию 500)",
].join("\n");

export interface LatencyOptions {
  fixture?: string;
  limit: number;
  help: boolean;
}

/** Ошибка аргументов: сообщение безопасно печатать, значения секретов не содержит. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export function parseArgs(argv: readonly string[]): LatencyOptions {
  const options: LatencyOptions = { limit: DEFAULT_LIMIT, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--fixture") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError("--fixture требует путь к JSON-файлу");
      }
      options.fixture = value;
      index += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = argv[index + 1];
      const limit = value === undefined ? Number.NaN : Number(value);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new UsageError(`--limit должен быть целым числом 1…${MAX_LIMIT}`);
      }
      options.limit = limit;
      index += 1;
      continue;
    }
    throw new UsageError(`неизвестный аргумент: ${arg ?? ""}`);
  }
  return options;
}

/**
 * Читает фикстуру — JSON-массив строк `dictation_runs`. Формат совпадает с
 * колонками таблицы (`download_ms`, `asr_ms`, `llm_ms`, `total_ms`, `status`),
 * поэтому отчёт на фикстуре и на живой базе считается одним кодом.
 */
export async function loadFixtureSamples(path: string): Promise<LatencySample[]> {
  const text = await readFile(resolve(path), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("фикстура метрик — невалидный JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("фикстура метрик должна быть непустым массивом записей");
  }
  return parsed.map((row) => {
    if (typeof row !== "object" || row === null) {
      throw new Error("запись фикстуры метрик должна быть объектом");
    }
    return latencySampleFromRow(row as LatencyRunRow);
  });
}

/** Печатает отчёт; код 1, если p95 превысил цель (это сигнал пилота). */
function printReport(samples: readonly LatencySample[]): number {
  const summary = summarizeLatency(samples);
  process.stdout.write(`${formatLatencyReport(summary)}\n`);
  if (summary.headroomMs !== null && summary.headroomMs < 0) {
    process.stderr.write(
      "p95 превышает цель 60 с: переключите ASR на Groq (ADR-009) и зафиксируйте решение в ADR.\n",
    );
    return EXIT_ERROR;
  }
  return EXIT_OK;
}

async function readDatabaseSamples(
  databaseUrl: string,
  ssl: "disable" | "require",
  limit: number,
): Promise<LatencySample[]> {
  const pool = createPool({ url: databaseUrl, ssl });
  try {
    const result = await pool.query<LatencyRunRow>(
      `select status, download_ms, asr_ms, llm_ms, total_ms
       from dictation_runs
       order by created_at desc
       limit $1`,
      [limit],
    );
    return result.rows.map(latencySampleFromRow);
  } finally {
    // Пул закрывается и при ошибке запроса: скрипт не оставляет соединений.
    await closePool(pool);
  }
}

async function main(): Promise<number> {
  let options: LatencyOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "ошибка аргументов"}\n`);
    process.stderr.write(`${USAGE}\n`);
    return EXIT_ERROR;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }

  if (options.fixture !== undefined) {
    try {
      return printReport(await loadFixtureSamples(options.fixture));
    } catch (error) {
      process.stderr.write(
        `не удалось прочитать фикстуру метрик: ${describeError(error)}\n`,
      );
      return EXIT_ERROR;
    }
  }

  loadDotEnvFile();
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`ошибка конфигурации: ${error.message}\n`);
      return EXIT_ERROR;
    }
    throw error;
  }

  if (config.databaseUrl === undefined) {
    process.stderr.write(
      "DATABASE_URL не задан: замер p95 не выполнен. Укажите строку подключения " +
        "Postgres или передайте фикстуру: --fixture <путь.json> (см. app/README.md).\n",
    );
    return EXIT_ERROR;
  }

  try {
    return printReport(
      await readDatabaseSamples(config.databaseUrl, config.databaseSsl, options.limit),
    );
  } catch (error) {
    process.stderr.write(
      `не удалось прочитать dictation_runs: ${describeError(error, [config.databaseUrl])}\n`,
    );
    return EXIT_ERROR;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await main();
}
