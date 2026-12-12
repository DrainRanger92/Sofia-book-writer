/**
 * Заголовки безопасности для всех ответов сервера (specs/003-tma/plan.md §4.5).
 *
 * CSP разрешает только свои ресурсы и Telegram WebApp SDK; `frame-ancestors`
 * открывает встраивание в WebView Telegram. Отдельного nginx для UI нет, поэтому
 * заголовки выставляет сам `node:http`-сервер.
 */

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org";

/** Постоянные заголовки безопасности; применяются до маршрутизации. */
export function setSecurityHeaders(response: { setHeader(name: string, value: string): void }): void {
  response.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("permissions-policy", "microphone=(self)");
}
