/**
 * Гигиена компонентных тестов UI (T-018).
 *
 * Тесты не должны оставлять после себя состояние, которое делает следующий
 * тест зелёным случайно:
 * - реальные и фейковые таймеры (`setTimeout`/`setInterval`);
 * - открытые `XMLHttpRequest` и подменённые `XMLHttpRequest`/`MediaRecorder`/
 *   `fetch` (фейк одного теста не должен протекать в другой);
 * - `QueryClient` с кэшем и таймерами `gcTime`/`staleTime`;
 * - ошибки в `console.error`: тест с ошибкой в консоли не считается успехом.
 *
 * Модуль подключается из `setup.ts` и работает без сети и без браузера:
 * таймеры оборачиваются, глобальные конструкторы запоминаются, а `afterEach`
 * очищает остатки и падает, если что-то осталось.
 */
import { inspect } from "node:util";
import { beforeEach, vi } from "vitest";
import { resetAppQueryClients } from "../api/query";

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

const originalSetTimeout = globalThis.setTimeout;
const originalSetInterval = globalThis.setInterval;
const originalClearTimeout = globalThis.clearTimeout;
const originalClearInterval = globalThis.clearInterval;
const originalConsoleError = console.error;
const originalUseRealTimers = vi.useRealTimers.bind(vi);

/**
 * Тесты иногда сами вызывают `vi.useRealTimers()` в своём `afterEach`. Хуки
 * выполняются LIFO, поэтому к моменту `resetTestHygiene()` фейковые часы уже
 * сняты и `vi.getTimerCount()` равен нулю. Запоминаем счётчик в момент, когда
 * тест просит реальные часы, — проверка идёт до них.
 */
let fakeTimersSeenBeforeReset = 0;

interface PendingTimer {
  readonly delay: number;
  /**
   * `jsdom` ставит `setTimeout(0)` на события `storage`: это внутренности
   * среды, а не оставленный тестом таймер. Такие таймеры снимаются без ошибки.
   */
  readonly environment: boolean;
}

const pendingTimeouts = new Map<TimerHandle, PendingTimer>();
const pendingIntervals = new Map<TimerHandle, PendingTimer>();

/**
 * `jsdom` ставит `setTimeout(0)` на события `storage`: это внутренности
 * среды, а не оставленный тестом таймер. Имена файлов jsdom менялись между
 * версиями, поэтому принимаем и старый маркер (`webstorage`/`Storage-impl`), и
 * любой стек внутри пакета `jsdom`.
 */
const ENVIRONMENT_TIMER_STACK =
  /(?:node_modules[\\/]jsdom[\\/]|\bjsdom\b|webstorage|Storage-impl)/u;

function isEnvironmentTimer(timeout: number | undefined): boolean {
  if (timeout !== 0) {
    return false;
  }
  const stack = new Error().stack ?? "";
  return ENVIRONMENT_TIMER_STACK.test(stack);
}

/** Браузер исполняет строковый обработчик как код; обёртка не должна его глотать. */
function runTimerHandler(handler: TimerHandler, args: readonly unknown[]): void {
  if (typeof handler === "function") {
    (handler as (...callbackArgs: unknown[]) => void)(...args);
    return;
  }
  if (typeof handler === "string") {
    Function(handler)();
  }
}

const trackedSetTimeout = ((
  handler: TimerHandler,
  timeout?: number,
  ...args: unknown[]
): TimerHandle => {
  const handle: TimerHandle = originalSetTimeout(() => {
    pendingTimeouts.delete(handle);
    runTimerHandler(handler, args);
  }, timeout);
  pendingTimeouts.set(handle, {
    delay: typeof timeout === "number" ? timeout : 0,
    environment: isEnvironmentTimer(timeout),
  });
  return handle;
}) as unknown as typeof globalThis.setTimeout;

