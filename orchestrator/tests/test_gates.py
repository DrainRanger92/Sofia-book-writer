import json
import os
import socket
import sys
import time

from aidevteam.config import Config
from aidevteam.gates import (
    app_gates,
    app_python,
    app_smoke,
    check_learn_paths,
    check_protected,
    npm_gates,
    run_command,
    smoke_http,
)


def test_smoke_no_app(tmp_path):
    assert smoke_http(tmp_path).ok


def test_smoke_ok(tmp_path):
    (tmp_path / "package.json").write_text(json.dumps({
        "scripts": {"dev": (
            "node -e \"require('http').createServer((q,s)=>s.end('ok'))"
            ".listen(process.env.APP_PORT)\""
        )}
    }))
    res = smoke_http(tmp_path, timeout=30)
    assert res.ok, res.detail


def test_smoke_dev_dies(tmp_path):
    (tmp_path / "package.json").write_text(json.dumps({"scripts": {"dev": "false"}}))
    res = smoke_http(tmp_path, timeout=15)
    assert not res.ok


def _fake_app(tmp_path, dev_js: str):
    (tmp_path / "dev.js").write_text(dev_js, encoding="utf-8")
    (tmp_path / "package.json").write_text(
        json.dumps({"scripts": {"dev": "node dev.js"}})
    )


