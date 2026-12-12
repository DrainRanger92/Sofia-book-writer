/**
 * Отчёт p50/p95 по метрикам диктовок (T-016).
 *
 * Расчёт проверяется на фикстуре `test/fixtures/latency-runs.json`, которая
 * повторяет колонки `dictation_runs`. Отдельный тест запускает `npm run latency`
 * в дочернем процессе с `--fixture`: база, сеть, токены и `.env` не нужны, а
 * вывод обязан содержать цель 60 с и не содержать данных рукописи.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LATENCY_GOAL_MS,
  formatLatencyReport,
  latencySampleFromRow,
  percentile,
  summarizeLatency,
  type LatencySample,
} from "../src/metrics/latency.js";
import { loadFixtureSamples } from "../scripts/latency.js";
import { runNpmScript } from "./helpers/migrate-command.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/latency-runs.json", import.meta.url));

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("расчёт p50/p95 по dictation_runs (T-016)", () => {
  it("перцентиль — ближайший ранг, а не интерполяция", () => {
    const values = [10, 40, 20, 30];
    expect(percentile(values, 0)).toBe(10);
    expect(percentile(values, 50)).toBe(20);
    expect(percentile(values, 95)).toBe(40);
    expect(percentile(values, 100)).toBe(40);
    expect(() => percentile([], 50)).toThrow();
    expect(() => percentile([1], 101)).toThrow();
  });

  it("считает количество, p50/p95/max по шагам и запас до цели на фикстуре", async () => {
    const samples = await loadFixtureSamples(FIXTURE);
    const summary = summarizeLatency(samples);

    // 20 успешных и 2 неуспешных прогона: перцентили считаются только по ok.
    expect(summary.records).toBe(22);
    expect(summary.ok).toBe(20);
    expect(summary.failures).toEqual({ "asr-error": 1, "llm-error": 1 });

    expect(summary.download).toEqual({
      count: 20,
      p50: 1900,
      p95: 2800,
      max: 2900,
    });
    expect(summary.asr).toEqual({ count: 20, p50: 16500, p95: 21000, max: 21500 });
    expect(summary.llm).toEqual({ count: 20, p50: 5900, p95: 6800, max: 6900 });
    expect(summary.total).toEqual({ count: 20, p50: 24300, p95: 30600, max: 31300 });

    expect(summary.goalMs).toBe(LATENCY_GOAL_MS);
    expect(summary.withinGoal).toBe(true);
    expect(summary.headroomMs).toBe(29_400);

    const report = formatLatencyReport(summary);
    expect(report).toContain("Записей: 22, успешных: 20, неуспешных: 2");
    expect(report).toContain("Неуспешные по статусам: asr-error: 1, llm-error: 1");
    expect(report).toContain("Скачивание: n=20, p50=1900 мс, p95=2800 мс, max=2900 мс");
    expect(report).toContain("ASR: n=20, p50=16500 мс, p95=21000 мс, max=21500 мс");
    expect(report).toContain("LLM: n=20, p50=5900 мс, p95=6800 мс, max=6900 мс");
    expect(report).toContain("Общее время: n=20, p50=24300 мс, p95=30600 мс, max=31300 мс");
    expect(report).toContain("Цель: p95 ≤ 60 с (60000 мс)");
    expect(report).toContain("Запас: 29400 мс");
  });

  it("превышение цели печатает действие: переключение ASR на Groq", () => {
    const sample: LatencySample = {
      status: "ok",
      downloadMs: 1000,
      asrMs: 30_000,
      llmMs: 20_000,
      totalMs: 61_000,
    };
    const summary = summarizeLatency([sample]);

    expect(summary.withinGoal).toBe(false);
    expect(summary.headroomMs).toBe(-1000);
    const report = formatLatencyReport(summary);
    expect(report).toContain("Превышение: 1000 мс");
    expect(report).toContain("Groq");
    expect(report).toContain("ADR-009");
  });

  it("без успешных прогонов перцентили не выдумываются", () => {
    const summary = summarizeLatency([
      latencySampleFromRow({
        status: "asr-error",
        download_ms: 800,
        asr_ms: null,
        llm_ms: null,
        total_ms: 800,
      }),
    ]);

    expect(summary.records).toBe(1);
    expect(summary.ok).toBe(0);
    expect(summary.total).toBeNull();
    expect(summary.withinGoal).toBe(false);
    expect(summary.headroomMs).toBeNull();
    expect(formatLatencyReport(summary)).toContain("Успешных диктовок нет");
  });

  it("неизвестный статус и отрицательные миллисекунды — ошибка, а не тихий пропуск", () => {
    expect(() =>
      latencySampleFromRow({
        status: "unknown",
        download_ms: null,
        asr_ms: null,
        llm_ms: null,
        total_ms: 1,
      }),
    ).toThrow();
    expect(() =>
      latencySampleFromRow({
        status: "ok",
        download_ms: -1,
        asr_ms: null,
        llm_ms: null,
        total_ms: 1,
      }),
    ).toThrow();
  });

  it(
    "npm run latency -- --fixture печатает p50/p95, число записей и цель 60 с",
    async () => {
      const result = await runNpmScript("latency", ["--fixture", FIXTURE], {
        DATABASE_URL: "",
      });

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Записей: 22, успешных: 20, неуспешных: 2");
      expect(result.stdout).toContain("Общее время: n=20, p50=24300 мс, p95=30600 мс");
      expect(result.stdout).toContain("Цель: p95 ≤ 60 с");
      expect(result.stdout).toContain("Запас: 29400 мс");
      // В отчёте только статусы, количество и миллисекунды.
      expect(result.stdout).not.toMatch(/МАРКЕР|рукопис|@|токен/i);
    },
    40_000,
  );

  it(
    "npm run latency без DATABASE_URL просит строку подключения или фикстуру",
    async () => {
      const result = await runNpmScript("latency", [], { DATABASE_URL: "" });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("DATABASE_URL не задан");
      expect(result.stderr).toContain("--fixture");
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/postgres(?:ql)?:\/\//);
    },
    40_000,
  );

  it(
    "превышение цели в фикстуре даёт код 1 и подсказку про Groq",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "sofia-latency-"));
      temporaryDirectories.push(directory);
      const fixture = join(directory, "over-goal.json");
      await writeFile(
        fixture,
        JSON.stringify([
          {
            status: "ok",
            download_ms: 2000,
            asr_ms: 40_000,
            llm_ms: 19_000,
            total_ms: 61_000,
          },
        ]),
        "utf8",
      );

      const result = await runNpmScript("latency", ["--fixture", fixture]);

      expect(result.code).toBe(1);
      expect(result.stdout).toContain("Превышение: 1000 мс");
      expect(result.stderr).toContain("переключите ASR на Groq");
    },
    40_000,
  );
});
