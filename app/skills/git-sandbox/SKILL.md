---
name: git-sandbox
description: Как проверять рабочую копию и запускать git в агентской сессии, когда окружение ломает git-конфиг или песочница read-only.
---

# Git и рабочая копия в агентской сессии

## Когда применять

- Нужно узнать изменённые файлы, diff или HEAD перед отчётом.
- `git` падает с `error: missing config key GIT_CONFIG_KEY_0` / `fatal: unable to
  parse command-line config`.
- `ls /workspace` или `git status` отвечают `Permission denied` /
  `fatal: not a git repository`, хотя репозиторий существует.

## Шаги

1. Первый bash-вызов в сессии — проверка окружения, а не git/ls:

   ```sh
   env | grep '^GIT_'
   ```

   Если видишь `GIT_CONFIG_COUNT`/`GIT_CONFIG_VALUE_0` без `GIT_CONFIG_KEY_0` —
   сразу применяй обход из шага 2, не тратя шаг на падающий `git`.
2. В read-only сессии сначала `read`/`glob`/`grep`: содержимое файлов доступно
   даже когда bash не читает `/workspace`.
3. Сними сломанный git-конфиг из окружения на одну команду:

   ```sh
   env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git -C /workspace status --short
   ```

   В bash-сессии перед git: `unset GIT_CONFIG_COUNT GIT_CONFIG_VALUE_0`.
4. Убедись, что видишь репозиторий: та же команда с `rev-parse --show-toplevel`
   должна вернуть `/workspace`.
5. Если bash в read-only и `/workspace` не читается — не ищи обходные пути
   (`ls`, `stat`, `find`, `/proc`, `/tmp`): работай `read`/`glob`, а масштаб
   изменений бери из diffstat, который передал оркестратор, и укажи ограничение
   в отчёте.
6. Меняй файлы только в рамках своей роли; git-команды — только на чтение.
7. Python-гейты — готовым окружением репозитория: `PYTHONPATH=src
   .aidevteam/venv/bin/python -m pytest -q` и `.aidevteam/venv/bin/ruff check .`
   (там есть `pytest`, `ruff`, `rich`). В PATH `pytest`/`ruff` нет: не искать по
   `~/.local/bin`, `/opt`, `~/.hermes`, `~/.cache/pip` и не ставить `/tmp/o-venv`
   — в цикле 006 поиск/установка заняли 30 из 111 шагов (факт `093`).

## Признаки успеха

- `git status --short` печатает файлы, а не `fatal`.
- Diff ограничен ожидаемыми путями, HEAD читается.

## Антипаттерны

- `git -C /workspace` без снятия `GIT_CONFIG_*`: в цикле 4 developer снова упал на
  шаге 5, а reviewer потратил шаги 2–7 на `ls`/`git`/`wc`/`cat`.
- Начинать сессию с `git status`/`ls`, не проверив `env | grep '^GIT_'`.
- Перебор `ls`/`find`/`/proc` по `/workspace` в read-only сессии — это сжигает
  токены без результата.
- Считать `VERDICT: APPROVE` доказательством scope: scope доказывают гейты.
