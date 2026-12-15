from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from aidevteam.config import Config


@dataclass
class GateResult:
    name: str
    ok: bool
    detail: str = ""


def check_protected(changed: list[str], task_types: set[str], cfg: Config) -> GateResult:
    if "sdlc" in task_types:
        return GateResult("защита путей", True, "sdlc-задача: изменения SDLC разрешены")
    hits = [
        p for p in changed
        if any(p == prot.rstrip("/") or p.startswith(prot) for prot in cfg.protected_paths)
    ]
    if hits:
        return GateResult("защита путей", False, f"задеты защищённые пути: {', '.join(hits[:5])}")
    return GateResult("защита путей", True, "дифф не трогает защищённые пути")


def check_learn_paths(changed: list[str]) -> GateResult:
    bad = [
        p for p in changed
        if not (
            (p.startswith("app/memory/") or p.startswith("app/skills/"))
            and p.endswith(".md")
        )
    ]
    if bad:
        return GateResult(
            "LEARN-пути", False,
            f"LEARN может писать только markdown в app/memory|skills: {bad[:3]}",
        )
    return GateResult("LEARN-пути", True)


def run_command(name: str, cmd: list[str], cwd: Path, timeout: int) -> GateResult:
    try:
        res = subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return GateResult(name, False, str(exc)[:200])
    detail = (res.stdout + res.stderr).strip()[-300:]
    return GateResult(name, res.returncode == 0, detail)


def npm_gates(app_dir: Path, timeout: int) -> list[GateResult]:
    pkg = app_dir / "package.json"
    if not pkg.exists():
        return [GateResult("гейты приложения", True, "приложения ещё нет")]
    scripts = json.loads(pkg.read_text(encoding="utf-8")).get("scripts", {})
    results = []
    if "test" in scripts:
        results.append(run_command("npm test", ["npm", "test", "--silent"], app_dir, timeout))
    if "lint" in scripts:
        results.append(run_command("npm run lint", ["npm", "run", "lint", "--silent"], app_dir, timeout))
    return results or [GateResult("гейты приложения", True, "нет скриптов test/lint")]


PYTHON_MARKERS = ("pyproject.toml", "setup.py", "requirements.txt")


def is_python_app(app_dir: Path) -> bool:
    if not app_dir.is_dir():
        return False
    if any((app_dir / marker).exists() for marker in PYTHON_MARKERS):
        return True
    return any(
        p.suffix == ".py" and ".venv" not in p.parts and "site-packages" not in p.parts
        for p in app_dir.rglob("*.py")
    )


def app_python(app_dir: Path) -> str:
    """Интерпретатор приложения: его собственный venv, если он здесь запускается."""
    for rel in (".venv/bin/python", "venv/bin/python"):
        candidate = app_dir / rel
        if candidate.exists() and _interpreter_runs(candidate):
            return str(candidate)
    return sys.executable


