# План — Telegram Mini App «Софии» (спека 003)

## 1. Цель и границы

Заменить интерфейс команд и inline-кнопок бота на Telegram Mini App: автор
открывает мини-приложение из бота и проходит шесть экранов — книги, главы,
глава, диктовка, предпросмотр правки, экспорт. TMA — новый канал поверх уже
работающего домена MVP (ADR-005, `specs/002-mvp/plan.md`), а не замена домена:
книги, главы, диктовка, правки, `/undo` и экспорт остаются теми же сервисами и
портами.

Входит: HTTP API с проверкой Telegram `initData`, React/TypeScript UI,
загрузка голоса из WebView, удаление команд и inline-кнопок бота, деплой бота,
API и статики на одном сервере с публичным HTTPS, тесты и документация.
Не входит: ручной редактор текста, нативные приложения Android/iOS, скачивание
экспортированных файлов из TMA, новые форматы экспорта, allowlist и роли,
удаление/переименование книг, удаление глав.

Приложение остаётся рабочим после каждого инкремента и каждой задачи: `npm test`,
`npm run lint` и `npm run build` зелёные, `/health` отвечает 200, бот при
наличии токена и базы продолжает принимать голосовые, сценарии MVP не
регрессируют. Пока TMA не покрывает все шесть экранов, старые команды бота не
удаляются — иначе автор останется без доступа к части функций. Удаление команд
— отдельная задача после того, как все экраны TMA готовы.

## 2. Зафиксированные решения

| Решение | Выбор | Почему |
| --- | --- | --- |
| Канал | TMA — основной UI; бот — вход и голосовой fallback | спека 003; домен и сценарии 002 не переписываются |
| Авторизация | проверка `initData` на каждом запросе, без cookie и серверных сессий | нет CSRF-состояния, нечего хранить и инвалидировать; `ownerId` только из проверенной подписи |
| Передача `initData` | заголовок `X-Telegram-Init-Data` | не попадает в URL, историю, referer и access-логи прокси |
| Срок `initData` | `auth_date` не старше `TMA_AUTH_MAX_AGE_SEC` (24 ч) и не из будущего | сессия TMA живёт долго; окно ограничено и настраивается |
| Origin | POST/PATCH/DELETE принимаются только с `Origin` = origin `TMA_PUBLIC_URL`; чужой — 403 | защита от подделки запроса вне WebView; GET допускает отсутствие `Origin` |
| HTTP-слой | встроенный `node:http` + собственный router и `zod`-контракты | нет новой серверной зависимости; health/API/статика в одном процессе и порту |
| Формат загрузки аудио | сырое тело с `Content-Type: audio/webm|audio/mp4|audio/ogg` и заголовком `X-Audio-Duration-Sec` | не нужен multipart-парсер; WebView отдаёт Blob напрямую; поток ограничен по размеру |
| UI | React 19 + TypeScript + Vite + React Router + TanStack Query, CSS-переменные без UI-кита | маленький бандл, полный контроль темы Telegram, экраны не зависят от Telegram |
| Telegram в UI | один адаптер `web/src/telegram/adapter.ts`; SDK-пакет не подключается | портируемость и тестируемость; остальной UI работает в браузере и будущей оболочке |
| Общие типы | `app/src/api/contracts.ts` — `zod`-схемы и выведенные типы, их используют API и UI | один контракт без дублирования DTO |
| Идемпотентность | заголовок `Idempotency-Key` (UUID) + таблица `api_requests` | двойное нажатие и повтор после обрыва не создают вторую книгу, фрагмент или файл |
| Статика | тот же сервер раздаёт `web/dist`; SPA-fallback на `index.html` | один сервер и один HTTPS-origin; не нужен отдельный nginx для UI |
| Деплой | Docker Compose: `app` + `postgres` + `caddy`; TLS и ACME — Caddy | один сервер, автоматический HTTPS, healthcheck, автоперезапуск |
| Домен | `TMA_PUBLIC_URL` = `https://<APP_DOMAIN>`; BotFather получает тот же URL | один источник адреса для кнопки бота и проверки Origin |
| Бот | остаются `/start` с кнопкой «Открыть TMA», меню-кнопка и приём голосовых; команд и inline-кнопок действий нет | требование US-1; голосовой fallback сохраняет доступ при проблемах WebView |
| Судьба `router.ts` | переписать в тонкий bot-router: `/start`, голос, служебные ответы; `keyboards.ts` и `callback-data.ts` удалить | бизнес-логика остаётся в сервисах, старые callbacks не меняют данные |

## 3. Стек, структура и слои

Новые зависимости: `react`, `react-dom`, `react-router-dom`,
`@tanstack/react-query`; dev — `vite`, `@vitejs/plugin-react`, `@types/react`,
`@types/react-dom`, `jsdom`, `@testing-library/react`,
`@testing-library/user-event`, `@testing-library/jest-dom`. Серверные
зависимости MVP (`grammY`, `pg`, `zod`, `docx`) не меняются. Всё фиксируется в
`app/package-lock.json`; нативные модули не добавляются.

Структура `app/` после инкремента:

