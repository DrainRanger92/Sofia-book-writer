# ADR-020: UI мини-приложения — отдельный `web/` на Vite/React, единственный адаптер Telegram и общие контракты

- **Статус:** принято (цикл 17, T-006; спека 003, план §3–§5)
- **Контекст:** TMA нужен интерфейс автора (книги, главы, текст, диктовка,
  правки, экспорт), который открывается в Telegram WebView и позже — в
  нативной оболочке. Ограничения: один HTTPS-origin с API, `initData` только из
  подписи Telegram, секреты не попадают в клиент, тесты идут без сети и без
  настоящего Telegram. Сервер уже раздаёт статику с SPA-fallback и проверяет
  `initData` на каждом запросе (ADR-018); контракты API описаны `zod`-схемами в
  `src/api/contracts.ts` (ADR-019). До T-006 в `app/` не было ни UI, ни сборки
  фронтенда.

## Решение

1. **UI — отдельный подпроект `app/web`, а не серверный рендеринг.** Vite
   собирает `web/dist`, тот же `node:http`-сервер раздаёт его из
   `TMA_STATIC_DIR` (по умолчанию `./web/dist`) с SPA-fallback на `index.html`
   (T-001). Отдельного процесса/домена/nginx в MVP нет: один origin, один HTTPS,
   нет CORS.
2. **Стек:** React 19 + TypeScript (`strict`, `noUncheckedIndexedAccess`,
   `verbatimModuleSyntax`) + React Router 7 + TanStack Query 5; CSS-переменные
   (`tokens.css`), без UI-кита. `web/tsconfig.json` и `web/vite.config.ts`
   отдельные; alias `@contracts` указывает на `src/api/contracts.ts`, импорт —
   только типов (`import type`), серверный код в бандл не тянется.
3. **Telegram — один адаптер.** `web/src/telegram/adapter.ts` — единственное
   место чтения `window.Telegram.WebApp` и моста `window.__SOFIA_NATIVE__`;
   `TelegramContext` отдаёт `initData`, тему, safe-area, `ready`/`expand`/
   back-кнопку/`openBot`/`close`. SDK-пакет не подключается; в браузере —
   заглушка с пустым `initData`. Экраны и компоненты не импортируют Telegram
   SDK и не читают `window` напрямую.
4. **API-клиент — один вход.** `web/src/api/client.ts` шлёт
   `X-Telegram-Init-Data` (не URL/query/cookie), ставит таймаут, разбирает
   конверт ошибки в `ApiError { status, code, message }` и уведомляет
   подписчиков на `401` (экран «Откройте из бота»). `upload.ts` — XHR с
   прогрессом и `abort` для аудио. `Idempotency-Key` — константа заголовка;
   ключи создаёт вызывающий экран.
5. **Общие контракты.** Запросы/ответы API описаны `zod`-схемами в
   `src/api/contracts.ts`; UI берёт выведенные типы через `@contracts`.
   Дублировать DTO в `web/` запрещено: расхождение контрактов ловится типами и
   тестами.
6. **Сборка и тесты.** `npm run build` = backend (`tsc` + SQL) + `vite build`;
   `npm run dev:web` — Vite с proxy `/api` на `127.0.0.1:3000`
   (`VITE_API_ORIGIN` переопределяет); `npm run lint` проверяет оба
   `tsconfig`; `npm test` — проекты `node` (`test/`) и `web`
   (`web/src/**/*.test.tsx`, jsdom + Testing Library). `test/web-build.test.ts`
   собирает бандл во временный каталог и проверяет отсутствие
   `TELEGRAM_BOT_TOKEN`/`GEMINI_API_KEY`/`GROQ_API_KEY`/`DATABASE_URL`,
   значений `initData`, Telegram SDK вне адаптера и `innerHTML`.
7. **UX-рамки:** mobile-first 320–430 px, safe-area, интерактивные элементы
   44×44 px, light/dark из темы Telegram, русские тексты; `innerHTML` и
   `dangerouslySetInnerHTML` запрещены. Маршруты объявлены сразу
   (`/books`, `/chapters/:chapterId`, `/edits/:editId`, `/export`, …);
   неизвестный путь ведёт на `/books`, невалидный id — на родительский экран.
   Экраны T-007…T-020 пока placeholder’ы.

## Последствия

- **Один origin и один деплой:** UI и API живут на одном сервере; статика
  кэшируется (`immutable` для хэшированных ассетов, `no-store` для
  `index.html`), SPA-fallback уже есть. Отдельный фронтенд-сервер не нужен.
- **Бандл публичен.** В клиент можно класть только публичный origin, имя бота и
  типы; любые секреты и `initData` запрещены, поэтому проверка сборки — гейт, а
  не пожелание. `initData` не должен появляться и в DOM (даже тестовое значение
  — долг, факт `011`).
- **Две цепочки сборки/типизации.** Любая правка контрактов требует `tsc` по
  `src` и `web/tsconfig.json`; `vite build` обязателен перед проверкой статики.
  `web/dist` в `.gitignore` и не коммитится.
- **Авторизация только на сервере.** UI не решает, кто автор: он лишь передаёт
  `initData`; прямая ссылка без `initData` даёт 401/пустой экран, а `ownerId`
  из клиента игнорируется. Сессий и cookie нет.
- **Портируемость.** Будущая нативная оболочка загружает тот же `web/dist` в
  WebView и передаёт `initData`/тему через `__SOFIA_NATIVE__`; экраны не
  переписываются, меняется только адаптер.
- **Ревью и планирование.** Новый подпроект — 40+ файлов и ~3k строк: дифф
  невидим без `git add -N`, ревью стоит 10–12M (факт `034`), поэтому UI-задачи
  брать батчем и с полным diffstat.
- **Долг каркаса:** placeholder-экраны печатают сырой id из URL, таймаут
  клиента не покрывает чтение тела, разбор конверта дублируется в
  `client.ts`/`upload.ts`; закрывать в T-007…T-010, а не тащить в прод.

## Связанные решения

ADR-018 (тонкий API и `initData`), ADR-019 (контракт текста главы), ADR-003
(ревью в read-only), ADR-017 (документация как гейт). План — `specs/003-tma/
plan.md` §3–§5; факты `033` (стоимость T-006), `034` (ревью 12M), `035`
(калибровка оценок).
