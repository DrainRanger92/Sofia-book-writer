/**
 * Отчёт p50/p95 по диктовкам (T-016, specs/002-mvp/plan.md §5.4).
 *
 * Модуль чистый: на вход — строки `dictation_runs` или фикстура, на выход —
 * статистика шагов (скачивание, ASR, LLM) и общее время. Здесь нет `pg`,
 * Telegram и `fetch`, поэтому расчёт проверяется юнит-тестом на фикстуре, а
 * `scripts/latency.ts` только читает записи и печатает отчёт.
 *
 * Приватность: в отчёте нет ни текста рукописи, ни расшифровки, ни инструкции,
 * ни данных автора — только статусы, количество и миллисекунды.
 */
import type { DictationStatus } from "../domain/dictation.js";

/** Цель MVP: полный цикл диктовки укладывается в 60 секунд (p95). */
export const LATENCY_GOAL_MS = 60_000;

/** Минимальный набор полей строки `dictation_runs` для отчёта. */
export interface LatencyRunRow {
  status: string;
  download_ms: number | string | null;
  asr_ms: number | string | null;
  llm_ms: number | string | null;
  total_ms: number | string;
}

/** Один успешный прогон, приведённый к числам. */
export interface LatencySample {
  status: DictationStatus;
  downloadMs: number | null;
  asrMs: number | null;
  llmMs: number | null;
  totalMs: number;
}

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export interface LatencySummary {
  /** Всего записей в выборке, включая неуспешные. */
  records: number;
  /** Записей со статусом `ok`: по ним считаются перцентили. */
  ok: number;
  /** Неуспешные прогоны по статусам: диагностика, в перцентили не идут. */
  failures: Record<string, number>;
  download: LatencyStats | null;
  asr: LatencyStats | null;
  llm: LatencyStats | null;
  /** Общее время цикла; `null`, если нет ни одного успешного прогона. */
  total: LatencyStats | null;
  goalMs: number;
  /** Есть успешные прогоны и p95 не больше цели. */
  withinGoal: boolean;
  /** Запас до цели в миллисекундах; отрицательный — превышение. */
  headroomMs: number | null;
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "unformatted",
  "asr-error",
  "llm-error",
  "no-active-chapter",
  "empty-result",
  "recognized",
]);

function toMilliseconds(value: number | string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("метрика диктовки должна быть неотрицательным числом");
  }
  return Math.round(parsed);
}

/**
 * Приводит строку `dictation_runs` к образцу отчёта. Неизвестный статус —
 * ошибка: молча выбросить запись значит соврать в количестве и перцентилях.
 */
export function latencySampleFromRow(row: LatencyRunRow): LatencySample {
  if (!KNOWN_STATUSES.has(row.status)) {
    throw new Error("неизвестный статус диктовки в метриках");
  }
  const totalMs = toMilliseconds(row.total_ms);
  if (totalMs === null) {
    throw new Error("у записи диктовки нет общего времени");
  }
  return {
    status: row.status as DictationStatus,
    downloadMs: toMilliseconds(row.download_ms),
    asrMs: toMilliseconds(row.asr_ms),
    llmMs: toMilliseconds(row.llm_ms),
    totalMs,
  };
}

/**
 * Перцентиль методом ближайшего ранга: сортировка по возрастанию, ранг
 * `ceil(p / 100 * n)` (минимум 1). Так p95 при 20 значениях — 19-е, а не
 * интерполяция, и результат всегда совпадает с одной из реальных длительностей.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new Error("перцентиль пустой выборки не определён");
  }
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new Error("перцентиль должен быть в диапазоне 0…100");
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  const value = sorted[Math.min(rank, sorted.length) - 1];
  if (value === undefined) {
    throw new Error("перцентиль не вычислен");
  }
  return value;
}

function statsOf(values: readonly number[]): LatencyStats | null {
  if (values.length === 0) {
    return null;
  }
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
  };
}

/** Считает количество, p50/p95/max по шагам и запас до цели. */
export function summarizeLatency(
  samples: readonly LatencySample[],
  goalMs: number = LATENCY_GOAL_MS,
): LatencySummary {
  const failures: Record<string, number> = {};
  const okSamples: LatencySample[] = [];
  for (const sample of samples) {
    if (sample.status === "ok") {
      okSamples.push(sample);
    } else {
      failures[sample.status] = (failures[sample.status] ?? 0) + 1;
    }
  }

  const values = (pick: (sample: LatencySample) => number | null): number[] =>
    okSamples
      .map(pick)
      .filter((value): value is number => value !== null);

  const total = statsOf(okSamples.map((sample) => sample.totalMs));
  const withinGoal = total !== null && total.p95 <= goalMs;
  return {
    records: samples.length,
    ok: okSamples.length,
    failures,
    download: statsOf(values((sample) => sample.downloadMs)),
    asr: statsOf(values((sample) => sample.asrMs)),
    llm: statsOf(values((sample) => sample.llmMs)),
    total,
    goalMs,
    withinGoal,
    headroomMs: total === null ? null : goalMs - total.p95,
  };
}

function describeStage(label: string, stats: LatencyStats | null): string {
  if (stats === null) {
    return `${label}: нет успешных записей`;
  }
  return `${label}: n=${stats.count}, p50=${stats.p50} мс, p95=${stats.p95} мс, max=${stats.max} мс`;
}

function describeFailures(failures: Record<string, number>): string {
  const entries = Object.entries(failures).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (entries.length === 0) {
    return "нет";
  }
  return entries.map(([status, count]) => `${status}: ${count}`).join(", ");
}

/**
 * Человекочитаемый отчёт. Цель печатается всегда — по ней пилот решает,
 * переключать ли ASR на Groq (см. `app/README.md`).
 */
export function formatLatencyReport(summary: LatencySummary): string {
  const goalSeconds = summary.goalMs / 1000;
  const lines = [
    "Отчёт p50/p95 диктовок (dictation_runs)",
    `Записей: ${summary.records}, успешных: ${summary.ok}, неуспешных: ${summary.records - summary.ok}`,
    `Неуспешные по статусам: ${describeFailures(summary.failures)}`,
    describeStage("Скачивание", summary.download),
    describeStage("ASR", summary.asr),
    describeStage("LLM", summary.llm),
    describeStage("Общее время", summary.total),
  ];

  if (summary.headroomMs === null) {
    lines.push(`Цель: p95 ≤ ${goalSeconds} с (${summary.goalMs} мс). Успешных диктовок нет — замер повторить.`);
  } else if (summary.withinGoal) {
    lines.push(
      `Цель: p95 ≤ ${goalSeconds} с (${summary.goalMs} мс). Запас: ${summary.headroomMs} мс.`,
    );
  } else {
    lines.push(
      `Цель: p95 ≤ ${goalSeconds} с (${summary.goalMs} мс). Превышение: ${-summary.headroomMs} мс — переключите ASR на Groq (ADR-009) и зафиксируйте решение.`,
    );
  }
  return lines.join("\n");
}
