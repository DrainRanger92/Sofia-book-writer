# В среде агента нет pytest/ruff в PATH: 30 из 111 шагов (27%) ушли на поиск и установку venv, хотя `.aidevteam/venv` готов

**Что произошло.** Цикл 006 (4 `sdlc`-задачи + ревью, факт `092`): в PATH нет
`pytest`/`ruff`, `python3 -m pytest -q` падает, и каждая сессия заново искала
интерпретатор и ставила окружение. Шаги с поиском/установкой (по номерам
`step` в DSH-сессиях):

| Сессия | Шагов на окружение | Что делала | Куда пришла |
| --- | ---: | --- | --- |
| T-001 `c86e13f0…` | 5 из 25 | `which pytest ruff uv`, `ls ~/.local/bin`, `/opt`, `/tmp` | `/tmp/orch-venv` (готовый из прошлой сессии) |
| T-002 `3db8706f…` | 4 из 22 | `ls orchestrator/.venv`, `.venv`, `~/.local/bin`, `find /home/friend …` | тот же `/tmp/orch-venv` |
| T-003 `f6115ea1…` | 10 из 29 | `python3 -m pip install --user pytest ruff`, `python3 -m venv /tmp/o-venv`, `pip install rich` | `/tmp/o-venv` |
| T-004 `7f2252c0…` | 3 из 17 | `python -m pytest` (нет), `command -v python3`, `ls -la` | **`.aidevteam/venv/bin/python -m pytest -q`** — сработало с первого раза |
| REVIEW `ac4cf2d9…` | 8 из 18 | `python -m pytest`, поиск pytest в `/usr/local/bin`, `/tmp/orch-venv`, `/tmp/orch-venv` pip | `/tmp/orch-venv/bin/python -m pytest` |

Итого **30 из 111 шагов (27%)** рабочей части цикла (dev + ревью = 10,71M)
ушли на окружение, а не на проверку кода/правил; по деньгам это ≈2,4–2,9M при
среднем 96k на шаг. В T-003 установка заняла больше шагов, чем сами правки
(5 python-heredoc на 10 скилов).

**Почему это особенно обидно.** В репозитории уже есть готовое окружение
`.aidevteam/venv` (создано 15.12 07:14, им пользуется оркестратор): `pytest
9.2.0`, `ruff 0.17.7`, `rich`, `markdown-it` — всё, что нужно тестам
`orchestrator/`, включая `rich`. T-004 нашёл его последним и потратил 3 шага
вместо 5–10; установка в `/tmp/o-venv`/`/tmp/orch-venv` ещё и нестабильна между
сессиями (в новой песочнице `/tmp` пуст, и поиск начинается заново).

**Правило.**

1. Первая команда python-гейта в любой задаче —
   `PYTHONPATH=src .aidevteam/venv/bin/python -m pytest -q` (или
   `.aidevteam/venv/bin/pytest -q`), `ruff` — `.aidevteam/venv/bin/ruff check .`.
2. Не искать по `~/.local/bin`, `/opt`, `~/.hermes`, `~/.cache/pip` и `find /`
   и не ставить `pip install --user`/`/tmp/o-venv`: один `ls .aidevteam/venv/bin`
   дешевле 5–10 шагов.
3. Если `.aidevteam/venv` нет (чистая копия) — создать один раз
   `python3 -m venv .aidevteam/venv && .aidevteam/venv/bin/pip install -e orchestrator[dev]`
   (или `pip install pytest ruff rich`), но не искать по домашним каталогам.
4. В критериях `sdlc`-задач и в отчёте писать точную команду гейта с
   интерпретатором, чтобы ревьюер и следующая задача не искали его заново.

**Связанные:** факты `015` (bash вместо read/edit), `092` (замер цикла 006),
ADR-047; скилы `sdlc-rules`, `git-sandbox`, `code-gates`.
