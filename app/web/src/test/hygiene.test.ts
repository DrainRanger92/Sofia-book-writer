/**
 * Проверка самой гигиены тестов (T-018): гейт обязан падать на оставленном
 * таймере, незакрытом `XMLHttpRequest`, ошибке в консоли, подменённых
 * `MediaRecorder`/`fetch` и неочищенном `QueryClient`, а не молча пропускать их.
 *
 * Каждый тест вызывает `resetTestHygiene()` вручную (ожидая ошибку) и тем
 * самым очищает состояние до штатного `afterEach` из `setup.ts`.
 *
 * Отдельно проверяется режим T-026: если тест уже упал (таймаут), гигиена
 * сообщает исходную причину в stderr и не добавляет вторую ошибку, но всё
 * равно очищает остатки — иначе следующий тест получил бы чужой таймер.
 */
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../api/query";
import { hygieneCounters, resetTestHygiene } from "./hygiene";

/**
 * Самопроверки ниже намеренно пишут в `console.error`, а гигиена дублирует
 * такие сообщения в stderr для диагностики упавших тестов. В этом файле шум не
 * нужен: лог полного прогона должен оставаться чистым (T-026), иначе штатная
 * строка `[console.error]` неотличима от настоящей ошибки.
 */
function silenceStderr() {
  return vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("гигиена компонентных тестов", () => {
  it("падает на оставленном таймере и очищает его", async () => {
    setTimeout(() => undefined, 60_000);
    expect(hygieneCounters().timeouts).toBe(1);

    await expect(resetTestHygiene()).rejects.toThrow(/setTimeout/u);
    expect(hygieneCounters().timeouts).toBe(0);
  });

  it("падает на интервале, который не сняли", async () => {
    setInterval(() => undefined, 1_000);
    await expect(resetTestHygiene()).rejects.toThrow(/setInterval/u);
    expect(hygieneCounters().intervals).toBe(0);
  });

  it("падает на ошибке в консоли: зелёный тест с console.error не успешен", async () => {
    const stderr = silenceStderr();
    try {
      console.error("ошибка, которую нельзя проглотить");
      await expect(resetTestHygiene()).rejects.toThrow(/console\.error/u);
    } finally {
      stderr.mockRestore();
    }
  });

  it("сохраняет объект в диагностике console.error", async () => {
    const stderr = silenceStderr();
    try {
      console.error({ reason: "плохой ответ", status: 502 });
      await expect(resetTestHygiene()).rejects.toThrow(/reason/u);
    } finally {
      stderr.mockRestore();
    }
  });

  it("видит фейковые таймеры, даже если тест сам вернул реальные часы", async () => {
    vi.useFakeTimers();
    setTimeout(() => undefined, 60_000);
    vi.useRealTimers();

    await expect(resetTestHygiene()).rejects.toThrow(/фейковых/u);
  });

  it("исполняет строковый обработчик setTimeout, как браузер", async () => {
    const marker = `__sofia_timer_probe_${Date.now()}`;
    const globalProbe = globalThis as Record<string, unknown>;
    globalProbe[marker] = 0;

    setTimeout(`globalThis.${marker} = 1`, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(globalProbe[marker]).toBe(1);
    delete globalProbe[marker];
  });

  it("падает на подменённом MediaRecorder и возвращает исходный глобал", async () => {
    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = class {};
    await expect(resetTestHygiene()).rejects.toThrow(/MediaRecorder/u);
    expect(
      (globalThis as { MediaRecorder?: unknown }).MediaRecorder,
    ).toBeUndefined();
  });

  it("падает на незакрытом XMLHttpRequest и обрывает его", async () => {
    // Запрос открыт, но не завершён: `loadend` не наступит, поэтому гейт
    // обязан увидеть его сам. `send()` не вызывается — сеть в тестах запрещена.
    const request = new XMLHttpRequest();
    request.open("POST", "http://127.0.0.1/api/dictation/audio");
    expect(hygieneCounters().openRequests).toBe(1);

    await expect(resetTestHygiene()).rejects.toThrow(/XMLHttpRequest/u);
    expect(hygieneCounters().openRequests).toBe(0);
  });

  it("возвращает подменённый fetch и падает на нём", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, { status: 204 })) as typeof globalThis.fetch;

    await expect(resetTestHygiene()).rejects.toThrow(/fetch/u);
    expect(globalThis.fetch).toBe(original);
  });

  it("очищает QueryClient, созданный приложением", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["probe"], { cached: true });
    expect(client.getQueryCache().getAll()).toHaveLength(1);

    await resetTestHygiene();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(hygieneCounters()).toEqual({
      timeouts: 0,
      intervals: 0,
      openRequests: 0,
    });
  });

  it("после таймаута не добавляет вторичную ошибку, но очищает остатки и называет причину", async () => {
    const stderr = silenceStderr();
    try {
      setTimeout(() => undefined, 60_000);
      setInterval(() => undefined, 1_000);
      expect(hygieneCounters().timeouts).toBe(1);

      // Первичный таймаут: гигиена не бросает вторую ошибку…
      await expect(
        resetTestHygiene({
          testAlreadyFailed: true,
          primaryMessage: "Test timed out in 20000ms.",
        }),
      ).resolves.toBeUndefined();

      // …но остатки сняты, иначе они утекли бы в следующий тест.
      expect(hygieneCounters()).toEqual({
        timeouts: 0,
        intervals: 0,
        openRequests: 0,
      });
      const report = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join("");
      expect(report).toContain("Test timed out in 20000ms.");
      expect(report).toContain("setTimeout");
      expect(report).toContain("setInterval");
    } finally {
      stderr.mockRestore();
    }
  });

  it("без первичной ошибки тот же остаток валит тест гигиеной", async () => {
    setTimeout(() => undefined, 60_000);

    await expect(resetTestHygiene()).rejects.toThrow(
      /Гигиена теста не выполнена/u,
    );
    expect(hygieneCounters().timeouts).toBe(0);
  });
});
