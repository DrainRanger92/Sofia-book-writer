---
name: route-migration
description: Как менять маршруты TMA (переименование, объединение, редирект) без дрейфа карты путей — обновить PATHS/routes/ссылки, activeSectionForPath в оболочке, тесты навигации, e2e-harness и документацию.
---

# Переименование маршрута TMA: sweep всех карт путей

## Когда применять

- Экран переезжает на новый путь (`/chapters/:id/dictate` → `/dictation`,
  `/books*` → `/toc`), два экрана объединяются, старый адрес становится
  редиректом.
- В критериях задачи появился новый/изменённый `PATHS.*` или редирект старого
  пути.
- На ревью ищешь дрейф навигации: подсветка раздела в меню, активная ссылка,
  возвраты `backTo`, хлебные крошки.

## Почему паттерн повторяется

Цикл 31 (T-012, единое «Оглавление»): `/books*` → `/toc`, старые экраны
оставлены тонкими реэкспортами, но `LEGACY_PATHS.chapters` объявлен и не
использован, `routes.tsx` использует литералы, `AGENTS.md` и комментарии всё
ещё про «Книги»/«Главы» (ревью №2, факты `153`–`154`). Цикл 33 (T-014,
«Диктовка»): `/chapters/:chapterId/dictate` → `/dictation` с редиректом,
экраны/тесты/`ui-gates`/`e2e-harness` обновлены, но
`BindingDrawer.activeSectionForPath` остался на `pathname.startsWith("/dictate")`
— на `/dictation` меню подсвечивает «Оглавление»; `README.md`/`AGENTS.md`
описывают старый путь (факт `161`, `011`). Оба раза менялись `routes.tsx` и
тесты рендера, но не производные карты путей; тесты оставались зелёными
(1 477 passed в T-014).

## Шаги

1. **Собери все вхождения.** `grep -rn` по `app/web/src`, `app/src`,
   `app/test`, `app/README.md`, `app/AGENTS.md`, `specs/`:
   - старый путь как строка (`"/dictate"`, `/books`, `/toc`);
   - `PATHS.<имя>`, `startsWith`, `=== pathname`, `LEGACY_PATHS`;
   - `path:` в `routes.tsx`, `e2e-harness.tsx` (карта `route.path`),
     `routes.test.tsx`, `ui-gates.test.tsx`, `web-build.test.ts`,
     `test/docs.test.ts`, комментарии в коде и README/AGENTS.
2. **Обнови источник маршрутов.** `PATHS` в `paths.ts` (новый путь + старый
   алиас, если на него остаются ссылки/документы), `routes.tsx`: новый маршрут
   с guard при необходимости, старый — `<Navigate to={new} replace />` (или
   тонкий реэкспорт-обёртка, если `docs.test`/`web-build` требуют файл/имя).
   Все `Link`/`navigate` на экранах — через `PATHS`, а не строки.
3. **Сверь карту активного раздела и меню.** `BindingDrawer.activeSectionForPath`,
   `TmaHeader`, пункты `BindingDrawer`, `TmaLayout`/`activeSection`:
   новый путь должен попадать в правильный раздел (`chapter`/`drafts`/`export`/
   `toc`), старый редирект — тоже. Проверь, что `startsWith("/dictate")` не
   осталось для `/dictation` (префикс не совпадает!). Добавь unit-тест
   `activeSectionForPath(PATHS.dictation) === "chapter"` и тест пункта меню с
   `aria-current="page"` на новом пути.
4. **Обнови тесты маршрутов и e2e.** `routes.test.tsx`: рендер нового пути,
   редирект старого, невалидный id старого/нового пути, активный раздел,
   guard; `ui-gates.test.tsx`: path экрана; `e2e-harness.tsx`: `route.path` для
   инъекции портов; `e2e-*`: все `initialEntries`/`navigate`/`router.navigate`
   на старом пути. Если экран перешёл с `chapterId` из URL на активную главу из
   `GET /api/session`, e2e-сценарии, активирующие главу через API в обход UI,
   должны инвалидировать `["session"]`/`["structure"]` перед навигацией — иначе
   экран увидит старую сессию (T-014: `e2e-deletion` упал на `Глава: …`).
5. **Документация и док-гейт.** `README.md`/`AGENTS.md`/`docs.test.ts` — либо
   обновить в этой же задаче, либо назвать явную задачу-адресата (`T-018`) и
   зафиксировать долг в замечаниях/факте; не оставлять «когда-нибудь».
   Проверь, что `docs.test.ts` не требует удалённый путь/файл.
6. **Проверка до ревью.** `npx vitest run web/src/routes.test.tsx
   web/src/components/BindingDrawer.test.tsx web/src/test/ui-gates.test.tsx
   web/src/test/e2e-dictation.test.tsx` плюс `npm run lint`; затем полный
   `npm test`. Сверь `git status --short`/`git diff --stat`: файлы оболочки
   могли не попасть в diff, если их не разрешила граница задачи — тогда это
   замечание ревью или отдельный пункт критерия.

## Признаки успеха

- `grep` по старому пути показывает только редирект, legacy-алиас (с
  комментарием) и запланированную задачу документации.
- На новом пути меню подсвечивает правильный раздел, есть тест
  `activeSectionForPath`.
- Нет расхождения между `PATHS`, `routes.tsx`, `e2e-harness` и `ui-gates`.
- Новый путь открывается, старый редиректит, невалидный id ведёт на родителя.

## Антипаттерны

- Обновить только `PATHS`/`routes.tsx` и тесты рендера, забыв строковый
  `startsWith("/old-path")` в `BindingDrawer` (T-014: `/dictation` не начинается
  с `/dictate`, меню врало).
- Оставить в `routes.tsx` строковые литералы старого пути рядом с
  `LEGACY_PATHS` (T-012).
- Проверять только наличие ссылки на новом экране, а не активный раздел и
  редирект.
- Считать, что `docs.test.ts` доказывает актуальность README/AGENTS: он
  проверяет идентификаторы, а не устаревшие маршруты.
- Менять маршрут и способ определения активной главы без правки e2e-фикстур с
  API-активацией.

Факты `159`–`161`; ADR-076, ADR-078; скилы `wiring-check`, `tma-screen`.
