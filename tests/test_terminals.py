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
    monkeypatch.setattr(Terminals, "_iterm_order", lambda self: [(f"UUID-{os.getpid()}", ""), (f"UUID-{os.getppid()}", "")])
    return tmp_path


def register(claude_dir, pid, session_id, **extra):
    data = {"pid": pid, "sessionId": session_id, "kind": "interactive", "name": "测试", "status": "busy",
            "statusUpdatedAt": 2, **extra}
    (claude_dir / "sessions" / f"{pid}.json").write_text(json.dumps(data))


def test_lists_only_live_interactive_sessions(claude_dir):
    register(claude_dir, os.getpid(), "s-live")
    register(claude_dir, 999999, "s-dead")
    register(claude_dir, os.getppid(), "s-bg", kind="background")
    items = Terminals(claude_dir, platform="darwin").list()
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
    t = Terminals(claude_dir, platform="darwin")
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


def test_send_pastes_parts_in_order_and_keys(claude_dir, monkeypatch):
    """文字与图片路径按顺序各粘贴一段（图片路径由 Claude Code 转成 [Image #N]），最后回车；按键只认白名单。"""
    register(claude_dir, os.getpid(), "s-live")
    calls = []
    monkeypatch.setattr(Terminals, "_iterm", lambda self, target, action, parts, submit: calls.append((target, action, parts, submit)) or "ok")
    t = Terminals(claude_dir, platform="darwin")
    t.send("s-live", [{"text": "看这张图"}, {"path": "/tmp/a b.png"}, {"text": "第一行\n第二行"}])
    t.key("s-live", "esc")
    uuid = f"UUID-{os.getpid()}"
    assert calls == [
        (uuid, "type", ["\x1b[200~看这张图\x1b[201~", "\x1b[200~/tmp/a\\ b.png\x1b[201~", "\x1b[200~第一行\n第二行\x1b[201~"], True),
        (uuid, "type", ["\x1b"], False),
    ]
    with pytest.raises(LingnetError):
        t.key("s-live", "rm -rf")


def test_order_follows_iterm_tabs_and_windows_console(claude_dir, monkeypatch):
    first, second = os.getpid(), os.getppid()
    register(claude_dir, first, "s-a", startedAt=1)
    register(claude_dir, second, "s-b", startedAt=2, entrypoint="cli")
    monkeypatch.setattr(Terminals, "_iterm_order", lambda self: [(f"UUID-{second}", "◐ 数据平台 (claude)"), (f"UUID-{first}", "")])
    items = Terminals(claude_dir, platform="darwin").list()
    assert [(i["session_id"], i["name"], i["background"]) for i in items] == [("s-b", "数据平台", False), ("s-a", "测试", False)]
    # 标签已关掉（iTerm2 里找不到）的算后台，排最后、不能操作
    monkeypatch.setattr(Terminals, "_iterm_order", lambda self: [(f"UUID-{first}", "")])
    items = Terminals(claude_dir, platform="darwin").list()
    assert [(i["session_id"], i["control"], i["background"]) for i in items] == [("s-a", "iterm", False), ("s-b", "", True)]
    # 程序拉起的 claude -p 继承了标签的 ITERM_SESSION_ID，也算后台
    register(claude_dir, first, "s-a", startedAt=1, entrypoint="sdk-cli")
    items = Terminals(claude_dir, platform="darwin").list()
    assert [(i["session_id"], i["background"]) for i in items] == [("s-a", True), ("s-b", True)]
    # Windows：终端里开的（cli）在前、能操作，程序拉起的排后、只能看；各自按开启先后
    items = Terminals(claude_dir, platform="win32").list()
    assert [(i["session_id"], i["control"]) for i in items] == [("s-b", "console"), ("s-a", "")]


def test_items_page_backwards_by_whole_turns(claude_dir, monkeypatch):
    """首屏只读最近一页，往上翻用 before 取更早的；每页从一轮你发的消息开始，不把一轮拆开。"""
    monkeypatch.setattr(module, "PAGE_ITEMS", 3)
    monkeypatch.setattr(module, "CHUNK", 64)  # 小块，覆盖跨块拼行
    path = claude_dir / "projects" / "-repo" / "s1.jsonl"
    turns = [[{"type": "user", "message": {"content": f"问{n}"}}]
             + [{"type": "assistant", "message": {"content": [{"type": "text", "text": f"答{n}-{k}"}]}} for k in range(2)]
             for n in range(4)]
    path.write_text("".join(json.dumps(line, ensure_ascii=False) + "\n" for turn in turns for line in turn) + '{"type": "us')
    t = Terminals(claude_dir, platform="darwin")
    page = t.items("s1")
    assert [i["text"] for i in page["items"]] == ["问3", "答3-0", "答3-1"]
    assert page["offset"] == path.stat().st_size - len('{"type": "us')
    seen = [page["items"]]
    while page["start"]:
        page = t.items("s1", before=page["start"])
        seen.insert(0, page["items"])
    assert [i["text"] for chunk in seen for i in chunk][::3] == ["问0", "问1", "问2", "问3"]


def test_create_returns_at_once_and_reports_progress(claude_dir, monkeypatch):
    import threading

    from lingnet.terminals import Terminals

    terms = Terminals(claude_dir, platform="darwin")
    gate, sent = threading.Event(), []

    def slow_open(parts):
        gate.wait(5)
        sent.append(parts)
        return {"pid": 42, "session_id": "s-new"}

    monkeypatch.setattr(terms, "_open_and_send", slow_open)
    token = terms.create([{"text": "hi"}])["token"]
    assert terms.creating() == [{"token": token, "started_at": terms.creating()[0]["started_at"], "pid": None,
                                 "session_id": "", "error": "", "done": False}]
    gate.set()
    for _ in range(50):
        if terms.creating()[0]["done"]:
            break
        threading.Event().wait(0.05)
    entry = terms.creating()[0]
    assert (entry["pid"], entry["session_id"], entry["error"], sent) == (42, "s-new", "", [[{"text": "hi"}]])


def test_create_failure_is_reported_not_raised(claude_dir, monkeypatch):
    import threading

    from lingnet.errors import LingnetError
    from lingnet.terminals import Terminals

    terms = Terminals(claude_dir, platform="darwin")

    def fail(parts):
        raise LingnetError("没有按时启动")

    monkeypatch.setattr(terms, "_open_and_send", fail)
    terms.create([])
    for _ in range(50):
        if terms.creating()[0]["done"]:
            break
        threading.Event().wait(0.05)
    assert terms.creating()[0]["error"] == "没有按时启动"
