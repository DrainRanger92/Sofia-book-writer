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

1. Сначала `read`/`glob`/`grep`: содержимое файлов доступно даже в read-only
   песочнице.
2. Сними сломанный git-конфиг из окружения на одну команду:

   ```sh
   env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git -C /workspace status --short
   ```

   В bash-сессии перед git: `unset GIT_CONFIG_COUNT GIT_CONFIG_VALUE_0`.
3. Убедись, что видишь репозиторий: та же команда с `rev-parse --show-toplevel`
   должна вернуть `/workspace`.
4. Если bash в read-only и `/workspace` не читается — не ищи обходные пути
   (`ls`, `stat`, `find`, `/proc`, `/tmp`): работай `read`/`glob`, а масштаб
   изменений бери из diffstat, который передал оркестратор, и укажи ограничение
   в отчёте.
5. Меняй файлы только в рамках своей роли; git-команды — только на чтение.

## Признаки успеха

- `git status --short` печатает файлы, а не `fatal`.
- Diff ограничен ожидаемыми путями, HEAD читается.

## Антипаттерны

- `git -C /workspace` без снятия `GIT_CONFIG_*`.
- Перебор `ls`/`find`/`/proc` по `/workspace` в read-only сессии — это сжигает
  токены без результата.
- Считать `VERDICT: APPROVE` доказательством scope: scope доказывают гейты.