```
app/
  package.json, package-lock.json, tsconfig.json, tsconfig.build.json
  vitest.config.ts              # projects: node (test/) и web (web/src/**/*.test.tsx)
  src/
    api/contracts.ts            # zod-схемы запросов/ответов, типы для API и UI
    http/
      server.ts                 # общий сервер: /health, /ready, /api/*, статика
      static.ts                 # web/dist, SPA-fallback, кэш и security headers
      api/
        router.ts               # таблица method+path → handler
        auth.ts                 # initData → AuthorProfile + проверки Origin
        body.ts                 # JSON и raw-аудио с лимитами, поток в temp-файл
        errors.ts               # доменные ошибки → HTTP-код и русский текст
        idempotency.ts          # резервирование ключа, replay, освобождение
        handlers/               # session, books, chapters, dictation, edits, export
    db/migrations/003_api_requests.sql
    db/repositories/api-requests.ts
    domain/audio-upload.ts      # IncomingAudioUpload, MIME, расширение, лимиты
    domain/edit-preview.ts      # затронутый фрагмент плана для экрана правки
    services/                   # существующие + handleAudioUpload/handleAudio
    adapters/telegram/          # bot-router texts, web_app кнопка, удалённые клавиатуры
  web/
    package entry: index.html, vite.config.ts, tsconfig.json
    src/
      main.tsx, App.tsx, routes.tsx
      telegram/adapter.ts       # единственное место с window.Telegram.WebApp
      telegram/context.tsx      # React-контекст адаптера
      api/client.ts             # fetch, initData, таймауты, ApiError
      api/upload.ts             # XHR-загрузка аудио с прогрессом и abort
      api/query.ts              # ключи и хуки TanStack Query
      lib/                      # форматирование, валидация, запись, ошибки
      screens/                  # books, chapters, chapter, dictation, edit, export
      components/               # Screen, Header, Button, Field, Card, states
      styles/tokens.css         # light/dark, safe-area, 44px, mobile-first
      test/                     # фейковый адаптер, фейковый API, e2e
  deploy/
    Dockerfile                  # multi-stage: build backend+web, runtime без devDeps
    docker-compose.yml          # app + db + caddy, volumes, healthcheck, restart
    Caddyfile                   # ACME TLS, reverse proxy, HSTS, лимит тела
    .env.example                # имена deploy-переменных без значений
    README.md                   # локальный HTTPS-туннель, деплой, TLS, откат
```

Правила слоёв (сохраняются и усиливаются):

- Домен и `services/` не импортируют `react`, `node:http`, grammY и Telegram
  WebApp SDK. HTTP-слой только аутентифицирует, валидирует вход и вызывает
  сервис с `ownerId` из проверенного `initData`.
- `src/index.ts` — единый composition root: репозитории, транзакции, ASR/LLM и
  сервисы создаются один раз и передаются и bot-router, и HTTP API. Отдельной
  сборки сервисов внутри `routerFactory` для TMA нет.
- Бот и TMA вызывают одни и те же сервисы (`books`, `chapters`, `dictation`,
  `edits`, `export`), а не дублируют сценарии.
- `web/src/telegram/adapter.ts` — единственный файл, читающий
  `window.Telegram.WebApp`; `api/client.ts` и экраны получают `initData`,
  тему и back-кнопку только через `TelegramContext`.
- Контракты API лежат в `src/api/contracts.ts`; UI импортирует оттуда только
  типы (`import type`) через alias `@contracts` и не тянет серверный код в
  бандл. Alias продублирован в `web/tsconfig.json` и `vite.config.ts`.

## 4. Авторизация, HTTP API и контракты

### 4.1 Проверка Telegram `initData`

1. Клиент отправляет `X-Telegram-Init-Data` с исходной строкой `initData`,
   полученной от Telegram. Максимальная длина — 8 КиБ; больше — 401.
2. Сервер разбирает строку как `URLSearchParams`, требует `hash` и `auth_date`,
   извлекает `user` и `query_id` (если есть).
3. `data_check_string` — все поля, кроме `hash` и `signature`, отсортированные
   по имени, в виде `key=value` через `\n`. `secret_key =
   HMAC_SHA256(key="WebAppData", message=bot_token)`, подпись —
   `HMAC_SHA256(key=secret_key, message=data_check_string)` в hex. Сравнение —
   `crypto.timingSafeEqual` без выхода по длине.
4. `auth_date` — целые секунды. Запрос отклоняется, если он старше
   `TMA_AUTH_MAX_AGE_SEC` или опережает сервер больше чем на 60 с.
5. `user.id` — единственный источник `telegram_id`; `user.first_name`,
   `username` обновляют профиль через `AuthorService.ensureAuthor`. Поля
   `ownerId`, `userId`, `telegramId` в теле, query и URL игнорируются.
6. Ошибка подписи, срока, отсутствие `user`, отсутствие `TELEGRAM_BOT_TOKEN` или
   `TMA_PUBLIC_URL` — `401` (или `503`, если TMA не сконфигурирована) с русским
   сообщением «Откройте мини-приложение из бота». `initData` не логируется, не
   попадает в ответы и не сохраняется.
7. Прямая ссылка без `initData` не проходит авторизацию: UI в этом случае
   показывает экран «Откройте из бота» и не делает запросов к данным.

Сессии и cookie не вводятся: каждый запрос проверяет подпись заново. Это
дёшево (HMAC) и исключает хранение токенов и CSRF-состояния. Повторное
открытие TMA не требует серверного логина.

### 4.2 Эндпоинты

Все пути — под `/api`, ответы — JSON UTF-8, `cache-control: no-store`.
Владелец всегда берётся из проверенного `initData`.

