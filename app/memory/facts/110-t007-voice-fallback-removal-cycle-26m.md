# Цикл 11 T-007 (007): удаление голосового fallback бота — 25,71M до LEARN; dev 24,88M / 87 шагов / 286k на шаг, ревью 0,83M / 14 шагов — самое дешёвое ревью серии

**Замер.** 17.12.2026 11:29–12:05 UTC (18:29–19:05 +07), база `d031019`, две
сессии в `~/.dsh/sessions/--home-friend-sofia-book-writer--/` (в
`.aidevteam/dsh-home` сессий нет); методика — скил `cycle-cost-audit`, токены —
`totalTokens` (`input + output + cacheRead`), ретро-сессия в сумму не входит.
ANALYZE/PLAN не запускались (T-007 уже был в текущем инкременте), фикс-раунда не
было: ревью — `APPROVE` с первого раунда.

| Этап | Сессия | Токены | Шаги | Инструм. | Минуты | Токенов/шаг |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| EXECUTE T-007 (удаление голосового fallback бота) | `bccd6fdd…` | 24,88M | 87 | 261 | 32,6 | 286k |
| REVIEW (`APPROVE` + 5) | `64d5e550…` | 0,83M | 14 | 28 | 2,7 | 60k |
| **Итого до LEARN** | — | **25,71M** | **101** | **289** | **35,3** | **255k** |

**Разработка — 24,88M (96,8%, 87 шагов, 261 инструмент, 32,6 мин), 286k на
шаг — новый потолок ёмкости шага** (выше T-020 230k, T-005 248k, T-017 222k):
в контексте 11 файлов `src/` и 26 тестовых, включая e2e-сюиты. Дифф 37 файлов
`app/` (все отслеживаемые, новых/untracked нет) / **+668/−2 085** (нетто
−1 417 строк): продуктовый код — 11 файлов `src/` **+95/−847**
(`services/router.ts` −147, `adapters/telegram/texts.ts` −158,
`services/intake.ts` −207, `services/dictation.ts` −202, `services/edits.ts`
−112, `index.ts` −58, `ports/messaging.ts` −7, `adapters/telegram/messaging.ts`
−18, `http/api/audio-upload.ts` −22, `handlers/{dictation,edits}.ts` −11);
тесты — 26 файлов **+573/−1 238** (`test/e2e.test.ts` 18 `edit`,
`test/router.test.ts` 6, `web/src/test/e2e-bot.test.tsx` 5, `api-dictation.test.ts`
6, 3 e2e-сюиты и helpers). **137 `edit` + 6 `write`** (правки почти
равномерны: `services/edits.ts` 12, `services/dictation.ts` 10, максимум
`test/e2e.test.ts` 18), **63 `read`**, 23 `grep`, 2 `glob`, **30 `bash`, 0
python-правок**. 12 команд гейтов: 2 `tsc`, 2 `lint`, 3 целевых `vitest`
(первый красный: 1 failed / 167 passed — ожидаемый статус `recognized` в
`e2e`), 2 `build`, **3 полных `SOFIA_TEST_BUILD=1 npm test`** подряд после
последней правки (93 файла passed + 5 skipped; **1 148 passed / 14 skipped**,
три зелёных — требование `test-determinism`/ADR-031, а не перерасход); первые
`tsc`/`lint` были красными трижды из-за необновлённых тестов, все исправлены.
VERIFY-падений не было.

**Что сделано.** `services/router.ts`: `event.voice !== null` возвращается
немедленно до `try`/`ensureAuthor`/`MessagingPort`/сервисов — ни автора, ни
файла, ни ASR/LLM, ни записи в главу/`pending_dictations`, ни ответа, включая
ошибки; `RouterDeps` без `dictation`. Удалены `handleVoice`/`VoiceIntakeResult`/
`VoiceIntakeRejection` из `IntakeService` и `DictationService`,
`runAudioPipeline`, `EDIT_MODE_TTL_MS`/`awaitVoiceInstruction`/
`isAwaitingInstruction`/`consumeVoiceInstruction`/`handleVoiceInstruction` из
`EditService`, `downloadFile`/`DownloadedFile` из `MessagingPort` и
grammY-адаптера, тексты голосового fallback из `texts.ts`, `voice-rejected` из
`audio-upload.ts` и HTTP-обработчиков. `index.ts` передаёт боту только
`authors`/`messaging`/`logger`/`tmaPublicUrl`; `/start`, `/help`, меню-кнопка,
`GET /api/session`, `TELEGRAM_BOT_USERNAME` и no-op старых callback/текста
сохранены; текстовая диктовка TMA `POST /api/dictation/text` и
`pending_dictations` с TTL не тронуты.