def _port_free(port: int) -> bool:
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def _wait_gone(pid: int, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return True
        time.sleep(0.02)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return True
    return False


def test_smoke_ignores_dotenv_with_secrets(tmp_path):
    (tmp_path / ".env").write_text(
        "DATABASE_URL=postgres://user:pass@127.0.0.1:1/sofia\n"
        "TELEGRAM_BOT_TOKEN=123:local-token\n"
        "GEMINI_API_KEY=local-gemini-key\n"
        "GROQ_API_KEY=local-groq-key\n",
        encoding="utf-8",
    )
    _fake_app(tmp_path, """
const http = require('http');
try { process.loadEnvFile('.env'); } catch {}
for (const key of ['DATABASE_URL', 'TELEGRAM_BOT_TOKEN', 'GEMINI_API_KEY', 'GROQ_API_KEY']) {
  if (process.env[key]) { console.error(key + ' is set'); process.exit(3); }
}
if (process.env.HOST !== '127.0.0.1' || !process.env.APP_PORT) {
  console.error('bad HOST/APP_PORT'); process.exit(4);
}
http.createServer((req, res) => {
  if (req.url === '/health') { res.statusCode = 200; res.end('ok'); }
  else { res.statusCode = 404; res.end(); }
}).listen(Number(process.env.APP_PORT), process.env.HOST);
""")
    res = smoke_http(tmp_path, timeout=30)
    assert res.ok, res.detail


def test_smoke_early_exit_reports_code_tail_without_secrets(tmp_path):
    (tmp_path / ".env").write_text(
        "DATABASE_URL=postgres://user:secretpass@db.example/sofia\n", encoding="utf-8"
    )
    _fake_app(tmp_path, """
const fs = require('fs');
process.stderr.write('boom ' + fs.readFileSync('.env', 'utf8'));
process.exit(1);
""")
    res = smoke_http(tmp_path, timeout=15)
    assert not res.ok
    assert "boom" in res.detail
    assert "1" in res.detail
    assert "secretpass" not in res.detail
    assert "postgres://user" not in res.detail


def test_smoke_retries_once_on_new_port_then_succeeds(tmp_path):
    _fake_app(tmp_path, """
const fs = require('fs');
const http = require('http');
const runs = fs.existsSync('runs.log')
  ? fs.readFileSync('runs.log', 'utf8').split('\\n').filter(Boolean).length
  : 0;
fs.appendFileSync('runs.log', 'run\\n');
fs.appendFileSync('ports.log', process.env.APP_PORT + '\\n');
if (runs === 0) { console.error('boom-first'); process.exit(1); }
http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); })
  .listen(Number(process.env.APP_PORT), process.env.HOST);
""")
    res = smoke_http(tmp_path, timeout=30)
    assert res.ok, res.detail
    assert len((tmp_path / "runs.log").read_text().splitlines()) == 2
    ports = (tmp_path / "ports.log").read_text().split()
    assert len(ports) == 2 and ports[0] != ports[1]


def test_smoke_gives_up_after_one_retry(tmp_path):
    _fake_app(tmp_path, """
const fs = require('fs');
fs.appendFileSync('runs.log', 'run\\n');
console.error('boom');
process.exit(1);
""")
    res = smoke_http(tmp_path, timeout=15)
    assert not res.ok
    assert "boom" in res.detail and "1" in res.detail
    assert len((tmp_path / "runs.log").read_text().splitlines()) == 2


def test_smoke_terminates_group_and_frees_port(tmp_path):
    success_js = """
const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
fs.appendFileSync('pids.log', [process.pid, process.ppid, child.pid].join('\\n') + '\\n');
fs.appendFileSync('port.log', process.env.APP_PORT + '\\n');
http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); })
  .listen(Number(process.env.APP_PORT), process.env.HOST);
"""
    early_js = """
const fs = require('fs');
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
fs.appendFileSync('pids.log', [process.pid, process.ppid, child.pid].join('\\n') + '\\n');
fs.appendFileSync('port.log', process.env.APP_PORT + '\\n');
console.error('boom');
process.exit(1);
"""
    timeout_js = """
const fs = require('fs');
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
fs.appendFileSync('pids.log', [process.pid, process.ppid, child.pid].join('\\n') + '\\n');
fs.appendFileSync('port.log', process.env.APP_PORT + '\\n');
setInterval(() => {}, 1000);
"""
    scenarios = [
        ("success", success_js, 30, True, 1),
        ("early", early_js, 15, False, 2),
        ("timeout", timeout_js, 1, False, 2),
    ]
    for name, dev_js, timeout, expect_ok, attempts in scenarios:
        app = tmp_path / name
        app.mkdir()
        _fake_app(app, dev_js)
        res = smoke_http(app, timeout=timeout)
        assert res.ok is expect_ok, f"{name}: {res.detail}"
        pids = [int(p) for p in (app / "pids.log").read_text().split()]
        ports = [int(p) for p in (app / "port.log").read_text().split()]
        assert len(ports) == attempts, f"{name}: {ports}"
        for pid in pids:
            assert _wait_gone(pid), f"{name}: остался процесс {pid}"
        for port in ports:
            assert _port_free(port), f"{name}: порт {port} занят"


def test_protected_violation():
    cfg = Config()
    bad = check_protected(["orchestrator/src/aidevteam/cli.py"], {"app"}, cfg)
    assert not bad.ok and "orchestrator/" in bad.detail
    ok = check_protected(["orchestrator/src/aidevteam/cli.py"], {"sdlc"}, cfg)
    assert ok.ok
    ok2 = check_protected(["app/src/index.ts"], {"app"}, cfg)
    assert ok2.ok


def test_learn_paths():
    assert check_learn_paths(["app/memory/facts/x.md", "app/skills/s/SKILL.md"]).ok
    assert not check_learn_paths(["app/src/index.ts"]).ok


def test_run_command_ok(tmp_path):
    res = run_command("true", ["true"], tmp_path, 10)
    assert res.ok


def test_npm_gates_no_app(tmp_path):
    results = npm_gates(tmp_path, 60)
    assert len(results) == 1 and results[0].ok


def test_npm_gates_with_scripts(tmp_path):
    (tmp_path / "package.json").write_text(
        json.dumps({"scripts": {"test": "true", "lint": "false"}})
    )
    results = npm_gates(tmp_path, 60)
    names = {r.name: r.ok for r in results}
    assert names["npm test"] is True and names["npm run lint"] is False


def test_app_gates_python_passing(tmp_path):
    (tmp_path / "pyproject.toml").write_text("[project]\nname = 'x'\nversion = '0.1.0'\n")
    (tmp_path / "test_ok.py").write_text("def test_ok():\n    assert True\n")
    results = app_gates(tmp_path, 120)
    assert [r.name for r in results] == ["pytest"]
    assert results[0].ok, results[0].detail


def test_app_gates_python_failing(tmp_path):
    (tmp_path / "test_bad.py").write_text("def test_bad():\n    assert False\n")
    results = app_gates(tmp_path, 120)
    assert [r.name for r in results] == ["pytest"]
    assert not results[0].ok


def test_app_gates_python_without_tests_or_lint(tmp_path):
    (tmp_path / "main.py").write_text("print('hi')\n")
    results = app_gates(tmp_path, 60)
    assert len(results) == 1 and results[0].ok


def test_app_gates_no_app(tmp_path):
    results = app_gates(tmp_path, 60)
    assert len(results) == 1 and results[0].ok


def test_app_smoke_python_ok(tmp_path):
    (tmp_path / "main.py").write_text("x = 1\n")
    assert app_smoke(tmp_path).ok


def test_app_smoke_python_syntax_error(tmp_path):
    (tmp_path / "main.py").write_text("def broken(:\n")
    res = app_smoke(tmp_path)
    assert not res.ok and "smoke" in res.name


def test_app_python_falls_back_when_venv_does_not_run(tmp_path):
    bindir = tmp_path / ".venv" / "bin"
    bindir.mkdir(parents=True)
    fake = bindir / "python"
    fake.write_text("#!/bin/sh\nexit 1\n")
    fake.chmod(0o755)
    assert app_python(tmp_path) == sys.executable
