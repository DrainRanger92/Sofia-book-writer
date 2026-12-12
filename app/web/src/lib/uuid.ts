/** UUID в URL: id из маршрута проверяется до запроса к API. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

const HEX = "0123456789abcdef";

/**
 * Новый UUID v4 для заголовка `Idempotency-Key` (specs/003-tma/plan.md §4.4).
 *
 * Один ключ на одну логическую попытку создать книгу: повтор после сетевой
 * ошибки с тем же ключом возвращает сохранённый ответ и не создаёт вторую
 * книгу. `crypto.randomUUID` есть в HTTPS-WebView; запасной путь через
 * `getRandomValues` нужен для старых WebView и тестовой среды.
 */
export function newIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === "function") {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  // Версия 4 и вариант RFC 4122: сервер принимает ключ как UUID.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => {
    const high = HEX[(byte >> 4) & 0x0f] ?? "0";
    const low = HEX[byte & 0x0f] ?? "0";
    return `${high}${low}`;
  }).join("");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}
