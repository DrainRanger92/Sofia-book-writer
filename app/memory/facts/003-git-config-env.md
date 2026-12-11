# Git в агентской сессии падает: GIT_CONFIG_COUNT=1 без GIT_CONFIG_KEY_0

**Симптом.** В DSH-сессии `git status` / `git diff` завершаются с exit 128:
`error: missing config key GIT_CONFIG_KEY_0` + `fatal: unable to parse
command-line config`.

**Причина.** В окружении процесса выставлены `GIT_CONFIG_COUNT=1` и
`GIT_CONFIG_VALUE_0=/workspace`, но `GIT_CONFIG_KEY_0` отсутствует; git считает
конфиг из env некорректным и не запускает ни одну команду.

**Проверка.** `env | grep '^GIT_'` показывает COUNT/VALUE без KEY.
Воспроизведено двумя ролями одного цикла: developer (шаг 6) и reviewer (шаг 2),
то есть проблема не в конкретной роли.

**Обход (проверен).** Снять переменные на одну команду:

```sh
env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git -C /workspace status --short
```

или в bash-сессии: `unset GIT_CONFIG_COUNT GIT_CONFIG_VALUE_0`. После этого
developer успешно выполнил status/diff (шаги 7, 9, 12, 16).

**Повторение (цикл 3, инкремент MVP).** Несмотря на скил `git-sandbox`, T-003 и
T-004 снова начали с обычного `git -C /workspace status --short` и получили тот
же exit 128; ревьюер в read-only упал ещё и на `filesystem boundary`. Вывод:
скил не предотвращает первый неудачный вызов — в этом окружении любой git-вызов
надо сразу писать как
`env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`, а в read-only сессии git
не запускать вообще.

**Повторение (цикл 4, T-005 и ревью).** Developer T-005 снова начал с обычного
`git` на шаге 5 и получил exit 128; только на шаге 6 `env | grep '^GIT_'` показал
`GIT_CONFIG_COUNT`/`GIT_CONFIG_VALUE_0` без `KEY_0`. Ревьюер в read-only потратил
шаги 2–7 на `ls`, `git`, `wc` и `cat`, прежде чем перейти к `read`/`glob`. Скил
`git-sandbox` существует, но агент читает `AGENTS.md`, память и *список* скилов, а
не открывает нужный скил до первого bash. Поэтому команда обхода должна стоять в
индексе памяти и в первом же bash-вызове: сначала `env | grep '^GIT_'`, затем
`env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`.

**Границы.** Оркестратор запускает git из своего процесса и проблему не
воспроизводит (bootstrap-коммит 6285e2f сделан им); ломается только git внутри
DSH-сессии агента. Чинить нужно в защищённых путях (обёртка / `dsh/`) задачей
типа `sdlc`; в задачах приложения использовать обход из скила `git-sandbox`.