| Метод и путь | Запрос | Ответ | Идемпотентность |
| --- | --- | --- | --- |
| `GET /api/session` | — | автор, активные книга/глава, `botUsername`, `publicUrl`, лимиты (`maxAudioSec`, `maxAudioBytes`) | идемпотентно создаёт/находит автора |
| `GET /api/books` | — | `{ books, activeBookId }`; книги только владельца | — |
| `POST /api/books` | `{ title }` | созданная книга | `Idempotency-Key` обязателен |
| `POST /api/books/:bookId/activate` | — | `{ book, activeBookId }` | естественно идемпотентно |
| `GET /api/books/:bookId/chapters` | — | `{ book, activeChapterId, chapters[], totalWords }` по `position` | — |
| `POST /api/books/:bookId/chapters` | `{ title }` | обновлённая структура и созданная глава | `Idempotency-Key` |
| `PATCH /api/chapters/:chapterId` | `{ title }` | обновлённая структура | — |
| `POST /api/chapters/:chapterId/move` | `{ direction: "up"\|"down" }` | структура с непрерывными `0…N-1` | — |
| `POST /api/chapters/:chapterId/activate` | — | `{ activeChapterId, structure }` | — |
| `GET /api/chapters/:chapterId` | — | книга, глава с полным текстом, `wordCount`, `activeChapterId` | — |
| `GET /api/dictation/pending` | — | `{ kind: "none"\|"active"\|"expired", expiresAt? }` | — |
| `POST /api/dictation/text` | `{ text }` | результат диктовки; при успехе — глава с новым текстом и объёмом | `Idempotency-Key` |
| `POST /api/dictation/audio` | сырое аудио, `Content-Type: audio/*`, `X-Audio-Duration-Sec` | то же | `Idempotency-Key` |
| `POST /api/dictation/pending/apply` | `{ chapterId }` | `{ kind: "applied"\|"expired"\|"none", chapter? }` | атомарное применение pending |
| `POST /api/edits/text` | `{ instruction }` | `{ editId, chapterTitle, summary, fragment }` | `Idempotency-Key` |
| `POST /api/edits/audio` | сырое аудио, заголовки как у диктовки | то же | `Idempotency-Key` |
| `GET /api/edits/:editId` | — | тот же предпросмотр (для перезагрузки экрана) | — |
| `POST /api/edits/:editId/apply` | — | `{ kind: "applied", chapter }` | условный статус + `base_hash` |
| `POST /api/edits/:editId/reject` | — | `{ kind: "rejected" }` | условный статус |
| `POST /api/edits/undo` | — | `{ kind: "undone", chapter, restoredWords }` | транзакция + CAS |
| `POST /api/export` | `{ scope: "book"\|"chapter", targetId, format: "markdown"\|"docx" }` | `{ kind: "sent", filename, format }` или `{ kind: "empty-book", message }` | `Idempotency-Key` |

Экспорт отправляет файл в личный чат автора (`chatId = author.telegramId`,
как в MVP); TMA не скачивает файл. `POST /api/export` не требует активной книги
или главы и не меняет активные настройки. Пустая книга возвращается как
`{ kind: "empty-book", message }`: сообщение показывает TMA, а сервис не
отправляет отдельное сообщение в чат, чтобы не дублировать UI.

`fragment` предпросмотра правки — `{ paragraphIndex, before, after }`: сервер
применяет операции детерминированно (`domain/edit-preview.ts`) и отдаёт только
затронутый абзац, а не всю рукопись. Полный текст остаётся доступен через
`GET /api/chapters/:chapterId`.

### 4.3 Ошибки и статусы

Единый конверт ошибки:

```json
{ "error": { "code": "not_found", "message": "Не найдено." } }
```

| Ситуация | HTTP | `code` |
| --- | --- | --- |
| невалидный/просроченный `initData`, нет `user` | 401 | `unauthorized` |
| TMA не сконфигурирована (нет URL/токена) | 503 | `tma_unavailable` |
| чужой Origin | 403 | `forbidden_origin` |
| невалидное тело, название, формат, длительность | 400 | `validation_error` |
| аудио больше лимита байт | 413 | `payload_too_large` |
| чужая/неизвестная книга, глава, правка, аудио | 404 | `not_found` |
| параллельная операция того же автора | 409 | `busy` |
| устаревший план, глава изменилась, решение уже принято | 409 | `edit_stale`, `chapter_changed`, `edit_already_decided` |
| нечего отменять, нет активной главы | 409 | `nothing_to_undo`, `no_active_chapter` |
| ошибка ASR/LLM/провайдера | 502 | `asr_failed`, `llm_failed`, `planning_failed` |
| исчерпана дневная квота LLM при диктовке | 200 | — (текст сохранён, `formatted: false`, `notice`) |
| пустой результат расшифровки/плана | 422 | `empty_result` |
| непредвиденная ошибка | 500 | `internal_error` |

Ошибки не содержат чужих id, названий, текста, `initData`, ключей и деталей
провайдера. Для чужого и несуществующего объекта ответ одинаковый —
`404 not_found` и «Не найдено.».

Исключение для квоты (`T-034`, `T-035`): если провайдер сообщает об
исчерпании дневной квоты на форматирование (`429` с маркером
`generate_content_free_tier_requests` или повторный `429` после единственного
разрешённого повтора), диктовка не теряет текст: сервер отвечает `200` с
обновлённой главой или `pending`, `formatted: false` и русским `notice`.
Остальные ошибки LLM (временный `429`/`5xx`, `4xx`, таймаут, пустой или
невалидный ответ) по-прежнему дают `502 planning_failed` и не меняют главу.
`RESOURCE_EXHAUSTED` сам по себе не считается признаком квоты: это общий статус
любого `429`.

### 4.4 Идемпотентность, лимиты и таймауты

- `Idempotency-Key` — UUID, обязателен для `POST /api/books`,
  `POST /api/books/:id/chapters`, `POST /api/dictation/text|audio`,
  `POST /api/edits/text|audio` и `POST /api/export`. Без ключа —
  `400 validation_error`. Применение pending, активация, перестановка,
  применение/отказ/отмена правки идемпотентны естественно (CAS/статус).
