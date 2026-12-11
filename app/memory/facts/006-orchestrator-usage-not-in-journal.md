# journal не хранит токены при DSH: расход цикла считай по DSH-сессиям

**Наблюдение.** В `.aidevteam/journal.jsonl` три записи (циклы 1–3), и у всех
`usage.tokens: 0`:

```json
{"cycle": 1, "...": "...", "usage": {"calls": 3, "tokens": 0, "cost": 0.0}}
{"cycle": 2, "...": "...", "usage": {"calls": 1, "tokens": 0, "cost": 0.0}}
{"cycle": 3, "...": "...", "usage": {"calls": 8, "tokens": 0, "cost": 0.0}}
```

При этом в `sessions/--workspace--/` лежит 18 сессий, а работа циклов 3–4
(plan + T-001…T-005 + два ревью + три ANALYZE + intake + два ретро) стоит
десятки миллионов токенов и в journal не отражена: `state.json` показывает
`cycles: 3`, `last_processed_commit: a70a845…`, а T-005 ещё в рабочей копии.

**Причина.** `orchestrator/src/aidevteam/team.py`: `_parse_events` суммирует
`part.tokens` из событий `step_finish` формата opencode, а `_parse_dsh_events`
читает только `text`/`session`/`error`/`reason`; `_run_dsh` возвращает
`AgentResult(True, text, session_id, "")` без `tokens`, поэтому `cycle.py`
складывает нули. При бэкенде DSH поле `usage.tokens` в journal структурно 0 —
это не сбой конкретного цикла.

**Следствие.** Сводка оркестратора («вызовов LLM: 3») не годится для
ретроспективы и калибровки размеров. Фактический расход, шаги, инструменты и
длительность есть только в персистентных сессиях DSH; их и надо читать на LEARN.
Кроме того, по journal нельзя понять, какие сессии относятся к текущему
инкременту, — роль и задачу определяй по первому `agent/inbox/spliced`.

**Как считать.** Сессии лежат в
`.aidevteam/dsh-home/sessions/--workspace--/session-*/session.v4.jsonl.zstd`.
Распаковать и просуммировать `data.usage.totalTokens` у `assistant/message`;
шаги — `step/start`, инструменты — `tool/call`, длительность — по `time`
крайних событий, задачу — по первому тексту `agent/inbox/spliced`. Готовый
скрипт и таблица — в скиле `cycle-cost-audit`. Помни: `totalTokens` включает
cache-read (в инкременте MVP это 90%+), поэтому для оценки «уникальных» токенов
смотри `inputTokens`/`outputTokens` отдельно.

**Как перепроверить.** `wc -l .aidevteam/journal.jsonl` (2 строки),
`cat .aidevteam/state.json`, затем сумма по любой сессии из списка в факте 001.
Для рабочей копии — `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git -C
/workspace status --short` (факт 003).