const trackedSetInterval = ((
  handler: TimerHandler,
  timeout?: number,
  ...args: unknown[]
): TimerHandle => {
  const handle: TimerHandle = originalSetInterval(() => {
    runTimerHandler(handler, args);
  }, timeout);
  pendingIntervals.set(handle, {
    delay: typeof timeout === "number" ? timeout : 0,
    environment: isEnvironmentTimer(timeout),
  });
  return handle;
}) as unknown as typeof globalThis.setInterval;

const trackedClearTimeout = ((handle?: TimerHandle): void => {
  if (handle !== undefined) {
    pendingTimeouts.delete(handle);
  }
  originalClearTimeout(handle);
}) as unknown as typeof globalThis.clearTimeout;

const trackedClearInterval = ((handle?: TimerHandle): void => {
  if (handle !== undefined) {
    pendingIntervals.delete(handle);
  }
  originalClearInterval(handle);
}) as unknown as typeof globalThis.clearInterval;

const openRequests = new Set<XMLHttpRequest>();
const consoleErrors: string[] = [];

interface GlobalsSnapshot {
  readonly xmlHttpRequest: typeof XMLHttpRequest;
  readonly mediaRecorder: typeof MediaRecorder | undefined;
  readonly fetch: typeof globalThis.fetch;
}

function snapshotGlobals(): GlobalsSnapshot {
  return {
    xmlHttpRequest: globalThis.XMLHttpRequest,
    // В jsdom `MediaRecorder` нет: тесты подставляют свой фейк.
    mediaRecorder: (globalThis as { MediaRecorder?: typeof MediaRecorder })
      .MediaRecorder,
    fetch: globalThis.fetch,
  };
}

let installed = false;
let baseline: GlobalsSnapshot | undefined;

function formatConsoleArgs(args: readonly unknown[]): string {
  return args
    .map((value) => {
      if (typeof value === "string") {
        return value;
      }
      try {
        return inspect(value, { depth: 3, breakLength: Infinity, compact: true });
      } catch {
        try {
          return JSON.stringify(value) ?? String(value);
        } catch {
          return String(value);
        }
      }
    })
    .join(" ");
}

function installXmlHttpRequestTracking(): void {
  const Base = globalThis.XMLHttpRequest;
  if (typeof Base !== "function") {
    return;
  }
  class TrackedXMLHttpRequest extends Base {
    constructor() {
      super();
      openRequests.add(this);
      this.addEventListener("loadend", () => {
        openRequests.delete(this);
      });
    }
  }
  globalThis.XMLHttpRequest = TrackedXMLHttpRequest as unknown as typeof XMLHttpRequest;
}

/** Ставит обёртки один раз за тестовый файл (setup-файл Vitest). */
export function installTestHygiene(): void {
  if (installed) {
    return;
  }
  installed = true;
  installXmlHttpRequestTracking();
  baseline = snapshotGlobals();

  globalThis.setTimeout = trackedSetTimeout;
  globalThis.setInterval = trackedSetInterval;
  globalThis.clearTimeout = trackedClearTimeout;
  globalThis.clearInterval = trackedClearInterval;
  if (typeof window !== "undefined" && window !== globalThis) {
    window.setTimeout = trackedSetTimeout;
    window.setInterval = trackedSetInterval;
    window.clearTimeout = trackedClearTimeout;
    window.clearInterval = trackedClearInterval;
  }

  // Тесты иногда сами возвращают реальные часы: фиксируем счётчик до сброса.
  // `vi.getTimerCount()` вне фейковых часов бросает исключение, поэтому
  // сначала проверяем подмену по глобальному `setTimeout` (как в reset).
  vi.useRealTimers = ((): ReturnType<typeof originalUseRealTimers> => {
    if (globalThis.setTimeout !== trackedSetTimeout) {
      const pending = vi.getTimerCount();
      if (pending > fakeTimersSeenBeforeReset) {
        fakeTimersSeenBeforeReset = pending;
      }
    }
    return originalUseRealTimers();
  }) as typeof vi.useRealTimers;

  beforeEach(() => {
    fakeTimersSeenBeforeReset = 0;
  });

  // Ошибки React/приложения в консоли — провал теста, а не «предупреждение».
  // Сообщение сразу дублируется в stderr: если тест упадёт вне `afterEach`,
  // диагностика не потеряется.
  console.error = (...args: unknown[]): void => {
    const message = formatConsoleArgs(args);
    consoleErrors.push(message);
    try {
      process.stderr.write(`[console.error] ${message}\n`);
    } catch {
      // В окружении без process.stderr диагностика остаётся в списке ошибок.
    }
  };
}

