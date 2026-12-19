# ADR-083: область правки абзаца — `paragraphIndex` и `X-Edit-Paragraph-Index`

- **Дата:** цикл 23 и 29–30 (T-004, T-005, T-010, T-011, спека
  009-tma-prototype-redesign; 18–19.12.2026)
- **Статус:** принято; детализирует ADR-069 (серверные возможности
  прототипа), опирается на ADR-023 (предпросмотр по сохранённому плану),
  ADR-024 (решение по правке без `Idempotency-Key`), ADR-044 (CAS и
  целостность главы), ADR-059/ADR-067 (промпт и обёртка плана), ADR-074/075
  (основной экран и шторка правки)
- **Связано:** `app/src/ports/llm.ts`, `app/src/domain/edit-plan.ts`,
  `app/src/domain/errors.ts`, `app/src/adapters/llm-prompts.ts`,
  `app/src/adapters/llm.ts`, `app/src/adapters/gemini/llm.ts`,
  `app/src/adapters/opencode/llm.ts`, `app/src/services/edits.ts`,
  `app/src/http/api/handlers/edits.ts`, `app/src/api/contracts.ts`,
  `app/web/src/api/edits.ts`, `app/web/src/api/upload.ts`,
  `app/web/src/screens/ChapterScreen.tsx`,
  `app/web/src/components/EditSheet.tsx`

## Контекст

Прототип «Yasnaya Polyana & Lamp» делает основной экран «Глава» тапабельным
по абзацам: тап по абзацу открывает правку, ограниченную выбранным абзацем,
а кнопка «Правка главы» в шапке по-прежнему правит всю главу. До спеки 009
LLM получал полный текст главы и мог вернуть операции по любому абзацу,
перестановку блоков или удаление последнего абзаца; ограничение в UI без
серверной проверки не защищало рукопись. Заявка `D-001` разрешила расширить
API параметром области, сохранив CAS, `409 edit_stale`, идемпотентность и
изоляцию владельца.

## Решение

1. **Область — 0-основанный индекс абзаца по `splitParagraphs`.** Нумерация
   совпадает с доменным разбиением главы (абзацы через пустую строку, trim,
   без пустых). `ports/llm.ts` `PlanEditInput` получает необязательный
   `paragraphIndex?: number`; без него правка свободна по всей главе и ведёт
   себя как раньше.
2. **Промпт и доменная проверка.** `planEditUserPrompt` при заданном индексе
   добавляет блок ограничения: правится только абзац `[N]`, разрешены
   `shorten_paragraph` с `paragraphIndex = N` над одним непустым абзацем и
   `replace_text`, первое вхождение `find` которого целиком лежит внутри
   абзаца `[N]`; запрещены `move_block`, `delete_last`, другие абзацы и
   замены вне абзаца. Системный `PLAN_EDIT_SYSTEM_PROMPT`,
   `FORMAT_TRANSCRIPT_SYSTEM_PROMPT` и нумерованный текст главы не меняются.
   В `domain/edit-plan.ts` чистая `validateEditParagraphScope` вызывается
   `buildEditPlan` при заданном индексе и последовательно моделирует операции
   на массиве абзацев: индекс вне `0…paragraphs.length-1` даёт
   `paragraph-out-of-range`, запрещённые операции/замены вне абзаца или
   меняющие число абзацев — `EditPlanApplicationError("scope-violation")`;
   допустимые операции дают прежние детерминированные `previewText` и
   `baseHash`. `scope-violation` добавлен в `EditPlanApplicationFailure` и
   `PlanningFailureReason`; адаптеры `llm.ts`, `gemini/llm.ts`,
   `opencode/llm.ts` передают индекс в промпт и `buildEditPlan` и превращают
   `scope-violation` в `PlanningError("scope-violation")`. В логах — только
   индекс, длины и статусы, без инструкции, текста главы, промпта, ответа
   модели и ключей.
