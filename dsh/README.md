# DSH-бэкенд aidevteam

Здесь лежат оверлеи ролей для headless-профиля DSH. Оркестратор вызывает:

```sh
dsh --profile headless \
    --patch dsh/roles/<role>.yml \
    --patch .aidevteam/dsh/model-<role>.yml \
    --permission-mode danger-full-access \
    --approval-policy never \
    --json -
```

## Контракт оверлея

| Строка | Что задаёт | Почему так |
|---|---|---|
| `system-prompt` | `personaPrefix` — текст роли | `@deepseek-ai/dsh-persona` нельзя монтировать глобально: он конфликтует с персоной промпт-реестра и падает |
| `tool-fs` | `read`, `write`, `edit`, `applyPatch` | analyst/planner пишут артефакты specs/ и память, developer — код (плюс `specs/product.md` по явной задаче), reviewer — только читает; `config` строки заменяется целиком, поэтому `applyPatch` повторяется |
| `tool-subagent` | `disabled: true` | роли не делегируют дальше |
| `tool-subagent-fork` | `disabled: true` | то же для fork-варианта |
| `tool-workflow` | `disabled: true` | роли не запускают workflow |
| `llm-pi-ai` | кастомный маршрут `opencode-go` | ключ подписки не идёт во встроенный `deepseek-official`: endpoint Go требует заголовок `x-opencode-session`, который встроенный адаптер не шлёт |

Маршрут `opencode-go`: `api: openai-completions`, база
`https://opencode.ai/inference/go/openai/v1`, ключ из `OPENCODE_GO_API_KEY`
через `apiKeyEnv`. Заголовок `x-opencode-session` — постоянный идентификатор
сессии в конфиге (не секрет); динамическая сессия DSH сейчас не поддерживается.

Ревьюер запускается с `--permission-mode read-only` (`agents.dsh.reviewer_permission_mode`):
`git diff` читает, но запись блокирует песочница. Дополнительно `cycle.py`
сравнивает worktree до и после ревью и падает, если файлы изменились.

Идентификаторы строк — часть API патчей DSH. Они собраны только в этих YAML,
в Python их нет. При обновлении DSH `aidevteam doctor` поднимает композицию через
`--dump-config` и проверяет строки, персону и права ролей.

## Модель

В `aidevteam.toml` одна запись на все роли:

```toml
[agents.models]
default = "opencode-go/deepseek-v4.1-flash"
```

Оркестратор пишет `.aidevteam/dsh/model-<role>.yml` (строку
`agent-default-model` с полями `provider` и `model`) и передаёт его вторым
`--patch`. `reasoningEffort` не задан — работает дефолт провайдера.

## Проверка вручную

```sh
dsh --profile headless --patch dsh/roles/analyst.yml --dump-config
```

Ожидаемо: `system-prompt.personaPrefix` содержит текст аналитика, у `tool-fs`
`write: true` и `edit: true`, в дампе есть маршрут `opencode-go`.

## Обновление DSH

Версия пиннится в `aidevteam.toml` (`[agents.dsh] version`) и в Docker-образе.
После обновления: `./aidevteam doctor`, при переименовании строк — правка только
YAML в этом каталоге, затем `pytest`.
