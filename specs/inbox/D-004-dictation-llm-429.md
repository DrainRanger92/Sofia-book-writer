---
id: D-004
title: Диктовки в TMA 14.12.2026 — журнал попыток и ответов Gemini
status: draft
kind: task
---

## Описание

Наблюдение собрано 14.12.2026 в интервале 02:09–02:20 UTC на локальном стенде
мака: `HEAD 70b1d89`, контейнеры `sofia-app-local`, `sofia-pg-local`,
`sofia-tunnel`, TMA открыт из Telegram по
`https://updates-traveling-previous-yearly.trycloudflare.com`.

### Состояние приложения до попыток

- `02:09:28` — `POST /api/books` → 201, `GET /api/books` → 200; создана книга
  «Тестовая книга».
- `02:09:41` — `POST /api/books/:bookId/chapters` → 201; создана «Глава 1».
- `02:09:52` — `GET /api/dictation/pending` → 200,
  `POST /api/chapters/:chapterId/activate` → 200, `GET /api/session` → 200.
- `02:18:21–02:18:29` — повторно `GET /api/books`,
  `GET /api/books/:bookId/chapters`, `GET /api/chapters/:chapterId`,
  `GET /api/dictation/pending`, `GET /api/session`,
  `POST /api/chapters/:chapterId/activate` → 200.
- `02:18:56` — `GET /api/books` → 200.

### Конфигурация запущенного контейнера

`geminiAsrModel: gemini-transcribe-1`, `geminiLlmModel: gemini-4-hydrogen`,
`asrTimeoutMs: 40000`, `llmTimeoutMs: 12000`, `groqApiKey: unset`,
`nodeEnv: development`, `tmaAuthMaxAgeSec: 86400`,
`audioDir: /data/audio`, `exportDir: /data/exports`. Значения ключей и токенов
в журнале замаскированы (`set`/`unset`).

### Пять попыток диктовки через TMA

| Время (UTC) | Аудио | ASR | LLM `format` | Результат |
| --- | --- | --- | --- | --- |
| 02:10:21.858 | 22 с, 138491 B, `audio/webm`, загрузка 134 мс | 02:10:26.060, `ok`, `interactions`, 4199 мс | 02:10:26.385 повтор, `httpStatus 429`, `inputChars 189`, задержка 443 мс; 02:10:26.942 `httpStatus 429`, `status retryable`, 882 мс | 02:10:26.948 `status llm-error`, `reason PlanningError`, `asrMs 4199`, `llmMs 883`, `totalMs 5093`; 02:10:26.951 `POST /api/dictation/audio` → 502 за 5280 мс |
| 02:10:32.417 | 22 с, 138491 B, загрузка 239 мс | 02:10:35.705, `ok`, `interactions`, 3287 мс | 02:10:35.813 повтор, `httpStatus 429`, `inputChars 189`, задержка 374 мс; 02:10:36.308 `httpStatus 429`, 602 мс | 02:10:36.315 `llm-error`, `PlanningError`; 02:10:36.319 `POST /api/dictation/audio` → 502 за 4155 мс |
| 02:10:47.689 | 22 с, 138491 B, загрузка 3 мс | 02:10:51.679, `ok`, `interactions`, 3989 мс | 02:10:52.021 повтор, `httpStatus 429`, `inputChars 189`, задержка 294 мс; 02:10:52.416 `httpStatus 429`, 737 мс | 02:10:52.427 `llm-error`, `PlanningError`; 02:10:52.430 `POST /api/dictation/audio` → 502 за 4771 мс |
| 02:18:42.940 | 10 с, 29938 B, `audio/webm`, загрузка 1 мс | 02:18:45.946, `ok`, `interactions`, 3005 мс | 02:18:46.077 повтор, `httpStatus 429`, `inputChars 63`, задержка 460 мс; 02:18:46.671 `httpStatus 429`, 724 мс | 02:18:46.680 `llm-error`, `PlanningError`; 02:18:46.683 `POST /api/dictation/audio` → 502 за 3772 мс |
| 02:18:49.472 | 10 с, 29938 B, загрузка 1 мс | 02:18:52.327, `ok`, `interactions`, 2854 мс | 02:18:52.448 повтор, `httpStatus 429`, `inputChars 63`, задержка 435 мс; 02:18:53.015 `httpStatus 429`, 688 мс | 02:18:53.020 `llm-error`, `PlanningError`; 02:18:53.022 `POST /api/dictation/audio` → 502 за 3565 мс |

