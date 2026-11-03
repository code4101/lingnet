import subprocess

import pytest

from lingnet.codesync import CodeSync, SyncError
from lingnet.platform import GenericPlatform


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def repos(tmp_path):
    origin = tmp_path / "origin.git"
    git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    clones = []
    for name in ("a", "b"):
        path = tmp_path / name
        git(tmp_path, "clone", "-q", str(origin), str(path))
        git(path, "config", "user.email", "t@t"), git(path, "config", "user.name", name)
        git(path, "checkout", "-q", "-B", "main")
        clones.append(path)
    a, b = clones
    (a / "f.txt").write_text("1\n2\n3\n")
    git(a, "add", "-A"), git(a, "commit", "-qm", "init"), git(a, "push", "-q", "origin", "main")
    git(b, "pull", "-q", "origin", "main")
    return origin, a, b


def make(path, updated=None):
    sync = CodeSync(GenericPlatform(), lambda: "设备", on_updated=lambda: (updated.append(1), "重启")[1] if updated is not None else "", repo=path)
    sync.test = lambda: ""
    sync.check = lambda: ""
    return sync


def run(sync):
    sync._run()
    return sync.last


def test_local_change_committed_and_pushed(repos):
    origin, a, b = repos
    (a / "new.txt").write_text("x")
    last = run(make(a))
    assert last["ok"] and "推送到 GitHub" in last["notes"]
    assert git(a, "status", "--porcelain") == "" and git(origin, "log", "-1", "--format=%s").startswith("chore: 设备")


def test_remote_update_pulled_and_restarts(repos):
    origin, a, b = repos
    (b / "f.txt").write_text("1\n2\n3\n4\n")
    git(b, "commit", "-qam", "b"), git(b, "push", "-q", "origin", "main")
    updated = []
    last = run(make(a, updated))
    assert last["ok"] and last["effect"] == "重启" and updated
    assert (a / "f.txt").read_text() == "1\n2\n3\n4\n"


def test_both_sides_merge_and_push(repos):
    origin, a, b = repos
    (b / "f.txt").write_text("0\n1\n2\n3\n")
    git(b, "commit", "-qam", "b"), git(b, "push", "-q", "origin", "main")
    (a / "f.txt").write_text("1\n2\n3\n4\n")
    assert run(make(a))["ok"]
    assert (a / "f.txt").read_text() == "0\n1\n2\n3\n4\n"
    assert git(origin, "rev-parse", "main") == git(a, "rev-parse", "HEAD")


def test_conflict_resolved_by_ai(repos):
    origin, a, b = repos
    (b / "f.txt").write_text("1\nB\n3\n")
    git(b, "commit", "-qam", "b"), git(b, "push", "-q", "origin", "main")
    (a / "f.txt").write_text("1\nA\n3\n")
    sync = make(a)

    def resolve(prompt):
        assert "f.txt" in prompt
        (a / "f.txt").write_text("1\nA\nB\n3\n")
        git(a, "add", "f.txt")
        return "两边都保留"
    sync.ask_ai = resolve
    last = run(sync)
    assert last["ok"] and "两边都保留" in last["notes"]
    assert git(origin, "show", "main:f.txt") == "1\nA\nB\n3"


def test_unresolved_conflict_rolls_back_without_push(repos):
    origin, a, b = repos
    (b / "f.txt").write_text("1\nB\n3\n")
    git(b, "commit", "-qam", "b"), git(b, "push", "-q", "origin", "main")
    remote = git(origin, "rev-parse", "main")
    (a / "f.txt").write_text("1\nA\n3\n")
    sync = make(a)
    sync.ask_ai = lambda prompt: "没解决"
    last = run(sync)
    assert not last["ok"] and "冲突" in last["error"]
    assert git(origin, "rev-parse", "main") == remote
    assert not (a / ".git" / "MERGE_HEAD").exists() and (a / "f.txt").read_text() == "1\nA\n3\n"
    assert git(a, "status", "--porcelain") == ""


def test_status_counts(repos):
    origin, a, b = repos
    (a / "f.txt").write_text("changed")
    view = make(a).status(refresh=True)
    assert view["available"] and view["changed"] == 1 and view["ahead"] == 0 and view["behind"] == 0


def test_run_when_idle_waits_then_runs_detached(tmp_path):
    import sys
    import time
    from lingnet.codesync import run_when_idle
    marker = tmp_path / "ran"
    state = {"busy": True}
    run_when_idle(GenericPlatform(), f'"{sys.executable}" -c "open(r\'{marker}\', \'w\').write(\'ok\')"', lambda: state["busy"], poll=0.1)
    time.sleep(0.5)
    assert not marker.exists()
    state["busy"] = False
    for _ in range(50):
        if marker.exists():
            break
        time.sleep(0.1)
    assert marker.read_text() == "ok"


def test_broken_remote_code_is_not_applied(repos):
    origin, a, b = repos
    (b / "f.txt").write_text("broken")
    git(b, "commit", "-qam", "b"), git(b, "push", "-q", "origin", "main")
    head = git(a, "rev-parse", "HEAD")
    updated = []
    sync = make(a, updated)
    sync.check = lambda: "IndentationError: expected an indented block"
    last = run(sync)
    assert not last["ok"] and "加载失败" in last["error"] and not updated
    assert git(a, "rev-parse", "HEAD") == head and (a / "f.txt").read_text() == "1\n2\n3\n"


def test_check_imports_lingnet_from_repo():
    from lingnet.codesync import REPO
    assert CodeSync(GenericPlatform(), lambda: "设备", repo=REPO).check() == ""