- Таблица `api_requests`: `(author_id, request_id)` — первичный ключ,
  `route`, `status`, `response jsonb`, `created_at`, `expires_at` (24 ч).
  Первый запрос резервирует строку; параллельный дубль получает `409 busy`;
  завершённый дубль получает сохранённый ответ без повторного side-effect;
  тот же ключ на другом маршруте — `409` без выполнения. Ошибка провайдера
  освобождает резервирование, чтобы автор мог повторить отправку с тем же
  ключом.
- Зависшее резервирование старше 120 с может быть перехвачено повторным
  запросом: падение процесса не блокирует автора навсегда.
- JSON-тело — не больше 64 КиБ; аудио — не больше 20 МБ и 600 с; `Content-Type`
  аудио — только `audio/webm`, `audio/mp4`, `audio/ogg` (параметры `codecs`
  отбрасываются). Тело читается потоком с жёстким счётчиком байт; при
  превышении соединение закрывается, а temp-файл удаляется до отправки ответа
  (`413`, `408`, abort и ошибка записи). Тест проверяет пустой каталог сразу
  после ответа, без `sleep`/поллинга; гонка удаления с отложенным открытием
  файла исключена.
- JSON-запрос ограничен 90 с, загрузка аудио вместе с обработкой — 180 с.
  Прокси (Caddy) не обрывает запрос раньше 240 с: таймауты согласованы с
  бюджетом p95 и временем загрузки.
- Один процесс и один экземпляр приложения: блокировки «одна диктовка на
  автора» и «один экспорт на цель» живут в памяти. Горизонтальное
  масштабирование и второй long polling в эту итерацию не входят.

### 4.5 Статика и заголовки безопасности

- `/health` — liveness, всегда 200, без БД и секретов; `/ready` — readiness:
  200, если пул и миграции готовы, иначе 503. `/health` сохраняет контракт MVP.
- `GET /` и не-API пути отдают `web/dist`; неизвестный путь — `index.html`
  (SPA). Хэшированные ассеты — `cache-control: public, max-age=31536000,
  immutable`; `index.html` — `no-store`. Если сборки нет, `/` отвечает 503 с
  русским сообщением, API и `/health` работают.
- Заголовки: `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer`, `Permissions-Policy: microphone=(self)`, CSP
  `default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'
  'unsafe-inline'; img-src 'self' data:; connect-src 'self';
  frame-ancestors https://web.telegram.org https://*.telegram.org`. Внешних
  скриптов, кроме Telegram WebApp SDK, нет.
- В клиентский бандл попадают только публичный URL и имя бота; токен бота,
  ключи, `DATABASE_URL` и `initData` в бандл не попадают. Сборка проверяется
  тестом на отсутствие имён секретных переменных и значений из env.

## 5. UI: экраны, состояние, тема, портируемость

### 5.1 Экраны и маршруты

| Экран | Маршрут | Содержимое и действия |
| --- | --- | --- |
| Книги | `/books` | список владельца, активная выделена; создать, переключить; пустое состояние |
| Главы | `/books/:bookId/chapters` | структура, объёмы, итог, активная глава; добавить, переименовать, выше/ниже, выбрать |
| Глава | `/chapters/:chapterId` | название, полный текст, объём; «Диктовать», «Правка голосом», «Отменить последнюю правку», «Экспорт» |
| Диктовка | `/chapters/:chapterId/dictate` | вкладки «Голос»/«Текст»; запись, таймер, отмена, прогресс, «Расшифровываю…», результат |
| Предпросмотр правки | `/chapters/:chapterId/edit` и `/edits/:editId` | инструкция голосом/текстом; `summary`, затронутый фрагмент, «Применить»/«Отменить» |
| Экспорт | `/export?bookId=&chapterId=` | книга (по умолчанию активная), вся книга/глава, Markdown/DOCX, результат |

Навигация: Книги → Главы → Глава → Диктовка/Правка/Экспорт. Возврат есть на
каждом шаге: кнопка в заголовке и Telegram `BackButton` через адаптер; на
экране «Книги» back скрыт. Тупиковых экранов нет. Если в URL нет нужного id,
экран перенаправляет на ближайший родительский, а не показывает пустоту.

Каждый экран имеет состояния `loading` (скелетон), `empty`, `error` с
повтором, `pending` с блокировкой кнопок и русские тексты без технических
кодов. Ошибка сети не теряет введённые данные. Действия, которых ещё нет в
текущем инкременте, не показываются как мёртвые кнопки: они появляются вместе
с соответствующей задачей.

### 5.2 Состояние и API-клиент

- Серверное состояние — TanStack Query: ключи `["session"]`, `["books"]`,
  `["structure", bookId]`, `["chapter", chapterId]`, `["pending"]`,
  `["edit", editId]`. Мутации инвалидируют затронутые ключи; ответы, содержащие
  обновлённую главу, сразу кладутся в кэш `["chapter", id]`, поэтому после
  диктовки/правки текст и объём видны без полной перезагрузки.
- Локальное состояние — `useState`/`useReducer`; глобального стора нет.
- `api/client.ts`: базовый URL — тот же origin; заголовок
  `X-Telegram-Init-Data`; `AbortController` с таймаутом; разбор конверта
  ошибки в `ApiError { status, code, message }`; 401 переводит приложение на
  экран «Откройте из бота».
- `api/upload.ts`: XHR для аудио, `upload.onprogress`, `timeout`, `abort`;
  интерфейс `AudioUploader` инъектируется, чтобы тесты и e2e не использовали
  сеть и реальный MediaRecorder.
- Валидация названий и текста — общие функции `lib/validation.ts` (1…200
  символов после trim) и серверные `zod`-схемы; UI показывает ошибку без
  потери введённого значения.

### 5.3 Тема, вёрстка и доступность

