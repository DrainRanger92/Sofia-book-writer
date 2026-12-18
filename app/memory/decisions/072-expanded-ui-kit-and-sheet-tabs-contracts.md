# ADR-072: расширенный UI-кит прототипа 009 — презентационные компоненты, портал шторки и `hidden`-панели вкладок

- **Дата:** цикл 27 (T-008, спека 009-tma-prototype-redesign, 18.12.2026)
- **Статус:** принято; развивает ADR-063 (базовые компоненты TMA) и опирается
  на ADR-020 (веб-UI TMA), ADR-062/ADR-070 (токены и палитры `data-lamp`),
  ADR-071 (сессионный режим лампы), ADR-047 (визуальная приёмка — владельца)
- **Связано:** `app/web/src/components/BottomSheet.tsx`, `Tabs.tsx`,
  `Badge.tsx`, `SearchField.tsx`, `Waveform.tsx`, `InlineConfirm.tsx`,
  `Icon.tsx`, `index.ts`, `Card.tsx`, `Field.tsx`, `Header.tsx`, `Screen.tsx`,
  `Toast.tsx`, `app/web/src/styles/components.css`, `tokens.css`,
  `components.test.tsx`, `tokens.test.ts`,
  `specs/009-tma-prototype-redesign/tasks.md` (T-008, T-019),
  факты `142`–`144`

## Контекст

Прототип «Yasnaya Polyana & Lamp» (ADR-070/ADR-071) требует новых
интерактивных примитивов для будущих экранов T-009…T-018: нижней шторки,
вкладок/сегментов, бейджей статусов, поиска, декоративной волны записи,
инлайн-подтверждения и набора иконок. Прежний базовый слой (ADR-063) покрывал
только кнопки/поля/карточки/состояния/тост и стоил 2,33M dev; расширенный кит
в цикле 27 — это 7 новых компонентов и рестайл 5 существующих, 16 файлов
`app/web/` / +1 858/−14 (тесты +574), 6,21M dev / 41 шаг и 1,32M общего ревью
(`APPROVE` без замечаний, факт `142`). Ключевое ограничение: компоненты
презентационные — без API, валидации, бизнес-логики, `innerHTML` и новых
зависимостей; существующие классы и контракты экранов сохраняются.

## Решение

1. **Набор и контракты компонентов (презентационные, управляемые экраном).**
   `Icon` — инлайновый SVG (`viewBox 0 0 24 24`, `currentColor`, `1em`,
   `aria-hidden="true"`, `focusable="false"`), набор имён без внешних шрифтов
   и URL. `BottomSheet` — портал в `document.body`
   (`createPortal`), `role="dialog"`, `aria-modal="true"`,
   `aria-labelledby`, закрытие фоном/кнопкой «Закрыть»/Escape, блокировка
   `body.style.overflow`, начальный фокус в первом фокусируемом элементе,
   возврат фокуса на прежний, ловушка `Tab`/`Shift+Tab`, `tabIndex={-1}` у
   панели; открытое состояние и `onClose` задаёт экран. `Tabs` — управляемый
   (`items`, `value`, `onChange`), `role="tablist"/"tab"/"tabpanel"`,
   `aria-selected`/`aria-controls`/`aria-labelledby`, стрелки/Home/End с
   пропуском `disabled`, `SegmentedTabs` — вариант `segmented`; `TabsPanel`
   остаётся в DOM с атрибутом `hidden` (CSS `.tabs__panel[hidden]`), чтобы
   сохранять состояние формы при переключении. `Badge`/`StatusBadge` — тона
   `neutral/active/success/warning/danger/busy`, декоративная точка
   `aria-hidden`. `SearchField` — подпись (можно `visually-hidden`),
   controlled `value/onChange`, кнопка очистки с зоной ≥44×44 px и подписью,
   без фильтрации/запросов. `Waveform` — только CSS-анимация `wavePulse` из
   `--motion-wave`, 1…16 полос, `aria-hidden="true"`, статична при
   `prefers-reduced-motion`. `InlineConfirm` — `role="group"` с вопросом
   «Удалить?»/«Да»/«Отмена», `pending` блокирует обе кнопки, использует
   `Button`. Существующие примитивы обновлены аддитивно: `Card`/`Screen` —
   `className`, `Field` — `autoComplete`, `Header`/`Toast` — `Icon`;
   `variant`, `fullWidth`, `loading`, `aria-*` и прежние классы сохранены.
2. **Стили — только токены и прежние селекторы.** `components.css` использует
   `--backdrop`, `--z-sheet`, `--sheet-max-height` (добавлены в `tokens.css`),
   сохраняет `.state`, `.loading`, `.toast`, `.card`, `.button`,
   `.field__control`, `.header__back`, `.edit__panel[hidden]`,
   `.dictation__panel[hidden]`, mobile-first 320–430 px, safe-area,
   `@media (min-width: 380px)` и гасит новые анимации в
   `prefers-reduced-motion`; сырых цветов/длительностей, внешних ресурсов и
   зависимостей нет.
3. **Тесты — контракт компонентов и CSS.** `components.test.tsx` +451 строка
   (68 тестов в целевом прогоне вместе с `tokens.test.ts` +123) проверяют
   роли/`aria`-связи, открытие/закрытие шторки и возврат фокуса, скрытие
   неактивной панели, тона бейджей, очистку поиска, `aria-hidden` волны и
   иконок, «Да»/«Отмена» и блокировку `InlineConfirm`, скелетон/ошибку/тост;
   существующие проверки не ослаблены, полный `npm test` — 1 386 passed /
   14 skipped, `git add -N` на 7 новых файлов сделан.

## Последствия

- Экраны T-009…T-018 получают готовый кит: состояние и API остаются в экране,
  компоненты не вызывают сеть и не валидируют данные; вкладки сохраняют ввод
  неактивных панелей через `hidden`, шторка рендерится порталом вне дерева
  экрана (тесты/гигиена ищут её в `document.body`).
- Контракт статический (jsdom + чтение CSS): визуальную приёмку делает
  владелец вручную (ADR-047); в read-only ревьюер запускает только
  `tsc --noEmit` (`vitest` — `EACCES`), поэтому зелёный полный прогон — на
  разработчике.
- Известный долг: `BottomSheet.focusableWithin` отбирает элементы без
  собственного `hidden` и не исключает потомков скрытых предков (например,
  кнопки неактивной панели `Tabs` внутри шторки). Замечание было в ревью
  отклонённой попытки 26, в финальном ревью не повторено; закрыть при
  использовании шторки с вкладками или расширить фильтр по
  `getClientRects()`/`closest("[hidden]")`.
- Бюджет класса «расширенный UI-кит прототипа» — **6–7M dev / 40–45 шагов +
  1,3–1,8M ревью = 7,5–8,5M** за проход; прежняя вилка «базовые компоненты +
  CSS» 1,8–2,5M + 0,4–0,7M относится к 4–5 примитивам и 6 файлам. При
  VERIFY-флейке после такого объёма резерв повтора — 8–10M (факты `142`–`144`,
  скилы `ui-kit`, `cycle-cost-audit`, `test-determinism`).