/** Возвращает подменённый `console.error` после всех тестов файла. */
export function restoreTestHygiene(): void {
  if (console.error !== originalConsoleError) {
    console.error = originalConsoleError;
  }
  vi.useRealTimers = originalUseRealTimers as typeof vi.useRealTimers;
}

function restoreGlobal<T>(name: string, current: T, expected: T, failures: string[]): void {
  if (current === expected) {
    return;
  }
  failures.push(`${name} остался подменённым после теста`);
}

function leakedTimers(
  timers: Map<TimerHandle, PendingTimer>,
): PendingTimer[] {
  return [...timers.values()].filter((timer) => !timer.environment);
}

function describeTimers(timers: readonly PendingTimer[]): string {
  return `${timers.length} (${timers.map((timer) => `${timer.delay} мс`).join(", ")})`;
}

function clearPendingTimers(failures: string[]): void {
  const leakedTimeouts = leakedTimers(pendingTimeouts);
  if (leakedTimeouts.length > 0) {
    failures.push(`осталось таймеров setTimeout: ${describeTimers(leakedTimeouts)}`);
  }
  for (const handle of [...pendingTimeouts.keys()]) {
    originalClearTimeout(handle);
  }
  pendingTimeouts.clear();

  const leakedIntervals = leakedTimers(pendingIntervals);
  if (leakedIntervals.length > 0) {
    failures.push(`осталось интервалов setInterval: ${describeTimers(leakedIntervals)}`);
  }
  for (const handle of [...pendingIntervals.keys()]) {
    originalClearInterval(handle);
  }
  pendingIntervals.clear();
}

/**
 * Варианты сброса. `testAlreadyFailed` включает «тихий» режим: тест уже упал
 * (например, по таймауту и не успел снять свои таймеры/подписки), поэтому
 * остатки очищаются, но новая ошибка «Гигиена теста не выполнена» не
 * бросается — иначе она стала бы второй ошибкой и скрыла исходную причину
 * (T-026: каскад «таймаут → ложная ошибка гигиены»).
 */
export interface ResetTestHygieneOptions {
  readonly testAlreadyFailed?: boolean | undefined;
  /** Исходная ошибка упавшего теста — попадает в stderr-отчёт, не в assert. */
  readonly primaryMessage?: string | undefined;
}

function reportAlreadyFailed(
  primaryMessage: string | undefined,
  failures: readonly string[],
): void {
  const cause =
    primaryMessage === undefined || primaryMessage === ""
      ? "тест уже упал"
      : `тест уже упал: ${primaryMessage}`;
  const leftovers = failures.map((failure) => `\n- ${failure}`).join("");
  try {
    process.stderr.write(
      `[гигиена] ${cause}; остатки очищены, вторичная ошибка не добавлена:${leftovers}\n`,
    );
  } catch {
    // Без stderr диагностика всё равно уже потеряна: не маскируем исходную ошибку.
  }
}

/**
 * Один макротакт после теста. Testing Library завершает `act` через
 * `setTimeout(0)`, jsdom — события `storage`; это не оставленные тестом
 * таймеры. После такта проверяются только те, что действительно остались.
 */
function drainMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    originalSetTimeout(resolve, 0);
  });
}

