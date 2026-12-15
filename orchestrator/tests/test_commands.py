import contextlib
import io
from pathlib import Path

from aidevteam.commands import dispatch_in

FAKE_OPENCODE = str(Path(__file__).parent / "fake_opencode")
FAKE_DSH = str(Path(__file__).parent / "fake_dsh")


def run(repo, *argv):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = dispatch_in(repo, argv[0], list(argv[1:]))
    return code, buf.getvalue()


def test_status(repo):
    code, out = run(repo, "status")
    assert code == 0
    assert "001-mvp" in out and "pending" in out


def test_next_shows_increment(repo):
    code, out = run(repo, "next")
    assert code == 0
    assert "T-001" in out and "T-002" in out and "T-003" not in out


def test_list_tasks_grouped(repo):
    code, out = run(repo, "list", "tasks")
    assert code == 0
    assert "Сейчас в работе" in out and "Бэклог" in out and "T-003" in out


def test_show_task(repo):
    code, out = run(repo, "show", "task", "T-001")
    assert code == 0
    assert "Критерии приёмки" in out and "GET /health" in out
    assert run(repo, "show", "task", "T-999")[0] == 1


def test_show_task_prints_plain_list_without_checkboxes(repo):
    f = repo / "specs" / "001-mvp" / "tasks.md"
    f.write_text(
        f.read_text(encoding="utf-8").replace(
            "- [ ] GET /health отвечает 200",
            "- GET /health отвечает 200\n- [x] legacy критерий",
        ),
        encoding="utf-8",
    )
    code, out = run(repo, "show", "task", "T-001")
    assert code == 0
    assert "    - GET /health отвечает 200" in out
    assert "    - legacy критерий" in out
    assert "[ ]" not in out and "[x]" not in out
    # legacy-задача со старым чекбоксом в файле тоже без [ ] в выводе
    code, out = run(repo, "show", "task", "T-002")
    assert code == 0
    assert "    - CRUD функций хранилища покрыт тестами" in out
    assert "[ ]" not in out


def test_add_task_creates_draft(repo):
    code, out = run(repo, "add", "task", "Новая фича")
    assert code == 0 and "D-001" in out
    assert list((repo / "specs" / "inbox").glob("D-001-*.md"))


def test_log_empty(repo):
    code, out = run(repo, "log")
    assert code == 0 and "цикл" in out.lower()


def test_doctor_reports_missing_roles(repo, monkeypatch):
    monkeypatch.setenv("AIDEVTEAM_OPENCODE_BIN", FAKE_OPENCODE)
    code, out = run(repo, "doctor")
    assert code == 1  # в фикстуре нет .opencode/agent/*
    assert "нет роли" in out


def test_doctor_ok_with_roles(repo, monkeypatch):
    monkeypatch.setenv("AIDEVTEAM_OPENCODE_BIN", FAKE_OPENCODE)
    agents = repo / ".opencode" / "agent"
    agents.mkdir(parents=True)
    for role in ("analyst", "planner", "developer", "reviewer"):
        (agents / f"{role}.md").write_text("---\ndescription: x\n---\n")
    code, out = run(repo, "doctor")
    assert code == 0
    assert "Все обязательные компоненты на месте" in out


def test_doctor_inside_docker_skips_docker_check(repo, monkeypatch):
    monkeypatch.setenv("AIDEVTEAM_OPENCODE_BIN", FAKE_OPENCODE)
    monkeypatch.setenv("AIDEVTEAM_IN_DOCKER", "1")
    agents = repo / ".opencode" / "agent"
    agents.mkdir(parents=True)
    for role in ("analyst", "planner", "developer", "reviewer"):
        (agents / f"{role}.md").write_text("---\ndescription: x\n---\n")
    code, out = run(repo, "doctor")
    assert code == 0, out
    assert "запуск в контейнере" in out


def test_add_story_creates_story_draft(repo):
    code, out = run(repo, "add", "story", "Как пользователь, я хочу экспорт")
    assert code == 0
    assert "kind: story" in out and "КИ" in out
    from aidevteam.tasks import load_drafts

    d = load_drafts(repo)[0]
    assert d.kind == "story"