Все пять загрузок записаны как `загрузка TMA сохранена`, `status: saved`.
Все пять расшифровок получены с `provider: gemini`, `model:
gemini-transcribe-1`, `status: ok`, `form: interactions`. Все пять вызовов
форматирования на `gemini-4-hydrogen` имеют `httpStatus: 429` и на первой
попытке, и после одного повтора. Все пять ответов
`POST /api/dictation/audio` — 502.

### Состояние данных после попыток

`dictation_runs`: 5 строк со `status: llm-error`, других статусов нет.
`audio_files`: 5 записей. Текст «Главы 1»: 0 символов.

### Прямые запросы к провайдеру

Около 02:12–02:14 UTC два прямых запроса к
`POST https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent`
с тем же ключом (обычное тело и тело в форме адаптера с `systemInstruction` и
`generationConfig`) возвращали HTTP 200.

- `02:20:26` — два прямых запроса к тому же эндпоинту: HTTP 429.
- `02:20:38` — прямой запрос: HTTP 429, `status: RESOURCE_EXHAUSTED`.
  Сообщение провайдера полностью:

> You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit.
> \* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen, description: Generate content requests per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.
> Please retry in 5h39m20.993318851s.

### Журнал приложения (строки для пяти попыток)

```json
{"level":"info","time":"2026-12-14T02:10:21.858Z","message":"загрузка TMA сохранена","status":"saved","durationSec":22,"sizeBytes":138491,"mimeType":"audio/webm","uploadMs":134}
{"level":"info","time":"2026-12-14T02:10:26.060Z","message":"ASR: расшифровка получена","provider":"gemini","model":"gemini-transcribe-1","status":"ok","durationSec":22,"sizeBytes":138491,"elapsedMs":4199,"form":"interactions"}
{"level":"warn","time":"2026-12-14T02:10:26.385Z","message":"LLM: временная ошибка Gemini, один повтор","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retry","inputChars":189,"elapsedMs":325,"httpStatus":429,"delayMs":443}
{"level":"error","time":"2026-12-14T02:10:26.942Z","message":"LLM: Gemini не дал ответ","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retryable","inputChars":189,"elapsedMs":882,"httpStatus":429}
{"level":"warn","time":"2026-12-14T02:10:26.948Z","message":"диктовка: форматирование не удалось","status":"llm-error","reason":"PlanningError","downloadMs":134,"asrMs":4199,"llmMs":883,"totalMs":5093}
{"level":"info","time":"2026-12-14T02:10:26.951Z","message":"http-запрос","method":"POST","route":"/api/dictation/audio","status":502,"durationMs":5280.2}
{"level":"info","time":"2026-12-14T02:10:32.417Z","message":"загрузка TMA сохранена","status":"saved","durationSec":22,"sizeBytes":138491,"mimeType":"audio/webm","uploadMs":239}
{"level":"info","time":"2026-12-14T02:10:35.705Z","message":"ASR: расшифровка получена","provider":"gemini","model":"gemini-transcribe-1","status":"ok","durationSec":22,"sizeBytes":138491,"elapsedMs":3287,"form":"interactions"}
{"level":"warn","time":"2026-12-14T02:10:35.813Z","message":"LLM: временная ошибка Gemini, один повтор","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retry","inputChars":189,"elapsedMs":107,"httpStatus":429,"delayMs":374}
{"level":"error","time":"2026-12-14T02:10:36.308Z","message":"LLM: Gemini не дал ответ","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retryable","inputChars":189,"elapsedMs":602,"httpStatus":429}
{"level":"warn","time":"2026-12-14T02:10:36.315Z","message":"диктовка: форматирование не удалось","status":"llm-error","reason":"PlanningError","downloadMs":239,"asrMs":3288,"llmMs":603,"totalMs":3896}
{"level":"info","time":"2026-12-14T02:10:36.319Z","message":"http-запрос","method":"POST","route":"/api/dictation/audio","status":502,"durationMs":4155.2}
{"level":"info","time":"2026-12-14T02:10:47.689Z","message":"загрузка TMA сохранена","status":"saved","durationSec":22,"sizeBytes":138491,"mimeType":"audio/webm","uploadMs":3}
{"level":"info","time":"2026-12-14T02:10:51.679Z","message":"ASR: расшифровка получена","provider":"gemini","model":"gemini-transcribe-1","status":"ok","durationSec":22,"sizeBytes":138491,"elapsedMs":3989,"form":"interactions"}
{"level":"warn","time":"2026-12-14T02:10:52.021Z","message":"LLM: временная ошибка Gemini, один повтор","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retry","inputChars":189,"elapsedMs":342,"httpStatus":429,"delayMs":294}
{"level":"error","time":"2026-12-14T02:10:52.416Z","message":"LLM: Gemini не дал ответ","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retryable","inputChars":189,"elapsedMs":737,"httpStatus":429}
{"level":"warn","time":"2026-12-14T02:10:52.427Z","message":"диктовка: форматирование не удалось","status":"llm-error","reason":"PlanningError","downloadMs":3,"asrMs":3989,"llmMs":739,"totalMs":4732}
{"level":"info","time":"2026-12-14T02:10:52.430Z","message":"http-запрос","method":"POST","route":"/api/dictation/audio","status":502,"durationMs":4771.4}
{"level":"info","time":"2026-12-14T02:18:42.940Z","message":"загрузка TMA сохранена","status":"saved","durationSec":10,"sizeBytes":29938,"mimeType":"audio/webm","uploadMs":1}
{"level":"info","time":"2026-12-14T02:18:45.946Z","message":"ASR: расшифровка получена","provider":"gemini","model":"gemini-transcribe-1","status":"ok","durationSec":10,"sizeBytes":29938,"elapsedMs":3005,"form":"interactions"}
{"level":"warn","time":"2026-12-14T02:18:46.077Z","message":"LLM: временная ошибка Gemini, один повтор","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retry","inputChars":63,"elapsedMs":130,"httpStatus":429,"delayMs":460}
{"level":"error","time":"2026-12-14T02:18:46.671Z","message":"LLM: Gemini не дал ответ","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retryable","inputChars":63,"elapsedMs":724,"httpStatus":429}
{"level":"warn","time":"2026-12-14T02:18:46.680Z","message":"диктовка: форматирование не удалось","status":"llm-error","reason":"PlanningError","downloadMs":1,"asrMs":3006,"llmMs":725,"totalMs":3735}
{"level":"info","time":"2026-12-14T02:18:46.683Z","message":"http-запрос","method":"POST","route":"/api/dictation/audio","status":502,"durationMs":3772}
{"level":"info","time":"2026-12-14T02:18:49.472Z","message":"загрузка TMA сохранена","status":"saved","durationSec":10,"sizeBytes":29938,"mimeType":"audio/webm","uploadMs":1}
{"level":"info","time":"2026-12-14T02:18:52.327Z","message":"ASR: расшифровка получена","provider":"gemini","model":"gemini-transcribe-1","status":"ok","durationSec":10,"sizeBytes":29938,"elapsedMs":2854,"form":"interactions"}
{"level":"warn","time":"2026-12-14T02:18:52.448Z","message":"LLM: временная ошибка Gemini, один повтор","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retry","inputChars":63,"elapsedMs":121,"httpStatus":429,"delayMs":435}
{"level":"error","time":"2026-12-14T02:18:53.015Z","message":"LLM: Gemini не дал ответ","provider":"gemini","model":"gemini-4-hydrogen","operation":"format","status":"retryable","inputChars":63,"elapsedMs":688,"httpStatus":429}
{"level":"warn","time":"2026-12-14T02:18:53.020Z","message":"диктовка: форматирование не удалось","status":"llm-error","reason":"PlanningError","downloadMs":1,"asrMs":2854,"llmMs":688,"totalMs":3545}
{"level":"info","time":"2026-12-14T02:18:53.022Z","message":"http-запрос","method":"POST","route":"/api/dictation/audio","status":502,"durationMs":3564.9}
```

