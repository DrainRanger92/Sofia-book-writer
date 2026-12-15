# ADR-048: ASR по умолчанию — только Groq без резерва Gemini; Gemini остаётся по явному `ASR_PROVIDER=gemini`

**Статус:** принято (цикл 005-phone-stand, T-001, 15.12.2026).

## Контекст

Для стенда на Linux-телефоне (заявка D-001) ASR переводится на Groq как
единственный основной провайдер: прежний путь по умолчанию (Gemini Transcribe 1
с fallback Groq, ADR-009) не должен вызываться ни при успехе, ни при ошибке, ни
при отсутствии ключа. При этом адаптер `src/adapters/gemini/asr.ts` и прежнее
поведение нужны для явной совместимости (`ASR_PROVIDER=gemini`), а поведение
квоты Gemini (T-034/T-035, ADR-045) в новой конфигурации не требуется. Внешние
вызовы должны проверяться офлайн, на фейковом `fetch`, без сети и ключей.

## Решение

1. **Выбор провайдера только явным env.** `ASR_PROVIDER` пустой или `groq` —
   Groq-only путь: `POST https://api.groq.com/openai/v1/audio/transcriptions`,
   multipart `file`/`model=whisper-large-v3-turbo`/`language=ru`/
   `response_format=json`, `Authorization: Bearer <GROQ_API_KEY>`; Gemini не
   создаётся и не вызывается ни при каком исходе. Присутствие `GROQ_API_KEY`
   само по себе провайдера не переключает; при `groq`/пустом значении
   `GEMINI_API_KEY` не требуется.
2. **Явный legacy-режим.** `ASR_PROVIDER=gemini` сохраняет прежний Gemini-путь
   (формы `interactions`/`generateContent`, один повтор на 429/5xx, прежний
   fallback Groq); `ASR_PROVIDER` валидируется `zod` (`groq|gemini`), в
   `CONFIG_ENV_KEYS`, `.env.example` и README.
3. **Повторы и ошибки Groq.** 429/5xx — не больше одного повтора с jitter и
   только при остатке `ASR_P95_BUDGET_MS`; 4xx (включая 403), таймаут, сетевая
   ошибка, пустой/невалидный JSON и отсутствие `GROQ_API_KEY` не повторяются и
   дают `TranscriptionError("providers-unavailable")` с общим сообщением без
   аудио, текста, ключа и URL с учётными данными. HTTP-контракт прежний:
   `502 asr_failed`, глава не меняется; без ключа сетевых вызовов нет.
4. **Приватность и наблюдаемость.** Логи: `provider`, `model`, `status`,
   `durationSec`, `sizeBytes`, `elapsedMs`, `httpStatus`/`reason` (у таймаута —
   `reason: "timeout"`), без аудио, расшифровки, ключа и `Authorization`;
   `describeConfig` показывает `asrProvider` и `set`/`unset` ключей без
   значений. `src/index.ts` по-прежнему создаёт один экземпляр адаптера и
   передаёт его боту и HTTP API.
5. **Тесты — единственное доказательство поведения.** Офлайн-тесты с фейковым
   `fetch` покрывают успех/multipart/`ru`, 400/401/403, 429/500/503 с повтором и
   без бюджета, таймаут, сетевую ошибку, пустой/невалидный JSON, отсутствие
   ключа, явный `gemini`, отсутствие вызовов Gemini по умолчанию и приватность
   логов.

## Последствия

- T-001 закрыта: 7 файлов `app/` / +747/−191 (тесты +419 строк, 53 теста в
  `asr-adapter.test.ts`), dev 3,14M + ревью 0,84M = **3,98M до LEARN**
  (`APPROVE` с первого раунда; факты `094`–`095`).
- По умолчанию Gemini не вызывается и `GEMINI_API_KEY` не нужен; откат на Gemini
  — только явным `ASR_PROVIDER=gemini`, старый адаптер остаётся в коде.
- Дубль запроса Groq между основным путём и fallback явного Gemini-режима
  принят осознанно (fallback без повторов сохраняет прежнее поведение);
  предусловие `retriesUsed < GROQ_MAX_RETRIES_PER_OPERATION` избыточно, но
  безвредно.
- T-002 (LLM opencode-go) должен повторить тот же рисунок: явный
  `LLM_PROVIDER`, старый Gemini-адаптер только по явному выбору, отсутствие
  ключа — `502` без сетевых вызовов; общий шаблон «переключение провайдера по
  умолчанию» закрепить в скиле после второго применения.
- `ADR-009` остаётся историческим для Gemini-пути и явного `gemini`; описание
  основного ASR-провайдера заменено этим решением.

- T-002 (LLM opencode-go) реализовал тот же рисунок для LLM: пустой
  `LLM_PROVIDER`/`opencode-go` создаёт только `adapters/opencode/llm.ts` (обе
  операции `LlmPort` — `formatTranscript` и `planEdit`), промпты и
  `EDIT_PLAN_RESPONSE_SCHEMA` вынесены в провайдер-нейтральный
  `adapters/llm-prompts.ts`, явный `LLM_PROVIDER=gemini` сохраняет прежний путь
  с квотой; 13 файлов `app/` / +1 654/−162, dev 5,96M + ревью 1,50M = **7,46M
  до LEARN** (`APPROVE` + 5 неблокирующих; факты `096`–`097`, скил
  `provider-switch`). Долги — дубль ~180 строк ретрая/парсинга с `adapters/llm.ts`
  и мёртвый реэкспорт `gemini/prompts.ts`.

**Связанные:** ADR-009, ADR-045, ADR-047; факты `094`–`097`; скилы
`cycle-cost-audit`, `provider-switch`.