function abortOpenRequests(failures: string[]): void {
  if (openRequests.size === 0) {
    return;
  }
  failures.push(`осталось незавершённых XMLHttpRequest: ${openRequests.size}`);
  for (const request of [...openRequests]) {
    try {
      request.abort();
    } catch {
      // Обрыв уже закрытого запроса не должен маскировать исходную ошибку.
    }
  }
  openRequests.clear();
}

function restoreGlobals(globals: GlobalsSnapshot, failures: string[]): void {
  restoreGlobal(
    "XMLHttpRequest",
    globalThis.XMLHttpRequest,
    globals.xmlHttpRequest,
    failures,
  );
  globalThis.XMLHttpRequest = globals.xmlHttpRequest;

  const currentMediaRecorder = (globalThis as { MediaRecorder?: typeof MediaRecorder })
    .MediaRecorder;
  restoreGlobal("MediaRecorder", currentMediaRecorder, globals.mediaRecorder, failures);
  if (globals.mediaRecorder === undefined) {
    delete (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  } else {
    (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder =
      globals.mediaRecorder;
  }

  restoreGlobal("fetch", globalThis.fetch, globals.fetch, failures);
  globalThis.fetch = globals.fetch;
}

function resetDocumentState(): void {
  if (typeof document === "undefined") {
    return;
  }
  delete document.documentElement.dataset["lamp"];
  delete document.documentElement.dataset["theme"];
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", "#1E1915");
  document.body.replaceChildren();
  try {
    globalThis.sessionStorage?.clear();
  } catch {
    // Недоступное хранилище (тест с исключением) не должно валить гигиену.
  }
}

/** Вызывается из `afterEach` после `cleanup()`: чистит остатки и падает. */
export async function resetTestHygiene(
  options: ResetTestHygieneOptions = {},
): Promise<void> {
  const failures: string[] = [];

  // Кэш и таймеры gcTime/staleTime снимаются до проверки таймеров.
  resetAppQueryClients();

  // `vi.isFakeTimers()` сам планирует таймер, поэтому подмену определяем по
  // глобальному `setTimeout`: с фейковыми часами он уже не наша обёртка.
  // Если тест сам вернул реальные часы, счётчик взят из обёртки
  // `vi.useRealTimers` — проверка идёт до пользовательского `afterEach`.
  const fakeTimersStillActive = globalThis.setTimeout !== trackedSetTimeout;
  const pendingFakeTimers = Math.max(
    fakeTimersSeenBeforeReset,
    fakeTimersStillActive ? vi.getTimerCount() : 0,
  );
  fakeTimersSeenBeforeReset = 0;
  if (fakeTimersStillActive) {
    originalUseRealTimers();
  }
  if (pendingFakeTimers > 0) {
    failures.push(`осталось фейковых таймеров: ${pendingFakeTimers}`);
  }

  await drainMacrotask();
  clearPendingTimers(failures);
  abortOpenRequests(failures);
  if (baseline) {
    restoreGlobals(baseline, failures);
  }
  resetDocumentState();

  if (consoleErrors.length > 0) {
    failures.push(`console.error: ${consoleErrors.splice(0).join(" | ")}`);
  }

  if (failures.length > 0) {
    // Тест уже упал: сообщаем об остатках в stderr и не подменяем исходную
    // ошибку второй (T-026). Гейт остаётся строгим для зелёных тестов.
    if (options.testAlreadyFailed === true) {
      reportAlreadyFailed(options.primaryMessage, failures);
      return;
    }
    throw new Error(`Гигиена теста не выполнена:\n- ${failures.join("\n- ")}`);
  }
}

/** Для проверки самой гигиены: активные счётчики без очистки. */
export function hygieneCounters(): {
  timeouts: number;
  intervals: number;
  openRequests: number;
} {
  return {
    timeouts: leakedTimers(pendingTimeouts).length,
    intervals: leakedTimers(pendingIntervals).length,
    openRequests: openRequests.size,
  };
}
