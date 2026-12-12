import subprocess
from pathlib import Path

import pytest


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
    ).stdout


TASKS_MD = """# Задачи — Записная книжка, MVP

## Текущий инкремент

### T-001: Каркас приложения
- тип: app
- статус: pending
- зависит: —

**Описание**
Каркас Express + TypeScript, эндпоинт GET /health.

**Критерии приёмки**
- [ ] GET /health отвечает 200

### T-002: Модель заметки и хранилище
- тип: app
- статус: pending
- зависит: T-001

**Описание**
JSON-хранилище заметок, слой repository.

**Критерии приёмки**
- [ ] CRUD функций хранилища покрыт тестами

## Бэклог

### T-003: Поиск по заметкам
- тип: app
- статус: pending
- зависит: T-002

**Описание**
Поиск по тексту и тегам.

**Критерии приёмки**
- [ ] GET /api/notes?q= фильтрует результат
"""


TASKS_TMA = """# Задачи — TMA

## Текущий инкремент

### T-001: HTTP-сервер
- тип: app
- статус: pending
- зависит: —

**Описание**
Один node:http сервер и /health.

**Критерии приёмки**
- [ ] GET /health отвечает 200

### T-005: Статика TMA
- тип: app
- статус: pending
- зависит: T-001

**Описание**
Статика с SPA-fallback.

**Критерии приёмки**
- [ ] / отдаёт index.html

## Бэклог

### T-006: Идемпотентность API
- тип: app
- статус: pending
- зависит: T-005

**Описание**
Ключи идемпотентности запросов.

**Критерии приёмки**
- [ ] повтор с тем же ключом не создаёт вторую запись
"""

# T-006 уже done в 001-mvp: короткий ID повторяется между спеками
TASKS_MD_DUP = TASKS_MD.replace(
    "\n## Бэклог\n",
    """
### T-006: Отложенная расшифровка
- тип: app
- статус: done
- зависит: T-002

**Описание**
Готовая задача с тем же ID, что и в 003-tma.

**Критерии приёмки**
- [x] текст ждёт выбора главы
"""
    "\n## Бэклог\n",
)


def _seed_repo(root: Path) -> Path:
    root.mkdir()
    git(root, "init", "-b", "main")
    git(root, "config", "user.name", "Test User")
    git(root, "config", "user.email", "test@example.com")
    (root / "specs" / "inbox").mkdir(parents=True)
    (root / "app" / "memory" / "facts").mkdir(parents=True)
    (root / "app" / "memory" / "decisions").mkdir()
    (root / "app" / "skills").mkdir()
    (root / "specs" / "product.md").write_text("# Записная книжка\n", encoding="utf-8")
    (root / "app" / "memory" / "MEMORY.md").write_text("# Память\n", encoding="utf-8")
    return root


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root = _seed_repo(tmp_path / "sdlc")
    (root / "specs" / "001-mvp").mkdir()
    (root / "specs" / "001-mvp" / "tasks.md").write_text(TASKS_MD, encoding="utf-8")
    git(root, "add", "-A")
    git(root, "commit", "-m", "seed")
    return root


@pytest.fixture
def dup_repo(tmp_path: Path) -> Path:
    """Две спеки, в которых T-001/T-002/T-006 повторяются (как в проекте)."""
    root = _seed_repo(tmp_path / "sdlc-dup")
    (root / "specs" / "001-mvp").mkdir()
    (root / "specs" / "001-mvp" / "tasks.md").write_text(TASKS_MD_DUP, encoding="utf-8")
    (root / "specs" / "003-tma").mkdir()
    (root / "specs" / "003-tma" / "tasks.md").write_text(TASKS_TMA, encoding="utf-8")
    git(root, "add", "-A")
    git(root, "commit", "-m", "seed")
    return root