- `tokens.css`: CSS-переменные `--bg`, `--surface`, `--text`, `--muted`,
  `--accent`, `--danger`, `--radius`, `--space-*`; значения по умолчанию —
  светлая тема, при наличии Telegram `themeParams`/`colorScheme` адаптер
  выставляет тёмную или светлую палитру.
- Mobile-first 320–430 px, `viewport-fit=cover`, safe-area через
  `env(safe-area-inset-*)`; кнопки и поля не меньше 44×44 px, основные
  действия в нижней половине экрана.
- Длинный текст главы и предпросмотра — в прокручиваемой области,
  `white-space: pre-wrap`, без обрезки данных; предпросмотр ограничивает
  высоту блока, а не содержимое.
- React экранирует текст; `dangerouslySetInnerHTML` и `innerHTML` запрещены
  (проверяется тестом). Иконки — текст/эмодзи или inline SVG без внешних
  ресурсов.
- Все тексты на русском; число слов склоняется helper'ом
  (`1 слово`, `2 слова`, `5 слов`).

### 5.4 Портируемость и будущая оболочка Android/iOS

`web/src/telegram/adapter.ts` реализует интерфейс:

```ts
interface TelegramContext {
  initData: string;
  colorScheme: "light" | "dark";
  themeParams: Record<string, string>;
  safeArea: { top: number; right: number; bottom: number; left: number };
  ready(): void;
  expand(): void;
  showBackButton(visible: boolean): void;
  onBackButton(handler: () => void): () => void;
  openBot(username: string): void;
  close(): void;
}
```

Адаптер сначала проверяет мост `window.__SOFIA_NATIVE__` (его сможет
предоставить тонкая оболочка WebView), затем `window.Telegram.WebApp`, затем
возвращает браузерную заглушку с пустым `initData`. Экраны, API-клиент,
валидация и форматирование не знают, откуда пришёл `initData`, поэтому будущая
оболочка Android/iOS загружает тот же собранный `web/dist` в WebView и
передаёт `initData`/тему через мост — переписывать экраны не нужно. React
Native/Expo и нативные приложения в итерацию не входят; контракт моста
описывается в `app/README.md` и `app/AGENTS.md`.

## 6. Голос в TMA: запись, загрузка, лимиты и p95

- Запись — `navigator.mediaDevices.getUserMedia({ audio: true })` и
  `MediaRecorder`. Выбор MIME по поддержке: `audio/webm;codecs=opus` →
  `audio/webm` → `audio/mp4`. Битрейт — 32 кбит/с, моно; 10 минут ≈ 2,4 МБ,
  что с запасом меньше 20 МБ. Если запись или микрофон недоступны, экран
  объясняет это по-русски и предлагает резервный путь — голосовое в чат бота
  (ссылка `https://t.me/<botUsername>`).
- Таймер считается по `performance.now()`, показывает `мм:сс`, останавливает
  запись вручную или автоматически на 600 с. На 570 с показывается
  предупреждение. После остановки Blob отправляется одним запросом; прогресс
  показывает XHR. «Отменить» до отправки очищает Blob и не вызывает API;
  «Отменить» во время загрузки вызывает `xhr.abort()`, сервер удаляет
  недописанный temp-файл до ответа (при abort — до завершения обработчика) и не
  создаёт `audio_files`.
- Заголовки загрузки: `Content-Type` из Blob (канонический MIME без
  `codecs`), `X-Audio-Duration-Sec` (целое 1…600), `Idempotency-Key`.
  Сервер проверяет длительность, MIME, `Content-Length` и фактический размер
  потока; при превышении — 400/413 без записи. Контейнер аудио на сервере не
  декодируется: длительность — измеренное клиентом значение, дополнительно
  ограниченное размером и лимитом 600 с. ASR-адаптер передаёт провайдеру
  канонический MIME (`audio/webm`, `audio/mp4` или `audio/ogg`). Если живой
  провайдер отклонит контейнер, ответ `asr_failed` не меняет главу, а экран
  предлагает повторить или отправить голосовое в бота; смена контейнера,
  транскодинг или провайдера оформляется ADR по итогам пилота (риск §12), а не
  молчаливой подменой.
- После остановки экран показывает «Расшифровываю…»; запрос синхронный (без
  polling): сервер держит его до результата ASR → LLM → глава. Клиентский
  таймаут — 180 с для аудио (90 с для текста), серверный — 180 с. Если ответ
  потерян, повтор с тем же `Idempotency-Key` не дублирует текст.
- Пока идёт обработка, повторная отправка блокируется; вторая диктовка автора
  получает `409 busy`. Текстовая диктовка идёт через тот же LLM-нормализатор и
  то же API; прежние лимиты и TTL аудио (24 ч) не меняются, исходное аудио
  клиенту не возвращается.
- Бюджет p95 от остановки записи до текста в главе: загрузка ≤10 с (2,4 МБ на
  ≥2 Мбит/с), ASR ≤40 с, LLM ≤8 с, запись и ответ ≤2 с — итого ≤60 с.
  Таймауты провайдеров остаются прежними (40 с и 12 с) как потолки. Если пилот
  не укладывается, сначала снижается битрейт/включается загрузка во время
  записи, затем ASR переключается на Groq по ADR-009; решение фиксируется ADR,
  а не подгонкой спеки.

## 7. Бот: что остаётся и что удаляется

Остаётся:

- `/start` — короткий текст и inline-кнопка `web_app` «Открыть TMA» с URL из
  `TMA_PUBLIC_URL`. При старте бот best-effort вызывает `setChatMenuButton` с
  той же web_app-ссылкой; ошибка логируется и не мешает long polling.
- Приём голосовых сообщений — резервная диктовка: тот же `IntakeService` →
  `DictationService` → ASR → LLM → активная глава. Если активной главы нет,
  текст сохраняется в `pending_dictations`, а бот отвечает подсказкой открыть
  TMA и выбрать главу; клавиатур выбора больше нет.