Полный набор сырых данных — конфигурация контейнера, журнал приложения с 02:06,
состояние БД и результаты прямых проб — в
`specs/inbox/evidence/2026-12-14-tma-dictation-429.log`. Секретов и `initData`
в обоих файлах нет.

### Решение по исходу 429 (intake)

Расшифровка при исчерпанной дневной квоте LLM не теряется. Если активная глава
есть и свободна — сырой текст дописывается в неё сразу, без форматирования;
если главы нет или она занята — текст сохраняется в `pending_dictations` с
обычным TTL и применяется как отложенный. Детали HTTP-ответа, статуса
`dictation_runs` и сообщения автору — на усмотрение команды.

## Проверки после сброса квоты

Оператор повторит после сброса (~08:00 UTC) и приложит evidence:

- состояние метрики `generate_content_free_tier_requests`;
- статусы `dictation_runs` при следующих попытках: пока квота исчерпана —
  `llm-error`, после сброса ожидается `ok`.

### Предложение автора (intake)

Автор уточнил: локальная модель нужна только для ручных прогонов на стенде.
Схема — локальный Whisper для ASR и форматирование через `opencode-go` (Hy4):
после расшифровки «любая LLM может форматнуть». Ограничения проекта:

- Whisper даёт пунктуацию и регистр, но абзацы и планы правок не строит; для
  стенда это приемлемо, если форматирование делает LLM.
