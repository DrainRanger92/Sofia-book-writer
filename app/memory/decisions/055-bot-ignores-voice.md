# ADR-055: бот игнорирует голосовые обновления — голосовой fallback удалён, вход только в TMA

**Статус:** принято (спека 007, T-007, 17.12.2026). Заменяет п. 3 ADR-029.

## Контекст

ADR-029 оставил боту единственную запись — голосовой fallback: голосовое
≤ 600 с шло `IntakeService.handleVoice` → `MessagingPort.downloadFile` →
`DictationService.handleVoice` → ASR → LLM → активная глава/`pending_dictations`
или режим ожидания голосовой инструкции в `EditService` (TTL 5 минут). После
T-005 (ADR-053) голос TMA работает иначе: только ASR → бессрочный
`dictation_texts` → подтверждение пользователем, без автозаписи в главу. Заявка
D-001/FR-7 спеки 007 требует, чтобы бот вообще не обрабатывал голосовые
обновления и ничего на них не отвечал, а голосовой путь бота был удалён.

## Решение

1. **Голосовые — немедленный no-op.** В `services/router.ts` `handle(event)`
   при `event.voice !== null` возвращается сразу, до `try`,
   `authors.ensureAuthor`, `MessagingPort` и любых сервисов: нет скачивания
   файла, ASR/LLM, создания автора/аудио/главы/`pending_dictations` и нет
   ответного сообщения (включая ошибки и подсказки). `RouterDeps` больше не
   содержит `dictation`; `eventKind` по-прежнему различает `voice` для
   безопасных логов диспетчера.
2. **Удалён весь bot-only голосовой путь.** Из `IntakeService` удалены
   `handleVoice`/`VoiceIntakeResult` и зависимость от `MessagingPort`; из
   `DictationService` — `handleVoice`, `VoiceIntakeRejection` и
   `runAudioPipeline`; из `EditService` — `handleVoiceInstruction`,
   `EditVoiceRejection`, `EDIT_MODE_TTL_MS` и режим ожидания голосовой
   инструкции; из `MessagingPort` и grammY-адаптера — `downloadFile` и
   `DownloadedFile`; из `texts.ts` — тексты голосового fallback; из
   `http/api/audio-upload.ts` и обработчиков `dictation`/`edits` — вариант
   `voice-rejected`. `handleAudioUpload`, `handleText`, `handleAudio`,
   `handleAudioInstruction`, `getPendingState`, `applyPending` сохранены.
3. **Проводка бота сокращена.** В `index.ts` бот создаётся при
   `plan.mode === "bot" && authors !== undefined` и получает только `authors`,
   `messaging`, `logger`, `tmaPublicUrl`; `botIntake` и сервисы диктовки/правок
   ему больше не передаются. `TELEGRAM_BOT_USERNAME`, `GET /api/session`,
   `/start` с `web_app`-кнопкой, `/help`, меню-кнопка (`setChatMenuButton`),
   безопасный no-op старых callback/текста и текстовая диктовка TMA
   (`POST /api/dictation/text`, `pending_dictations` с TTL) не изменены.
4. **Тесты фиксируют отсутствие побочных эффектов.** Обновлены
   `test/router.test.ts`, `audio-intake.test.ts`, `dictation.test.ts`,
   `pending-dictation.test.ts`, `dictation-quota.test.ts`, `edits.test.ts`,
   `telegram-messaging.test.ts`, `e2e.test.ts`, `web/src/test/e2e-bot.test.tsx`
   и helpers/e2e-сюиты: голосовое в боте не создаёт автора/аудио/записей, не
   меняет главу и не вызывает `MessagingPort`; текстовая диктовка и остальные
   сценарии не регрессировали (1 148 passed / 14 skipped, три зелёных полных
   `SOFIA_TEST_BUILD=1 npm test`).

## Последствия

- ADR-029 действует без п. 3: бот — только вход в TMA, никакой записи в данные
  автор не делает. `handleVoice`/`downloadFile` в коде не воссоздаются.
- Голосовая диктовка существует только в TMA и только по ADR-052/ADR-053:
  ASR → `dictation_texts` → подтверждение через CAS; `pending_dictations`
  остаётся только для текстовой диктовки TMA.
- В `domain/audio.ts` остались неиспользуемые voice-хелперы
  (`isVoiceDurationAllowed`, `voiceDurationSec`, `isVoiceFileIdMissing`,
  `isVoiceTooLarge`) — файл не входил в разрешённые пути T-007; удалить
  отдельной задачей вместе с устаревшими комментариями про бота
  (`handlers/edits.ts:9`, `services/dictation.ts:249`, `api/contracts.ts:30`).
- T-009 обновит README/AGENTS/ADR-029/`docs.test.ts` под новую роль бота;
  на ревью отклонений по границам — 3 `src/`-файла типовых последствий удаления
  (`audio-upload.ts`, `handlers/{dictation,edits}.ts`) и 26 тестовых файлов.
- Цена T-007: dev 24,88M / 87 шагов / 286k на шаг + ревью 0,83M / 14 шагов
  (`APPROVE` + 5, счётчик `011` 256/44) = **25,71M до LEARN**; ярлык `M`
  промахнулся в 4,4x, класс «удаление поверхности» по dev попал, ревью
  удаляющего диффа 0,8–1,5M вместо 3–3,5M (факты `110`–`111`).