def _dsh_project(repo: Path) -> None:
    (repo / "aidevteam.toml").write_text(
        '[agents]\nbackend = "dsh"\n\n'
        '[agents.dsh]\nversion = "0.2.2-rc.1"\n',
        encoding="utf-8",
    )
    (repo / ".env").write_text("DEEPSEEK_API_KEY=test-key\n", encoding="utf-8")
    roles = repo / "dsh" / "roles"
    roles.mkdir(parents=True)
    for role in ("analyst", "planner", "developer", "reviewer"):
        (roles / f"{role}.yml").write_text("- id: system-prompt\n", encoding="utf-8")


def test_doctor_dsh_ok(repo, monkeypatch):
    _dsh_project(repo)
    monkeypatch.setenv("AIDEVTEAM_DSH_BIN", FAKE_DSH)
    code, out = run(repo, "doctor")
    assert code == 0, out
    assert "состав роли analyst" in out
    assert "ключ DEEPSEEK_API_KEY найден" in out


def test_doctor_dsh_reports_missing_role(repo, monkeypatch):
    _dsh_project(repo)
    (repo / "dsh" / "roles" / "reviewer.yml").unlink()
    monkeypatch.setenv("AIDEVTEAM_DSH_BIN", FAKE_DSH)
    code, out = run(repo, "doctor")
    assert code == 1
    assert "нет оверлея" in out


