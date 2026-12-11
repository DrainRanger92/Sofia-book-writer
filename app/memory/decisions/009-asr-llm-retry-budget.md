# ADR-009: ASR/LLM — один повтор по остатку p95, таймаут без повтора, Groq только при ключе

- Статус: принято
- Дата: 2026-12-11
- Источник: `specs/002-mvp/plan.md` §5.2/§7, T-007, T-008, ревью №2 цикла 5

## Контекст

Диктовка должна укладываться в p95 60 с на free tier Gemini, где возможны 429,
5xx и таймауты; схема Gemini Transcribe 1 (`interactions`) может отличаться от
документации. Нужен предсказуемый ASR для русского аудио и fallback, а также LLM
для форматирования и плана правки, причём невалидный ответ модели не должен
менять рукопись. Внешние вызовы обязаны тестироваться без сети и ключей.

## Решение

- **Порты и адаптеры.** `AsrPort.transcribe({ data, mimeType, durationSec })` →
  `{ text, model }`; `LlmPort.formatTranscript(rawText)` → русский текст и
  `LlmPort.planEdit({ instruction, chapterText })` → `EditPlan`. Сценарии и
  сервисы не импортируют `fetch`/grammY; адаптеры принимают `fetch` извне.
- **Один общий HTTP-слой.** `adapters/http.ts` (`asr-http.ts` как тонкий слой)
  делает `fetch` с жёстким таймаутом, классифицирует ответ на `retryable`
  (429/5xx), `fatal` (4xx, сеть, невалидный JSON) и `timeout`.
- **Повтор только по остатку p95.** Повтор 429/5xx — один, с jitter, и только
  если `elapsed + delay + timeout ≤ p95 (60 с)`; 4xx авторизации/валидации,
  сетевые ошибки и таймаут не повторяются. Таймаут ASR сразу уходит в fallback.
- **Fallback Groq только при `GROQ_API_KEY`.** `whisper-large-v3-turbo` получает
  multipart-файл, `language: ru`, ключ в `Authorization`; без ключа fallback
  выключен, автор получает русское сообщение. Если оба провайдера недоступны —
  `TranscriptionError`, глава не меняется, аудио остаётся до TTL.
- **Ключи только в заголовках.** Gemini — `x-goog-api-key`, Groq — `Bearer`;
  ключи, аудио, текст рукописи, расшифровка и инструкция не попадают в логи.
  В логах — провайдер, модель, статус, длительность, размер, время.
- **LLM валидирует ответ, приложение считает производные.** `planEdit` требует
  `responseMimeType: application/json` и `responseSchema`; ответ проверяется
  `zod`, `previewText` и `baseHash` (SHA-256 главы) считает приложение, а не
  модель. Пустой/невалидный/неприменимый план — `PlanningError`, правка не
  создаётся.

## Последствия

- Адаптеры детерминированно тестируются на фейковом `fetch`: успех, повтор,
  отказ от повтора по бюджету, таймаут, fallback, отказ обоих провайдеров,
  приватность логов (`test/asr-adapter.test.ts`, `test/llm-adapter.test.ts`).
- Бюджет p95 делится между Gemini и Groq, но fallback не проверяет остаток
  бюджета: Gemini 40 с + Groq 40 с могут превысить 60 с. Это известное
  отклонение (факт 011, цикл 5, п. 7) — кандидат на доработку в T-016 (отчёт
  p95) или отдельную задачу.
- Переход `interactions` → `models/{model}:generateContent` при несовместимой
  схеме не реализован; если Gemini изменит контракт, правится только адаптер,
  сценарии и порты не меняются.
- Retry/p95/`attemptFields` продублированы в ASR и LLM; при добавлении третьего
  провайдера дублирование станет долгом (факт 011, цикл 5, п. 8).
- T-010 использует `LlmPort.planEdit` и типы `EditPlan`, не зная о Gemini.

## Как перепроверить

`app/src/ports/asr.ts`, `app/src/ports/llm.ts`, `app/src/adapters/asr.ts`,
`app/src/adapters/llm.ts`, `app/src/adapters/http.ts`,
`app/src/adapters/gemini/{asr,llm,prompts}.ts`, `app/src/adapters/groq/asr.ts`.
Сессии цикла 5: `session-540e5d14…` (T-007), `session-07f77880…` (T-008),
`session-39dec6e0…` (T-009), `session-2bd5b75a…` (фикс).