- Служебные сообщения: `/start` без TMA URL, неизвестная команда, старый
  callback, ошибки.

Удаляется:

- Команды книг, глав, диктовки, правки, `/undo`, `/export`, `/help` с меню и
  все inline-клавиатуры действий. Любой старый callback (`book:switch`,
  `ch:*`, `edit:*`, `exp:*`, `menu:*`) получает ответ-подсказку и не вызывает
  сервисы; старые текстовые сообщения (включая название книги) больше не
  переключают книгу и не диктуют, а подсказывают открыть TMA.
- `adapters/telegram/keyboards.ts` и `callback-data.ts` удаляются;
  `texts.ts` сокращается до текстов бота и служебных подсказок.
- `services/router.ts` переписывается в тонкий bot-router: `/start`, голос,
  fallback-подсказки. `MessagingPort.InlineButton` расширяется вариантом
  `{ text, webAppUrl }`, чтобы кнопка TMA проходила через порт и проверялась
  фейком в тестах.

Домен, репозитории, `DictationService`, `EditService`, `ExportService` и
`MessagingPort` не меняются по смыслу; добавляются только методы приёма
загруженного аудио и помощник предпросмотра правки. Единственное уточнение
экспорта: пустая книга больше не пишет отдельное сообщение в чат из сервиса —
результат `empty-book` показывает TMA (T-013).

## 8. Postgres: миграция, идемпотентность и retention

Схема MVP (`001_init.sql`, `002_dictation_download_ms.sql`) сохраняется.
Добавляется одна аддитивная миграция `003_api_requests.sql`:

| Таблица | Поля и ограничения |
| --- | --- |
| `api_requests` | `author_id uuid not null → authors on delete cascade`, `request_id uuid not null`, `route text not null`, `status int not null default 0`, `response jsonb null`, `created_at timestamptz not null default now()`, `expires_at timestamptz not null`; `primary key (author_id, request_id)`; индекс `(expires_at)` |

Правила:

- Резервирование — `insert … on conflict (author_id, request_id) do nothing`;
  если строка уже есть и ответ сохранён — вернуть его; если ответа нет и
  резервирование свежее — `409 busy`; если старше 120 с — перехватить.
- Успешный ответ хранится в `response` (включая обновлённую главу), чтобы
  повтор после обрыва не дублировал текст/файл. Ошибки провайдера не
  кэшируются: резервирование освобождается, повтор разрешён.
- `expires_at = now + 24 ч`; часовая очистка retention удаляет истёкшие
  `api_requests` вместе с аудио. `response` может содержать текст главы — это
  те же данные автора в той же БД, они не логируются и удаляются по TTL.
- Миграция идемпотентна, выполняется в транзакции, проверяется на `pg-mem`.
  Если `pg-mem` не поддерживает нужную форму `jsonb`/`on conflict`, тест
  использует совместимый SQL или opt-in живой Postgres; схема от этого не
  меняется.
- Активная книга/глава по-прежнему в `author_settings`/`book_settings` и
  общая для бота и TMA. Новых флагов активности и копий состояния нет.

## 9. Конфигурация и секреты

Новые переменные (все читаются только `src/config.ts`, в репозитории — имена
без значений):

| Переменная | Обяз. | По умолчанию / назначение |
| --- | --- | --- |
| `TMA_PUBLIC_URL` | для TMA | публичный HTTPS-origin без пути, напр. `https://sofia.example.com`; без него API отвечает 503, кнопка TMA не показывается; в development допускается `http://localhost` |
| `TMA_STATIC_DIR` | нет | `./web/dist`; каталог собранного UI |
| `TMA_AUTH_MAX_AGE_SEC` | нет | `86400`; допустимое окно `auth_date`, 60…604800 |
| `TMA_JSON_MAX_BYTES` | нет | `65536`; лимит JSON-тела |
| `TMA_AUDIO_MAX_BYTES` | нет | `20000000`; лимит загружаемого аудио |
| `HOST` | нет | `127.0.0.1`; в контейнере `0.0.0.0`, снаружи — только Caddy |
| `TELEGRAM_BOT_USERNAME` | нет | имя бота для ссылки «открыть в боте»; если нет — UI скрывает ссылку |