- LLM-адаптер приложения Gemini-специфичный (`systemInstruction`,
  `generationConfig`, `candidates`), а `opencode-go` — OpenAI-совместимый
  (`https://opencode.ai/inference/go/openai/v1`, ключ `OPENCODE_GO_API_KEY`,
  заголовок `x-opencode-session`); нужен новый адаптер и env, одного ключа
  недостаточно.
- Эндпоинт Groq-ASR зашит в `adapters/groq/asr.ts`; локальному Whisper нужен
  настраиваемый base URL или отдельный адаптер.
- `OPENCODE_GO_API_KEY` — ключ подписки агентов, а не провайдера приложения:
  для стенда допустим только отдельным env, без попадания в прод-конфиг.
- `npm test` уже без сети и затрат (фейки за портами); стенд нужен для ручных
  прогонов TMA, а не для тестов.

Вынесено в отдельную заявку `D-005`: локальный стенд (Whisper + `opencode-go/hy4-flash`),
только для ручных прогонов, не для прода и не для `npm test`.

## Открытые вопросы

- [x] Что должен увидеть автор и где должен сохраниться текст, когда дневная квота Gemini на форматирование исчерпана (429 `RESOURCE_EXHAUSTED`, повтор бесполезен до ~08:00 UTC), — сейчас диктовка отвечает 502 `planning_failed`, расшифровка нигде не сохраняется, а глава остаётся пустой? — Вариант «а»: сохранить расшифровку в `pending_dictations` и применить без форматирования.
- [x] Локальный Whisper — это замена ASR (Gemini Transcribe 1) или локальная модель форматирования вместо `gemini-4-hydrogen`? — Если локальная модель может делать обе функции, рассмотреть её для тестов без затрат.
- [x] Локальная модель нужна для ручных прогонов на стенде (чтобы не тратить free tier), или как fallback в самом приложении для авторов? — Только для локальных прогонов на стенде: Whisper для ASR, `opencode-go` Hy4 для форматирования.
- [x] Локальный стенд оформляем отдельной заявкой, а в D-004 оставляем исход 429 (что видит автор и где сохраняется текст)? — Да, отдельной заявкой `D-005`; D-004 — только исход 429.
- [x] Точный id модели `Hy4` в `opencode-go`? — `opencode-go/hy4-flash`.
- [x] При исчерпанной квоте сырую расшифровку сразу дописывать в активную главу (pending — только когда главы нет или она занята), или всегда класть в `pending_dictations` и применять вручную? — На усмотрение команды: приоритет — удобство и отсутствие потери; принято решение выше: есть свободная активная глава — дописывать сразу, иначе — pending.
