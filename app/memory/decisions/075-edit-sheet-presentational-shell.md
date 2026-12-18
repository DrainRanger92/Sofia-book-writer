# ADR-075: шторка «Правка главы» — презентационный `EditSheet` в `components/`, шаги и API на экране «Глава»

- **Дата:** цикл 30 (T-011, спека 009-tma-prototype-redesign, 19.12.2026)
- **Статус:** принято; развивает ADR-020 (архитектура web UI),
  ADR-023 (предпросмотр правки), ADR-072 (презентационные компоненты,
  `BottomSheet`/`Tabs`), ADR-073 (оболочка и сессия), ADR-074 (основной экран
  «Глава», `?paragraph=N`)
- **Связано:** `app/web/src/components/EditSheet.tsx`,
  `app/web/src/screens/ChapterScreen.tsx`, `app/web/src/routes.tsx`,
  `app/web/src/styles/components.css`, `app/web/src/screens/EditSheet.test.tsx`,
  `app/web/src/components/components.test.tsx`,
  `specs/009-tma-prototype-redesign/tasks.md` (T-011), факты `150`–`152`

## Контекст

T-011 переносит экраны «Правка» и «Предпросмотр правки» в нижнюю шторку
«Правка главы» по прототипу: вкладки «Голосом»/«Текстом», инструкция,
«Составить план», предпросмотр «ДО»/«ПОСЛЕ», «Назад»/«Применить», состояния
ошибок и область абзаца `?paragraph=N`. Критерий задачи назвал файл
`components/EditSheet.tsx`, но в проекте уже действует контракт ADR-072:
`components/*.tsx` презентационные, а `components.test.tsx` статически
запрещает импорты `../api`/`../lib/validation`, `innerHTML` и внешние
ресурсы. Разработчик положил логику (~900 строк с хуками и API) в
`EditSheet.tsx`; 7 целевых тестов прошли, а полный `npm test` после 12,61M
упал на `components.test.tsx`. Вынос логики в `ChapterScreen.tsx` стоил ещё
5,54M и дал экран на 1 564 строки.

## Решение

1. **`components/EditSheet.tsx` — только презентационная оболочка.**
   Принимает `title` (по умолчанию «Правка главы»), `onClose`, `children`,
   рендерит `BottomSheet open ... className="edit-sheet"` и держит
   фокус-ловушку, которая пропускает потомков скрытых панелей вкладок
   (`closest("[hidden]") === null`), закрывая известный долг
   `BottomSheet.focusableWithin` для шторки с вкладками. Никаких API-хуков,
   запросов и бизнес-логики.
2. **Логика двух шагов — в `screens/ChapterScreen.tsx`.** `ChapterScreen`
   читает маршрут через `useMatch("/chapters/:chapterId/edit")` и
   `useMatch("/edits/:editId")`, рисует фон (`ChapterReader` для главы или
   `ChapterHome` для предпросмотра) и поверх — `EditSheet` с
   `EditInstructionStep` или `EditPreviewStep`. Внутри шагов — `useQuery`
   главы/предпросмотра, активация книги → главы, `SegmentedTabs` с
   `hidden`-панелями (ввод, запись и ошибки не теряются), запись с
   таймером/волной/лимитами 570/600 с, `Idempotency-Key` на попытку,
   `paragraphIndex` в теле (`POST /api/edits/text`) или заголовке
   `X-Edit-Paragraph-Index` (`POST /api/edits/audio`), плашка «Правка абзаца
   N», ошибки шага 1 (`invalid_paragraph` с инвалидацией главы,
   `scope_violation`, `validation_error`, `no_active_chapter`, `busy`,
   `planning_failed`/`asr_failed`, `503`/сеть), шаг 2 с блоками «ДО»/«ПОСЛЕ»
   (`.edit-preview__fragment-text`), «Применить» (`apply` → закрытие, кэши
   главы/структуры, тост через `state.editNotice`), «Назад» (`reject` → к
   инструкции с сохранённой областью).
3. **Маршруты и навигационная подсказка области.** `/chapters/:chapterId/edit`
   и `/edits/:editId` рендерят `ChapterScreen` вместо `EditScreen` /
   `EditPreviewScreen`; невалидный `editId` ведёт на `/` (`PATHS.home`), как и
   невалидный `chapterId`. Область абзаца для возврата после `reject` хранится
   в `sessionStorage` под ключом `sofia.edit.scope.<editId>` и удаляется при
   apply/reject/404; это только подсказка навигации — серверную область
   проверяет API. Прежние `EditScreen.tsx`/`EditPreviewScreen.tsx` и их тесты
   остаются в репозитории, но маршрутами не используются (удаление вне
   границы T-011 — долг).

## Последствия

- Любая будущая фича-шторка с API/состоянием делится на презентационную
  оболочку в `components/` и контейнер в `screens/`; `components.test.tsx`
  остаётся repo-wide гейтом, который нужно прогонять до крупных вложений
  (целевые тесты его не заменяют).
- `ChapterScreen.tsx` стал монолитом 1 564 строки (+1 082): следующая правка
  этого экрана (T-012/T-016) должна либо получить разрешённый новый файл
  шага/компонента, либо сначала вынести шаги шторки; иначе цена и риск
  ревью растут.
- Долги: удалить или явно пометить мёртвые `EditScreen`/`EditPreviewScreen` и
  их тесты; ограничить число ключей `sofia.edit.scope.*` в `sessionStorage`
  (сейчас растёт с числом нерешённых правок, чистится на apply/reject/404);
  закрыть общий долг фильтра фокуса `BottomSheet` вместо локальной ловушки в
  `EditSheet`.
- Цена класса «двухшаговая шторка поверх экрана с медиа-портом» —
  **17–19M dev / 70–80 шагов + 1,5–2M ревью / 20–30 шагов = цикл 19–21M**;
  резерв 5–6M, если граница называет `components/*.tsx` для контейнера с
  логикой. Ревью статического UI-диффа 11 файлов / +2 518 строк — 1,75M /
  22 шага, 0 прогонов `vitest` в read-only (факты `150`–`152`).
