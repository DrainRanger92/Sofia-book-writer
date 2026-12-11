# Sofia-book-writer

Проект на AI-native SDLC `aidevteam`: оркестратор ведёт работу циклами
ANALYZE → PLAN → EXECUTE → REVIEW → VERIFY → LEARN → VERSION → COMMIT.
Бэкенд агентов — DSH headless, модели идут через подписку OpenCode Go.
Первая задача — проработать `specs/product.md`.

## Структура

- `orchestrator/` — Python-пакет `aidevteam` (цикл, гейты, задачи, git).
- `dsh/roles/` — оверлеи четырёх ролей и маршрут `opencode-go` для DSH.
- `specs/product.md` — vision; `specs/001-product/` — первая спека.
- `app/` — пока только каркас (AGENTS.md, memory, skills); кода нет.

## Подготовка

```sh
cp .env.example .env     # вставить OPENCODE_GO_API_KEY (из ~/.hermes/.env)
./aidevteam doctor       # обязательные компоненты
./aidevteam status
./aidevteam run --dry-run
```

`.env` в `.gitignore`; в репозитории только `.env.example`.
Модель всех ролей — `opencode-go/deepseek-v4.1-flash`, effort дефолтный
провайдера. `doctor` показывает отсутствие `DEEPSEEK_API_KEY` как опциональное
предупреждение — для этого проекта он не используется.

## Работа

```sh
./aidevteam run           # ровно один цикл текущего инкремента
./aidevteam watch         # повторять циклы, пока есть работа
./aidevteam add task "…" --desc "…"
./aidevteam move T-NNN current
```

Защищённые пути (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`,
wrapper `aidevteam`) меняются только задачами типа `sdlc`.