3. **HTTP: текст — в теле, голос — заголовком.** `POST /api/edits/text`
   принимает `{ instruction, paragraphIndex? }`; `paragraphIndex` — целое
   ≥ 0, иначе `400 validation_error` с русским
   `EDIT_PARAGRAPH_INDEX_MESSAGE`. `POST /api/edits/audio` принимает
   необязательный заголовок `X-Edit-Paragraph-Index: <целое ≥ 0>`, который
   проверяется до чтения тела и интейка аудио (невалидный — `400
   validation_error` без файла и вызова ASR/LLM). Без параметра/заголовка
   правка свободна. `GET /api/edits/:editId`, `apply`, `reject`, `undo` не
   меняются.
4. **Сервис и ошибки области.** `EditService` проверяет индекс по
   `splitParagraphs(chapter.text)` до вызова LLM: отсутствие абзаца или
   пустая глава дают `scope-invalid` → `400 invalid_paragraph` с русским
   сообщением «Такого абзаца в главе нет. Обновите главу и выберите абзац
   заново.» без создания правки и без вызова LLM. После проверки схемы плана
   область проверяется повторно (защита от подменённого порта):
   `scope-violation` → `422 scope_violation` с сообщением «Правка абзаца не
   может изменить другие абзацы или структуру главы. Глава не изменена.»;
   план не сохраняется, глава не меняется, `Idempotency-Key` освобождается
   как при прочих ошибках. `Idempotency-Key`, CAS/`baseHash` и `409
   edit_stale` с повтором, `edit_already_decided`, `no_active_chapter`,
   `edit_not_active_chapter`, `chapter_busy`, `404` для чужих правок
   сохраняются без изменений.
5. **Веб-клиент и UI.** `web/src/api/edits.ts` `proposeText(..., { paragraphIndex })`
   добавляет поле в тело только когда индекс задан; `web/src/api/upload.ts`
   отправляет `X-Edit-Paragraph-Index` только при заданном `paragraphIndex`,
   не затрагивая `X-Telegram-Init-Data`, `Content-Type`,
   `X-Audio-Duration-Sec` и `Idempotency-Key`. На экране «Глава» абзацы —
   доступные элементы (`role="button"`, `tabIndex=0`, Enter/Space) и ведут на
   `/chapters/:chapterId/edit?paragraph=N`; шторка `EditSheet` показывает
   плашку «Правка абзаца N» и пояснение, что изменится только он, передаёт
   область в API и показывает «ДО»/«ПОСЛЕ» из плана; `400 invalid_paragraph`
   обновляет главу, `422 scope_violation` и прочие ошибки показываются
   по-русски внутри шторки без потери ввода. «Правка главы» из шапки и
   нижняя «Правка» открывают свободную правку без области.

## Последствия

- Тап по абзацу не может изменить другие абзацы или структуру главы даже
  при ошибочном ответе модели: нарушение отклоняется до сохранения плана и
  без изменения рукописи.
- Свободная правка, предпросмотр, `apply`/`reject`/`undo`, CAS и
  идемпотентность не изменились; изоляция владельца и логи без текста,
  инструкции и промптов сохранены.
- Долги ревью: `validateEditParagraphScope` и `applyEditOperations`
  по-разному трактуют `$`-шаблоны в `replace` (вынести общую функцию
  замены); дублированные `scopeLogFields` и маппинг `scope-violation` в
  адаптерах `llm.ts`/`opencode/llm.ts`; невалидный `paragraphIndex` в
  логах проверяется regex по значению, а не подстрокой.
- Тесты: `edit-plan.test.ts` (матрица разрешённых/запрещённых операций),
  `opencode-llm.test.ts`, `llm-adapter.test.ts`, `api-edits.test.ts`
  (`400 invalid_paragraph`, `422 scope_violation`, план не сохранён, глава не
  изменена, `409 edit_stale`/повтор), `api-isolation-matrix.test.ts`,
  `api-idempotency.test.ts`, `http-hygiene.test.ts`,
  `web/src/api/upload.test.ts`, `ChapterScreen.test.tsx`,
  `EditSheet.test.tsx`, `e2e-edits.test.tsx`, `e2e-navigation.test.tsx`.
