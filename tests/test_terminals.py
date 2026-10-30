import json
import os

import pytest

from lingnet import terminals as module
from lingnet.errors import LingnetError
from lingnet.terminals import Terminals


@pytest.fixture
def claude_dir(tmp_path, monkeypatch):
    (tmp_path / "sessions").mkdir()
    (tmp_path / "projects" / "-repo").mkdir(parents=True)
    monkeypatch.setattr(module.sys, "platform", "darwin")
    monkeypatch.setattr(module, "_iterm_sessions", lambda pids: {pid: f"UUID-{pid}" for pid in pids})
    return tmp_path


def register(claude_dir, pid, session_id, **extra):
    data = {"pid": pid, "sessionId": session_id, "kind": "interactive", "name": "测试", "status": "busy",
            "statusUpdatedAt": 2, **extra}
    (claude_dir / "sessions" / f"{pid}.json").write_text(json.dumps(data))


def test_lists_only_live_interactive_sessions(claude_dir):
    register(claude_dir, os.getpid(), "s-live")
    register(claude_dir, 999999, "s-dead")
    register(claude_dir, os.getppid(), "s-bg", kind="background")
    items = Terminals(claude_dir).list()
    assert [(i["session_id"], i["iterm"], i["status"]) for i in items] == [("s-live", f"UUID-{os.getpid()}", "busy")]


def test_items_tail_then_incremental_and_notices(claude_dir):
    path = claude_dir / "projects" / "-repo" / "s1.jsonl"
    lines = [
        {"type": "user", "timestamp": "2026-10-30T01:00:00Z", "message": {"content": "你好"}},
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]}},
        {"type": "user", "isSidechain": True, "message": {"content": "子 agent 的不显示"}},
        {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "a.txt"}]}},
    ]
    path.write_text("".join(json.dumps(line) + "\n" for line in lines))
    t = Terminals(claude_dir)
    first = t.items("s1")
    assert [i["kind"] for i in first["items"]] == ["user", "tool", "tool_result"]
    notice = {"type": "user", "message": {"content": "<task-notification><status>failed</status><summary>跑挂了</summary></task-notification>"}}
    with path.open("a") as file:
        file.write(json.dumps(notice) + "\n" + '{"type": "assistant", "mess')  # 最后一行还没写完
    second = t.items("s1", first["offset"])
    assert second["items"] == [{"kind": "result", "text": "后台任务失败：跑挂了", "error": True}]
    with path.open("a") as file:
        file.write('age": {"content": [{"type": "text", "text": "好了"}]}}\n')
    assert t.items("s1", second["offset"])["items"] == [{"kind": "text", "text": "好了"}]
    with pytest.raises(LookupError):
        t.items("../x")


def test_send_uses_bracketed_paste_and_keys(claude_dir, monkeypatch):
    register(claude_dir, os.getpid(), "s-live")
    calls = []
    monkeypatch.setattr(Terminals, "_iterm", lambda self, sid, action, payload="": calls.append((sid, action, payload)) or "ok")
    t = Terminals(claude_dir)
    t.send("s-live", "第一行\n第二行")
    t.key("s-live", "esc")
    assert calls == [("s-live", "submit", "\x1b[200~第一行\n第二行\x1b[201~"), ("s-live", "type", "\x1b")]
    with pytest.raises(LingnetError):
        t.key("s-live", "rm -rf")
