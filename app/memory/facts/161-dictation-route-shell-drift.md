# Переименование маршрута оставило `BindingDrawer.activeSectionForPath` на `/dictate`; sweep карты путей — скил `route-migration`

**Что случилось (цикл 33, T-014).** Экран «Диктовка» переехал с
`/chapters/:chapterId/dictate` на `/dictation` (`PATHS.dictation`), старый
путь редиректит через `<Navigate to={PATHS.dictation} replace />`, ссылка
«Диктовать» в `ChapterScreen` обновлена, `routes.test.tsx`, `ui-gates.test.tsx`,
`e2e-harness.tsx`, `e2e-*` и `tokens.test.ts` обновлены. Но
`web/src/components/BindingDrawer.tsx:48` в `activeSectionForPath` всё ещё
проверяет `pathname.startsWith("/dictate")`; новый `/dictation` под это условие
не подпадает, функция возвращает `toc`, и на экране диктовки в меню-переплёте
подсвечено «Оглавление». Ревью T-014 (`bc75e762…`, 6,46M / 49 шагов) нашло это
статически и вынесло неблокирующим замечанием: файл вне разрешённых путей
T-014, отложено в T-016/T-017 (факт `159`, `011`).

**Почему тесты не поймали.** `routes.test.tsx` проверял, что `/dictation`
рендерит экран, что старый путь редиректит и что на `/dictation` есть ссылка
«Черновики», но не проверял `activeSectionForPath("/dictation")`.
`BindingDrawer.test.tsx` проверял `aria-current` только для `/toc`;
`ui-gates.test.tsx` перечисляет маршруты экранов, а не карту активных
разделов. В итоге зелёный `npm test` (1 477 passed) не доказывал навигационную
целостность.

**Повтор, а не случайность.**

| Цикл | Задача | Что изменилось | Что осталось от старого |
| --- | --- | --- | --- |
| 31 | T-012 единое «Оглавление» | `/books*` → `/toc`, `BooksScreen`/`ChaptersScreen` — тонкие реэкспорты | `LEGACY_PATHS.chapters` объявлен, но `routes.tsx` использует литералы; `AGENTS.md` и комментарий `api/books.ts` всё ещё про «Книги»/«Главы» (ревью №2, факты `153`–`154`) |
| 33 | T-014 «Диктовка» | `/chapters/:id/dictate` → `/dictation` + редирект | `BindingDrawer.activeSectionForPath` проверяет `/dictate`; README/`AGENTS.md` описывают старый путь (адресат T-018) |

Оба раза менялся маршрут экрана, и оба раза обновлялись `routes.tsx`/`paths.ts`
и тесты рендера, но не все производные карты путей. Паттерн повторился дважды
→ скил `route-migration`.

**Что делать (чек-лист).**
1. Найти все вхождения старого пути и имени: `grep -rn` по `app/web/src`,
   `app/src`, `app/test`, `app/README.md`, `app/AGENTS.md`, `specs/` — не
   только по `PATHS`, но и по строковым литералам (`"/dictate"`),
   `startsWith`, `pathname ===`, `Legacy`/`LEGACY`.
2. Обновить `PATHS` (`paths.ts`), маршрут (`routes.tsx`), старый адрес —
   редирект `<Navigate … replace />` (или реэкспорт-обёртку, если этого
   требует `docs.test`/`web-build`), все ссылки и `Link` на экранах.
3. **Карта активного раздела/навигации:** `BindingDrawer.activeSectionForPath`,
   `TmaHeader`, `BindingDrawer`/`TmaLayout` пункты меню, `backTo`/возвраты —
   обновить условия и добавить unit-тест `activeSectionForPath(newPath)` и
   `activeSectionForPath(oldPath)` (старый редирект тоже должен вести в нужный
   раздел или быть явно описан).
4. Тесты маршрутов: рендер нового пути, редирект старого (включая невалидный
   id), активный раздел в меню, guard/`404`, `ui-gates` path, `e2e-harness`
   route mapping, `e2e-*` сценарии, которые открывали старый путь.
5. Документация: `README.md`/`AGENTS.md`/`docs.test.ts`/комментарии в коде —
   если не входят в границы задачи, явно назвать задачу-адресата (`T-018`) и
   не оставлять это на «когда-нибудь».
6. Если экран меняет способ определения активной главы (URL → сессия), e2e,
   которые активируют главу через API в обход UI, должны инвалидировать
   `["session"]`/`["structure"]` перед навигацией (в T-014 `e2e-deletion`
   падал на ожидании `Глава: …`, пока не добавили инвалидацию).

Факты `159`–`161`, ADR-078; связанные скилы: `wiring-check`, `tma-screen`.
