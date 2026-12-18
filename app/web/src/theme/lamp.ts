/**
 * Ручной режим лампы TMA (specs/009-tma-prototype-redesign/plan.md §2, T-007).
 *
 * Чистый слой без React, сети и импортов API/экранов:
 * - режим хранится локально для сессии в `sessionStorage` под ключом
 *   `sofia.lamp.mode`, значение по умолчанию — `evening`;
 * - любое обращение к `sessionStorage` обёрнуто в `try/catch`: при
 *   недоступном хранилище чтение даёт `null`, запись — `false`;
 * - `applyLampMode` выставляет `data-lamp` на `<html>` и синхронизирует
 *   `meta[name="theme-color"]` с фоном выбранной палитры.
 */

export type LampMode = "evening" | "daylight";

export const DEFAULT_LAMP_MODE: LampMode = "evening";
export const LAMP_STORAGE_KEY = "sofia.lamp.mode";
export const LAMP_ATTRIBUTE = "data-lamp";

const LAMP_THEME_COLORS: Readonly<Record<LampMode, string>> = {
  evening: "#1E1915",
  daylight: "#F7F3EB",
};

export function isLampMode(value: unknown): value is LampMode {
  return value === "evening" || value === "daylight";
}

function getSessionStorage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage === "undefined"
      ? null
      : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Читает сохранённый режим. Невалидное значение, отсутствие ключа и любая
 * ошибка хранилища дают `null`.
 */
export function readStoredLampMode(): LampMode | null {
  try {
    const value = getSessionStorage()?.getItem(LAMP_STORAGE_KEY) ?? null;
    return isLampMode(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Записывает режим в `sessionStorage`. Возвращает `true` только при успешной
 * записи; любая ошибка хранилища или невалидный режим — `false`.
 */
export function writeStoredLampMode(mode: LampMode): boolean {
  if (!isLampMode(mode)) {
    return false;
  }
  try {
    const storage = getSessionStorage();
    if (!storage) {
      return false;
    }
    storage.setItem(LAMP_STORAGE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

/** Валидное сохранённое значение, иначе режим по умолчанию `evening`. */
export function resolveLampMode(): LampMode {
  return readStoredLampMode() ?? DEFAULT_LAMP_MODE;
}

/**
 * Применяет режим к документу: атрибут `data-lamp` на `<html>` и
 * `meta[name="theme-color"]` цветом фона палитры.
 */
export function applyLampMode(mode: LampMode, doc?: Document): void {
  if (!isLampMode(mode)) {
    return;
  }
  const target = doc ?? (typeof document === "undefined" ? undefined : document);
  if (!target) {
    return;
  }
  const root = target.documentElement;
  if (root) {
    root.setAttribute(LAMP_ATTRIBUTE, mode);
  }
  const color = LAMP_THEME_COLORS[mode];
  const existing = target.querySelector('meta[name="theme-color"]');
  if (existing) {
    existing.setAttribute("content", color);
    return;
  }
  if (typeof target.createElement !== "function") {
    return;
  }
  const meta = target.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.setAttribute("content", color);
  target.head?.appendChild(meta);
}