`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `DATABASE_URL`,
`DATABASE_SSL` остаются как в MVP. `TMA_PUBLIC_URL` валидируется как URL:
в production обязателен `https`, в development разрешён `http` только для
`localhost`/`127.0.0.1`. Секреты не попадают в клиентский бандл, логи,
`initData`-ошибки и ответы API; `initData` и текст рукописи не логируются.
`app/.env.example` дополняется новыми именами с пустыми значениями; полноту
проверяют `test/config.test.ts` и `test/docs.test.ts`.

## 10. Деплой, HTTPS и эксплуатация

Размещение — один сервер: Caddy принимает 80/443, автоматически получает
сертификат Let's Encrypt и проксирует всё на приложение; приложение слушает
`app:3000` внутри compose-сети, Postgres — отдельный контейнер с volume.
Альтернатива — managed Postgres: убрать сервис `db`, задать `DATABASE_URL` и
`DATABASE_SSL=require`.

- `deploy/Dockerfile` — multi-stage: `node:22-bookworm-slim` собирает backend
  (`npm ci`, `npm run build`, включая `vite build`), runtime-стадия ставит
  production-зависимости, копирует `dist/`, `web/dist` и SQL-миграции, работает
  от непривилегированного пользователя, имеет `HEALTHCHECK` на `/ready`.
- `deploy/docker-compose.yml`: `app` (restart `unless-stopped`, env_file,
  volume `app-data` для `AUDIO_DIR`/`EXPORT_DIR`), `db` (`postgres:16-alpine`,
  volume `db-data`, `pg_isready` healthcheck), `caddy` (порты 80/443, volumes
  `Caddyfile`, `caddy_data`, `caddy_config`). Логи — json-file с ротацией.
- `deploy/Caddyfile`: `{$APP_DOMAIN}`, ACME TLS, HTTP→HTTPS автоматически,
  `reverse_proxy app:3000`, `request_body { max_size 21MB }`, таймауты не
  меньше 240 с, HSTS и базовые security headers. DNS A/AAAA на сервер;
  BotFather `/setdomain` и web_app-ссылка указывают на тот же домен.
- Переменные деплоя — в `deploy/.env` (0600, `.gitignore`), имена — в
  `deploy/.env.example`: `APP_DOMAIN`, `POSTGRES_DB`, `POSTGRES_USER`,
  `POSTGRES_PASSWORD`, `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`,
  `DATABASE_URL` (если managed), `TMA_PUBLIC_URL`. Значений в репозитории нет.
- Запуск: `docker compose up -d --build`; миграции применяются при старте
  приложения; healthcheck `/ready`; smoke — `curl https://<домен>/health` и
  `/ready`. Обновление — сборка нового образа и `up -d`; откат — предыдущий
  коммит/тег образа и повторный `up -d` (миграции аддитивные, откат кода
  безопасен). Бэкап — `pg_dump` по расписанию и volume с аудио/экспортом.
- Один экземпляр приложения: long polling и in-memory блокировки не допускают
  второй процесс. Runbook (`deploy/README.md` и `app/README.md`) описывает
  домен, DNS, TLS, ACME, запуск/перезапуск, логи, health/ready, обновление,
  откат на бота (если TMA недоступна — голосовой fallback продолжает работать)
  и действия при истечении сертификата.

## 11. Тесты и гейты

- `npm test` — Vitest без сети, токенов, `.env` и живого Postgres. Два
  проекта: `node` (`test/**/*.test.ts`) и `web` (`web/src/**/*.test.tsx`,
  jsdom + Testing Library). Внешние порты — фейки, БД — `pg-mem`, часы и
  `fetch` — управляемые.
- `npm run lint` — `tsc --noEmit` для `src`/`test` и `tsc -p web/tsconfig.json
  --noEmit` для UI; `npm run build` — `tsc -p tsconfig.build.json`, `vite
  build` и копия миграций. Сборка TMA и проверка типов — обязательный гейт.
- `npm run dev` — health/API/статика на `APP_PORT`; без токена и базы
  health-only, `/health` 200. `npm run dev:web` — Vite-сервер с proxy `/api`
  для браузерной разработки UI; реальная TMA проверяется через HTTPS-туннель
  (cloudflared/ngrok) на `npm run dev` или собранный образ.
- API-тесты используют `test/helpers/init-data.ts`: тестовый токен, корректная
  HMAC-подпись, просроченный `auth_date`, подделанный `hash`, отсутствие
  `user`, чужой Origin. Реальные токены и живые `initData` не используются.
- Матрица двух авторов проходит все HTTP-маршруты: чужой id даёт одинаковый
  404 без названий/текста/id, данные не меняются, `ownerId` из тела
  игнорируется, `initData` не логируется. Покрыты книги, главы, диктовка,
  правки, отмена, экспорт, pending и все состояния ошибок.
- Компонентные тесты: шесть экранов, загрузка/пусто/ошибка/pending, русские
  тексты, тема light/dark, safe-area, 44 px, длинный текст, отсутствие
  `innerHTML`, отсутствие Telegram SDK вне адаптера.
- In-process e2e на моках Telegram WebApp и API: реальный HTTP-обработчик на
  `pg-mem`, фейковые ASR/LLM/Telegram, `AudioUploader` и `MediaRecorder`
  проходят US-1…US-7 и второго автора без браузера и сети. Живая проверка
  Android/iOS — ручной чек-лист, не CI.
- Тесты не оставляют открытых серверов, пулов, temp-файлов и таймеров; логи —
  `silent`; сборка проверяется на отсутствие секретов; `docs.test.ts` — на
  полноту env-ключей, путей и обязательных разделов README/AGENTS без секретов.

## 12. Риски и открытые вопросы

| Риск | Смягчение |
| --- | --- |
| WebView по-разному поддерживает MediaRecorder (iOS — `audio/mp4`, Android — `audio/webm`) | выбор MIME по `isTypeSupported`, канонические MIME на сервере, fallback на голосовое в бота, проверка на обоих устройствах в пилоте |
| ASR-провайдер может не принять `audio/webm`/Opus из Android WebView | контрактный тест MIME, `asr_failed` без изменения главы, fallback на голосовое в бота; транскодинг/Groq/смена формата — ADR по итогам пилота |
| `initData` протухает за 24 ч или теряется при возврате в приложение | 401 → экран «Откройте из бота», повторное открытие из `/start`; окно настраивается |
| Некоторые WebView не присылают `Origin` на same-origin POST | проверять `Origin`, при его отсутствии — `Referer` того же origin; пилот на Android/iOS; при системной проблеме — явное решение/ADR, а не отключение проверки |
| Долгий HTTP-запрос на диктовку обрывается мобильной сетью | идемпотентный ключ, повтор с тем же ключом, таймауты Caddy/клиента 180–240 с, прогресс загрузки |
| 10-минутная запись не укладывается в 20 МБ или p95 60 с | 32 кбит/с и моно (≈2,4 МБ), загрузка с прогрессом, при превышении — снижение битрейта/загрузка во время записи/ASR Groq по ADR-009 |
| Ошибки провайдеров ASR/LLM неотличимы от сетевых | типизированные коды `asr_failed`/`llm_failed`/`planning_failed` с русским текстом, глава не меняется, повтор разрешён; исключение — дневная квота LLM: `200`, `formatted: false` и сохранение текста (T-034/T-035) |
| Idempotency-таблица растёт и хранит текст главы | TTL 24 ч и часовая очистка; ответы — данные автора в его БД, не логи; при необходимости хранить только id/words — отдельное решение |
| Один процесс и in-memory блокировки не масштабируются | один экземпляр в compose, long polling; масштабирование и распределённые локи — следующая итерация |
| Caddy/ACME недоступны на площадке | runbook: DNS, 80/443, альтернатива managed TLS/прокси; при недоступности TMA бот остаётся голосовым fallback |
| `pg-mem` не покрывает новую миграцию/транзакции | совместимый SQL, базовые тесты на `pg-mem`, opt-in `TEST_DATABASE_URL` для живого Postgres; схема проверяется на реальной миграции |
| Секреты попадут в бандл или логи | только публичный URL/имя бота в клиенте; тест сборки на отсутствие ключей; `initData`/текст не логируются |

