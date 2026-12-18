import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTestHygiene } from "../test/hygiene";
import {
  applyLampMode,
  DEFAULT_LAMP_MODE,
  LAMP_ATTRIBUTE,
  LAMP_STORAGE_KEY,
  readStoredLampMode,
  resolveLampMode,
  writeStoredLampMode,
  type LampMode,
} from "./lamp";

function setThemeColorMeta(): Element {
  document.head.innerHTML = '<meta name="theme-color" content="#f6f5f2" />';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    throw new Error("Не создан meta[name=theme-color]");
  }
  return meta;
}

describe("lamp.ts: константы и режим по умолчанию", () => {
  beforeEach(() => {
    sessionStorage.clear();
    document.documentElement.removeAttribute(LAMP_ATTRIBUTE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("экспортирует константы режима, ключа хранения и атрибута", () => {
    expect(DEFAULT_LAMP_MODE).toBe("evening");
    expect(LAMP_STORAGE_KEY).toBe("sofia.lamp.mode");
    expect(LAMP_ATTRIBUTE).toBe("data-lamp");
  });

  it("без сохранённого значения возвращает null и режим evening", () => {
    expect(readStoredLampMode()).toBeNull();
    expect(resolveLampMode()).toBe("evening");
  });

  it("читает и записывает валидный режим в sessionStorage", () => {
    expect(writeStoredLampMode("daylight")).toBe(true);
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBe("daylight");
    expect(readStoredLampMode()).toBe("daylight");
    expect(resolveLampMode()).toBe("daylight");

    expect(writeStoredLampMode("evening")).toBe(true);
    expect(readStoredLampMode()).toBe("evening");
    expect(resolveLampMode()).toBe("evening");
  });

  it("игнорирует невалидное сохранённое значение и даёт evening", () => {
    sessionStorage.setItem(LAMP_STORAGE_KEY, "day");
    expect(readStoredLampMode()).toBeNull();
    expect(resolveLampMode()).toBe("evening");
  });

  it("не записывает невалидный режим", () => {
    expect(writeStoredLampMode("day" as LampMode)).toBe(false);
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBeNull();
  });
});

describe("lamp.ts: безопасная работа с sessionStorage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("перехватывает исключение getItem и возвращает null/evening", () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage denied");
      });
    try {
      expect(readStoredLampMode()).toBeNull();
      expect(resolveLampMode()).toBe("evening");
    } finally {
      getItem.mockRestore();
    }
  });

  it("перехватывает исключение setItem и возвращает false", () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage denied");
      });
    try {
      expect(writeStoredLampMode("daylight")).toBe(false);
    } finally {
      setItem.mockRestore();
    }
  });

  it("перехватывает исключение при самом обращении к sessionStorage", () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "sessionStorage",
    );
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    try {
      expect(readStoredLampMode()).toBeNull();
      expect(writeStoredLampMode("daylight")).toBe(false);
      expect(resolveLampMode()).toBe("evening");
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "sessionStorage", descriptor);
      } else {
        delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
      }
    }
  });
});

describe("lamp.ts: применение режима", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute(LAMP_ATTRIBUTE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("выставляет data-lamp и theme-color для evening и daylight", () => {
    const meta = setThemeColorMeta();

    applyLampMode("evening");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("evening");
    expect(meta).toHaveAttribute("content", "#1E1915");

    applyLampMode("daylight");
    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
    expect(meta).toHaveAttribute("content", "#F7F3EB");
  });

  it("работает с переданным документом и создаёт theme-color при отсутствии", () => {
    const doc = document.implementation.createHTMLDocument("lamp");
    applyLampMode("daylight", doc);

    expect(doc.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBe("daylight");
    const meta = doc.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute("content")).toBe("#F7F3EB");
  });

  it("не делает сетевых запросов при чтении, записи и применении режима", () => {
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, "open");
    try {
      sessionStorage.clear();
      readStoredLampMode();
      writeStoredLampMode("daylight");
      resolveLampMode();
      applyLampMode("daylight");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrOpen).not.toHaveBeenCalled();
    } finally {
      xhrOpen.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  it("hygiene очищает data-lamp, theme-color и sessionStorage", async () => {
    const meta = setThemeColorMeta();
    applyLampMode("daylight");
    sessionStorage.setItem(LAMP_STORAGE_KEY, "daylight");

    await resetTestHygiene();

    expect(document.documentElement.getAttribute(LAMP_ATTRIBUTE)).toBeNull();
    expect(document.documentElement.dataset["lamp"]).toBeUndefined();
    expect(meta).toHaveAttribute("content", "#1E1915");
    expect(sessionStorage.getItem(LAMP_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });
});