def test_doctor_dsh_reports_version_mismatch(repo, monkeypatch):
    _dsh_project(repo)
    (repo / "aidevteam.toml").write_text(
        '[agents]\nbackend = "dsh"\n\n'
        '[agents.dsh]\nversion = "9.9.9"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("AIDEVTEAM_DSH_BIN", FAKE_DSH)
    code, out = run(repo, "doctor")
    assert code == 1
    assert "ожидается 9.9.9" in out


def test_run_rejects_unknown_backend(repo):
    (repo / "aidevteam.toml").write_text(
        '[agents]\nbackend = "nope"\n', encoding="utf-8"
    )
    code, out = run(repo, "run")
    assert code == 1
    assert "opencode или dsh" in out


# --- T-024: move с полными ID, неоднозначностью, пустым каскадом и откатом --


def _snapshot(repo):
    return {
        p: p.read_text(encoding="utf-8")
        for p in sorted((repo / "specs").glob("*/tasks.md"))
    }


def test_move_full_id_commits_only_target_spec(dup_repo):
    from aidevteam import gitops

    before = _snapshot(dup_repo)
    code, out = run(dup_repo, "move", "003-tma/T-006", "current")
    assert code == 0, out
    assert "003-tma/T-006" in out
    subject = gitops.run_git(dup_repo, "log", "-1", "--format=%s").strip()
    assert subject.startswith("docs(specs):")
    assert "003-tma/T-006" in subject
    files = gitops.run_git(
        dup_repo, "show", "--name-only", "--format=", "HEAD"
    ).split()
    assert files == ["specs/003-tma/tasks.md"]
    assert gitops.run_git(dup_repo, "status", "--porcelain") == ""
    # одноимённая задача другой спеки не тронута
    assert (dup_repo / "specs" / "001-mvp" / "tasks.md").read_text(
        encoding="utf-8"
    ) == before[dup_repo / "specs" / "001-mvp" / "tasks.md"]


def test_move_ambiguous_short_id_lists_candidates(dup_repo):
    from aidevteam import gitops

    before = _snapshot(dup_repo)
    head = gitops.head_sha(dup_repo)
    code, out = run(dup_repo, "move", "T-001", "backlog")
    assert code == 1
    assert "001-mvp/T-001" in out and "003-tma/T-001" in out
    assert "уточните спеку" in out
    assert head == gitops.head_sha(dup_repo)
    assert gitops.run_git(dup_repo, "status", "--porcelain") == ""
    assert _snapshot(dup_repo) == before


def test_move_unknown_full_id_changes_nothing(dup_repo):
    from aidevteam import gitops

    before = _snapshot(dup_repo)
    head = gitops.head_sha(dup_repo)
    code, out = run(dup_repo, "move", "009-nope/T-001", "current")
    assert code == 1 and "009-nope" in out and "не найдена" in out
    code, out = run(dup_repo, "move", "003-tma/T-099", "backlog")
    assert code == 1 and "T-099" in out
    assert gitops.head_sha(dup_repo) == head
    assert _snapshot(dup_repo) == before


def test_move_empty_cascade_returns_one(dup_repo):
    from aidevteam import gitops
    from aidevteam.tasks import mark_done, resolve_task

    mark_done(resolve_task(dup_repo, "003-tma/T-005"))
    path = dup_repo / "specs" / "003-tma" / "tasks.md"
    before = path.read_text(encoding="utf-8")
    dirty = gitops.dirty_paths(dup_repo)
    head = gitops.head_sha(dup_repo)
    code, out = run(dup_repo, "move", "003-tma/T-005", "backlog")
    assert code == 1
    assert "нечего переносить" in out
    assert path.read_text(encoding="utf-8") == before
    assert gitops.dirty_paths(dup_repo) == dirty
    assert gitops.head_sha(dup_repo) == head


def test_move_usage_mentions_full_id(repo):
    code, out = run(repo, "move")
    assert code == 1
    assert "<spec>/<T-ID>" in out and "уникален" in out


def test_move_rollback_on_lint(repo):
    from aidevteam import gitops

    path = repo / "specs" / "001-mvp" / "tasks.md"
    before = path.read_text(encoding="utf-8")
    head = gitops.head_sha(repo)
    # T-003 зависит от T-002, а after T-001 ставит его раньше — линт против
    code, out = run(repo, "move", "T-003", "after", "T-001")
    assert code == 1, out
    assert "откачено" in out
    assert path.read_text(encoding="utf-8") == before
    assert gitops.run_git(repo, "status", "--porcelain") == ""
    assert gitops.head_sha(repo) == head


def test_move_rollback_on_commit_error(repo, monkeypatch):
    from aidevteam import gitops

    path = repo / "specs" / "001-mvp" / "tasks.md"
    before = path.read_text(encoding="utf-8")
    head = gitops.head_sha(repo)

    def boom(*args, **kwargs):
        raise RuntimeError("git commit: тестовая ошибка")

    monkeypatch.setattr(gitops, "_commit", boom)
    code, out = run(repo, "move", "T-003", "current")
    assert code == 2, out
    assert "перенос отменён" in out and "Traceback" not in out
    assert path.read_text(encoding="utf-8") == before
    # staged-изменений после отката нет, ветка не двигалась
    assert gitops.run_git(repo, "status", "--porcelain") == ""
    assert gitops.head_sha(repo) == head


def test_move_rollback_on_unexpected_error(repo, monkeypatch):
    from aidevteam import gitops, tasks as taskmod

    path = repo / "specs" / "001-mvp" / "tasks.md"
    before = path.read_text(encoding="utf-8")

    def boom(root, ref, bucket):
        path.write_text(before + "\nслужебный мусор\n", encoding="utf-8")
        raise RuntimeError("неожиданный сбой")

    monkeypatch.setattr(taskmod, "move_task", boom)
    code, out = run(repo, "move", "T-003", "current")
    assert code == 2, out
    assert "перенос отменён" in out and "Traceback" not in out
    assert path.read_text(encoding="utf-8") == before
    assert gitops.run_git(repo, "status", "--porcelain") == ""


def test_move_unique_short_id_still_commits(repo):
    from aidevteam import gitops

    code, out = run(repo, "move", "T-003", "current")
    assert code == 0, out
    assert "001-mvp/T-003" in out
    subject = gitops.run_git(repo, "log", "-1", "--format=%s").strip()
    assert subject.startswith("docs(specs):")


def test_move_after_with_full_ids(dup_repo):
    from aidevteam import gitops
    from aidevteam.tasks import load_tasks

    # T-006 переезжает из бэклога 003-tma за якорь T-005 — порядок и линт целы
    code, out = run(dup_repo, "move", "003-tma/T-006", "after", "003-tma/T-005")
    assert code == 0, out
    files = gitops.run_git(
        dup_repo, "show", "--name-only", "--format=", "HEAD"
    ).split()
    assert files == ["specs/003-tma/tasks.md"]
    tma = {t.id: t for t in load_tasks(dup_repo) if t.spec == "003-tma"}
    assert [t.id for t in load_tasks(dup_repo) if t.spec == "003-tma"] == [
        "T-001", "T-005", "T-006",
    ]
    assert tma["T-006"].bucket == "current"