def _interpreter_runs(python: Path) -> bool:
    """venv, собранный на другой ОС (macOS-venv в Linux-контейнере), не запускается."""
    try:
        res = subprocess.run(
            [str(python), "-c", "import sys"], capture_output=True, timeout=10
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return res.returncode == 0


def _python_tests(app_dir: Path) -> list[str]:
    found = sorted(
        p for p in app_dir.rglob("test_*.py")
        if ".venv" not in p.parts and "site-packages" not in p.parts
    )
    return [str(p.relative_to(app_dir)) for p in found]


def _ruff_configured(app_dir: Path) -> bool:
    if (app_dir / "ruff.toml").exists() or (app_dir / ".ruff.toml").exists():
        return True
    pyproject = app_dir / "pyproject.toml"
    return pyproject.exists() and "[tool.ruff" in pyproject.read_text(encoding="utf-8")


def python_gates(app_dir: Path, timeout: int) -> list[GateResult]:
    """pytest по найденным тестам и ruff, если он настроен в приложении."""
    python = app_python(app_dir)
    results: list[GateResult] = []
    tests = _python_tests(app_dir)
    if tests:
        results.append(
            run_command("pytest", [python, "-m", "pytest", "-q", *tests], app_dir, timeout)
        )
    if _ruff_configured(app_dir):
        results.append(
            run_command("ruff check", [python, "-m", "ruff", "check", "."], app_dir, timeout)
        )
    return results or [GateResult("гейты приложения", True, "тестов и линтера нет")]


def app_gates(app_dir: Path, timeout: int) -> list[GateResult]:
    """Гейты приложения по его стеку: npm (package.json) или Python."""
    if (app_dir / "package.json").exists():
        return npm_gates(app_dir, timeout)
    if is_python_app(app_dir):
        return python_gates(app_dir, timeout)
    return [GateResult("гейты приложения", True, "приложения ещё нет")]


def smoke_python(app_dir: Path, timeout: int = 60) -> GateResult:
    """Smoke без токенов и сети: синтаксическая сборка всех .py приложения."""
    return run_command(
        "smoke: compileall",
        [app_python(app_dir), "-m", "compileall", "-q", "."],
        app_dir, timeout,
    )


def app_smoke(app_dir: Path, timeout: int = 60) -> GateResult:
    """Smoke по стеку: HTTP /health у npm-приложения или compileall у Python."""
    if (app_dir / "package.json").exists():
        return smoke_http(app_dir, timeout)
    if is_python_app(app_dir):
        return smoke_python(app_dir, timeout)
    return GateResult("smoke", True, "приложения ещё нет")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


SMOKE_EMPTY_ENV = (
    "DATABASE_URL",
    "TELEGRAM_BOT_TOKEN",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
)
SMOKE_TAIL_BYTES = 1024
_DSN_RE = re.compile(r"postgres(?:ql)?://\S+", re.IGNORECASE)
_ENV_ASSIGN_RE = re.compile(
    r"(?i)\b(DATABASE_URL|TELEGRAM_BOT_TOKEN|GEMINI_API_KEY|GROQ_API_KEY)\s*=\s*\S+"
)
_TOKEN_RES = (
    re.compile(r"\b\d{6,}:[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\b(?:AIza|gsk_)[A-Za-z0-9_-]{16,}\b"),
)


def _smoke_env(port: int) -> dict[str, str]:
    """Окружение health-only: .env не перезапишет уже заданные пустые ключи."""
    env = {**os.environ, "APP_PORT": str(port), "HOST": "127.0.0.1"}
    for key in SMOKE_EMPTY_ENV:
        env[key] = ""
    return env


def _sanitize_output(text: str) -> str:
    """Убирает из хвоста вывода строки подключения и значения секретов."""
    cleaned = _DSN_RE.sub("postgres://***", text)
    cleaned = _ENV_ASSIGN_RE.sub(r"\1=***", cleaned)
    for token_re in _TOKEN_RES:
        cleaned = token_re.sub("***", cleaned)
    secrets = [os.environ.get(key, "") for key in SMOKE_EMPTY_ENV]
    for value in sorted((v for v in secrets if len(v) >= 4), key=len, reverse=True):
        cleaned = cleaned.replace(value, "***")
    return cleaned


def _read_tail(stream, max_bytes: int = SMOKE_TAIL_BYTES) -> str:
    try:
        stream.flush()
        stream.seek(0, os.SEEK_END)
        size = stream.tell()
        stream.seek(max(0, size - max_bytes))
        data = stream.read(max_bytes)
    except (OSError, ValueError):
        return ""
    text = _sanitize_output(data.decode("utf-8", errors="replace")).strip()
    return text[-max_bytes:]


def _early_exit_detail(code: int, tail: str) -> str:
    suffix = f": {tail}" if tail else " (вывод пуст)"
    return f"процесс dev завершился до готовности (код возврата {code}){suffix}"


def _timeout_detail(timeout: int, tail: str) -> str:
    suffix = f"; хвост вывода: {tail}" if tail else "; вывод пуст"
    return f"/health не ответил 200 за {timeout}s{suffix}"


def _group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _signal_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _terminate_group(proc: subprocess.Popen, grace: float = 2.0) -> None:
    """Гарантированно завершает процесс и всю его группу: SIGTERM, затем SIGKILL."""
    pgid = proc.pid
    _signal_group(pgid, signal.SIGTERM)
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        proc.poll()
        if not _group_alive(pgid):
            break
        time.sleep(0.02)
    if _group_alive(pgid):
        _signal_group(pgid, signal.SIGKILL)
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            proc.poll()
            if not _group_alive(pgid):
                break
            time.sleep(0.02)
    try:
        proc.wait(timeout=1)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass


def _wait_port_free(port: int, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while True:
        with socket.socket() as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return
            except OSError:
                pass
        if time.monotonic() >= deadline:
            return
        time.sleep(0.02)


def _smoke_attempt(app_dir: Path, port: int, timeout: int) -> GateResult:
    with tempfile.TemporaryFile() as log:
        proc = subprocess.Popen(
            ["npm", "run", "dev"],
            cwd=app_dir,
            env=_smoke_env(port),
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                code = proc.poll()
                if code is not None:
                    return GateResult(
                        "smoke", False, _early_exit_detail(code, _read_tail(log))
                    )
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/health", timeout=2
                    ) as r:
                        if r.status == 200:
                            return GateResult("smoke", True, f"/health → 200 (порт {port})")
                except (urllib.error.URLError, OSError):
                    time.sleep(0.2)
            code = proc.poll()
            if code is not None:
                return GateResult(
                    "smoke", False, _early_exit_detail(code, _read_tail(log))
                )
            return GateResult("smoke", False, _timeout_detail(timeout, _read_tail(log)))
        finally:
            _terminate_group(proc)
            _wait_port_free(port)


def smoke_http(app_dir: Path, timeout: int = 60) -> GateResult:
    """Поднять `npm run dev` на свободном порту и дождаться GET /health → 200.

    Dev получает пустые секреты и DATABASE_URL, поэтому локальный app/.env не
    включает бота и Postgres. При раннем выходе или таймауте готовности — ровно
    один повтор на новом свободном порту; после каждой попытки группа процессов
    завершается, а порт освобождается.
    """
    pkg = app_dir / "package.json"
    if not pkg.exists():
        return GateResult("smoke", True, "приложения ещё нет")
    scripts = json.loads(pkg.read_text(encoding="utf-8")).get("scripts", {})
    if "dev" not in scripts:
        return GateResult("smoke", True, "нет скрипта dev")
    used_ports: set[int] = set()
    last: GateResult | None = None
    for attempt in (1, 2):
        port = _free_port()
        while port in used_ports:
            port = _free_port()
        used_ports.add(port)
        result = _smoke_attempt(app_dir, port, timeout)
        if result.ok:
            if attempt > 1:
                result = GateResult(result.name, True, f"{result.detail}, попытка {attempt}")
            return result
        last = GateResult(result.name, False, f"попытка {attempt}/2: {result.detail}")
    assert last is not None
    return last


def sdlc_gates(root: Path, timeout: int) -> list[GateResult]:
    """Усиленные гейты для sdlc:-задач — оркестратор должен остаться живым."""
    return [
        run_command(
            "тесты оркестратора",
            [sys.executable, "-m", "pytest", "-q", "tests"],
            root / "orchestrator", timeout,
        ),
        run_command(
            "smoke aidevteam --version",
            [sys.executable, "-m", "aidevteam", "--version"],
            root, 60,
        ),
    ]