**Ревью — 0,83M (3,2%, 14 шагов, 28 инструментов, 2,7 мин, 60k на шаг) —
самое дешёвое ревью серии** (прежний минимум 1,23M у T-006). **28 `bash`, 0
`read`/`grep`/`glob`, 0 `web_fetch`:** `git status --short`,
`git diff d031019 --stat`/`-- src` кусками, `grep`/`sed` по файлам,
`npx tsc --noEmit` и `tsc -p web/tsconfig.json` — оба зелёные; `vitest`/`lint`/
`build` не запускались (read-only `EACCES`: `node_modules/.vite-temp` и `/tmp`),
0 прогонов тестов. Новых/untracked файлов нет — `git diff` полный, дифф
преимущественно удаляющий; `APPROVE` + **5 неблокирующих** (список — `011`,
счётчик **256/44**, из них 3 содержательных, 1 про границы и 1 о проверке):
(1) `audio-upload.ts` и `handlers/{dictation,edits}.ts` вне списка файлов
критерия — необходимые следствия удаления `voice-rejected`/`VoiceIntakeRejection`;
(2) устаревшие комментарии про бота в `handlers/edits.ts:9`,
`services/dictation.ts:249`, `api/contracts.ts:30`; (3) неиспользуемые
voice-хелперы в `domain/audio.ts` (`isVoiceDurationAllowed`, `voiceDurationSec`,
`isVoiceFileIdMissing`, `isVoiceTooLarge`) — файл не входил в разрешённые пути;
(4) ранний `return` до `try` корректен; (5) проверка статическая, гейты — на
оркестраторе.

**Выводы для планировщика.**

- **Удаление bot-only голосового пути (11 `src/` + 26 тестовых / +668/−2 085,
  137 `edit`, 3 полных `npm test`) — 24,88M dev / 87 шагов + 0,83M ревью / 14
  шагов = 25,71M до LEARN**, `APPROVE` с первого раунда, без фикс-резерва. Это
  нижняя граница класса «удаление поверхности» 25–30M dev (факт `050`), но
  в 1,9 раза дешевле T-017 (48,24M с фиксом): удалялся bot-only путь, а не
  пользовательское меню, и доки/docs-гейт/ADR остались задаче T-009.
- **Ревью чисто удаляющего диффа — 0,8–1,5M / 14–20 шагов**, а не 3–3,5M
  (факт `051`): все файлы отслеживаемые, `git diff` полный, новых файлов, UI,
  нового browser API, harness и внешних фактов нет; ревьюер читает дифф
  `bash`-кусками и проверяет `tsc`. Правило 3–4M остаётся для кросс-слойных/UI
  диффов и переписывания тестов/доков (T-005, T-017).
- **Три полных `npm test` подряд — норма после цикла 27**, а не перерасход:
  12 команд гейтов укладываются в верхнюю границу 5–8 команд плюс три полных
  прогона `test-determinism`; 0 python-правок и 0 VERIFY-падений.
- **Долги:** устаревшие комментарии про бота и мёртвые voice-хелперы в
  `domain/audio.ts` — список файлов в критерии должен включать все места, где
  используются удаляемые типы/хелперы (повтор темы T-005, замечание №2), и файл
  с мёртвым кодом; ADR-029 в части голосового fallback заменён ADR-055;
  T-009 обновит README/AGENTS/ADR-029/docs-гейт.

**Связанные:** факты `008`, `013`, `050`, `051`, `053`, `106`, `108`–`111`;
ADR-029, ADR-031, ADR-048, ADR-052, ADR-053, ADR-055; скилы `cycle-cost-audit`,
`readonly-review`, `review-followup`, `wiring-check`, `retro-lean`.