Открытые вопросы, не блокирующие итерацию: точное окно `auth_date` после
пилота; нужен ли chunked upload при плохой сети; когда выносить сценарии в
нативную оболочку; нужен ли дневной лимит запросов на автора. Решения — в
следующих спеках/ADR, а не в этой итерации.

## 13. Этапы, инкременты и задачи

| Инкремент | Задачи | Результат после выполнения |
| --- | --- | --- |
| 1. API-фундамент | T-001…T-005 | проверка `initData`, идемпотентность, `/health`/`/ready`, статика, API книг, глав и текста главы; бот работает как раньше |
| 2. UI чтения | T-006…T-009 | TMA собирается и раздаётся, показывает книги, главы и текст главы; бот по-прежнему покрывает остальные функции |
| 3. API сценариев (начат: T-010 в текущем инкременте) | T-010…T-013 | API диктовки (голос/текст/pending), предпросмотра и применения правки, отмены и экспорта |
| 4. UI сценариев | T-014…T-016 | экраны диктовки, предпросмотра правки и экспорта; все шесть экранов работают |
| 5. Бот и гейты | T-017…T-020 | в боте только вход и голосовой fallback; компонентные тесты, матрица изоляции, in-process e2e |
| 6. Деплой, документация, пилот | T-021…T-023 | Compose+Caddy+HTTPS, README/AGENTS/env/portability, живой пилот Android/iOS и приёмка US-1…US-7 |

Текущий инкремент — этапы 1–2 и первая задача этапа 3 (T-001…T-010): после
него TMA уже открывается из бота, авторизуется, показывает книги, главы и текст,
а API принимает аудио и диктовку. Остальные сценарии MVP остаются доступны через
бота. Поэтому удаление команд бота стоит после T-014…T-016, когда TMA покрывает
диктовку, правки и экспорт, и приложение не остаётся без рабочего пути ни на
одной границе. Бэклог — остаток этапа 3 и этапы 4–6 (T-011…T-023) в порядке
зависимостей.

## 14. Definition of Done и трассировка

- [ ] TMA открывается из `/start` по публичному HTTPS, проверяет `initData` и
      показывает только данные владельца; прямая ссылка без `initData` не даёт
      доступа.
- [ ] Шесть экранов проходят US-1…US-7 на Android и iOS (последние две
      мажорные версии): книги, главы, текст, диктовка ≤10 минут и текстом,
      предпросмотр/применение/отмена правки, экспорт Markdown/DOCX в чат.
- [ ] Бот оставляет только `/start` с кнопкой TMA и голосовой fallback; старые
      команды и inline-кнопки не меняют данные.
- [ ] Активные книга/глава общие для TMA и бота и переживают перезапуск.
- [ ] API/UI собираются (`npm run build`), `npm test` и `npm run lint` зелёные
      без сети, токенов и живого Postgres; изоляция доказана матрицей двух
      авторов, e2e — на моках Telegram WebApp и API.
- [ ] Секреты только в env; в клиентском бандле нет токена/ключей/`initData`;
      аудио удаляется по TTL 24 ч, исходное аудио клиенту не отдаётся.
- [ ] Compose+Caddy+Postgres запускаются на одном сервере, `/health` и
      `/ready` доступны после деплоя, есть автоперезапуск, откат и runbook.
- [ ] README, AGENTS.md, `.env.example` и deploy-документация описывают
      запуск, HTTPS, портируемость UI, пилотный чек-лист и откат; docs-гейт
      зелёный. Защищённые пути не изменены.

| Требование spec.md | Задачи |
| --- | --- |
| US-1 вход в TMA, `initData`, изоляция входа | T-001, T-017, T-019, T-023 |
| US-2 экран «Книги» | T-003, T-007, T-018 |
| US-3 экран «Главы» | T-004, T-008, T-018 |
| US-4 экран «Глава», отмена правки | T-005, T-009, T-012, T-015, T-018 |
| US-5 диктовка голосом и текстом | T-010, T-014, T-018 |
| US-6 предпросмотр правки | T-011, T-012, T-015, T-018 |
| US-7 экспорт Markdown/DOCX | T-013, T-016, T-018 |
| Архитектура: новый канал поверх домена | T-001, T-010, T-011, T-019 |
| Портируемость UI и адаптер Telegram | T-006, T-018, T-022 |
| Единое размещение, HTTPS, health/ready | T-001, T-021, T-022 |
| Лимиты, TTL, p95, безопасность | T-010, T-019, T-023 |
| Тесты без сети, e2e на моках | T-018, T-019, T-020 |
| Документация и секреты | T-021, T-022 |
