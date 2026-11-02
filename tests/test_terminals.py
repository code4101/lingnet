import json
import os

import pytest

from lingnet import terminals as module
from lingnet.errors import LingnetError, NotDelivered, NotInTerminal, Uncertain
from lingnet.terminals import Terminals
from lingnet.store import Store
from lingnet.terminal_backends.iterm2 import ITerm2Backend
from lingnet.terminal_backends import iterm2


@pytest.fixture
def claude_dir(tmp_path, monkeypatch):
    (tmp_path / "sessions").mkdir()
    (tmp_path / "projects" / "-repo").mkdir(parents=True)
    # 模拟 macOS 时不能在真实 Windows 进程上执行 os.kill(pid, 0)。
    monkeypatch.setattr(module, '_alive', lambda pid: pid in (os.getpid(), os.getppid()))
    monkeypatch.setattr('claude_agent_sdk.list_sessions', lambda **kwargs: [])
    monkeypatch.setattr(iterm2, "_iterm_sessions", lambda pids: {pid: f"UUID-{pid}" for pid in pids})
    monkeypatch.setattr(ITerm2Backend, "order", lambda self: [(f"UUID-{os.getpid()}", ""), (f"UUID-{os.getppid()}", "")])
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
    # 没有终端组的平台：活进程照样列出，都不在终端里
    assert [(i["session_id"], i["control"]) for i in Terminals(claude_dir, platform="linux").list()] == [("s-live", "")]
    assert Terminals(claude_dir, platform="linux").label == ""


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
    monkeypatch.setattr(ITerm2Backend, "control", lambda self, item, action, parts, submit: calls.append((item["iterm"], action, parts, submit)) or "ok")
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
    monkeypatch.setattr(ITerm2Backend, "order", lambda self: [(f"UUID-{second}", "◐ 数据平台 (claude)"), (f"UUID-{first}", "")])
    t = Terminals(claude_dir, platform="darwin")
    assert t.label == "iTerm2"
    items = t.list()
    assert [(i["session_id"], i["name"], i["control"]) for i in items] == [("s-b", "数据平台", "iterm"), ("s-a", "测试", "iterm")]
    # 标签已关掉（iTerm2 里找不到）的不在终端里，排最后、不能操作
    monkeypatch.setattr(ITerm2Backend, "order", lambda self: [(f"UUID-{first}", "")])
    items = Terminals(claude_dir, platform="darwin").list()
    assert [(i["session_id"], i["control"]) for i in items] == [("s-a", "iterm"), ("s-b", "")]
    # 程序拉起的 claude -p 继承了标签的 ITERM_SESSION_ID，也不算在终端里
    register(claude_dir, first, "s-a", startedAt=1, entrypoint="sdk-cli")
    items = Terminals(claude_dir, platform="darwin").list()
    assert [i["control"] for i in items] == ["", ""]
    with pytest.raises(NotInTerminal, match="不在终端里"):
        Terminals(claude_dir, platform="darwin").send("s-a", [{"text": "hi"}])
    # Windows：终端里开的（cli）在前、能操作，程序拉起的排后、只能看
    t = Terminals(claude_dir, platform="win32")
    assert t.label == "控制台"
    assert [(i["session_id"], i["control"]) for i in t.list()] == [("s-b", "console"), ("s-a", "")]


def test_windows_console_types_into_cli_session(claude_dir, monkeypatch):
    from lingnet import winconsole
    calls = []
    register(claude_dir, os.getpid(), 'local-live', entrypoint='cli')
    monkeypatch.setattr(winconsole, 'call', lambda *args: calls.append(args) or 'ok')
    Terminals(claude_dir, platform='win32').send('local-live', [{'text': 'hello'}], submit=False)
    assert calls == [(os.getpid(), 'type', ['\x1b[200~hello\x1b[201~'], False)]


def test_iterm_not_queried_when_no_cc_in_iterm(claude_dir, monkeypatch):
    """没有一个 CC 在 iTerm2 里时不跑 AppleScript（否则会把没开的 iTerm2 拉起来）。"""
    register(claude_dir, os.getpid(), 's-bg')
    monkeypatch.setattr(iterm2, "_iterm_sessions", lambda pids: {})
    monkeypatch.setattr(ITerm2Backend, "order", lambda self: pytest.fail("不该问 iTerm2"))
    assert [i["control"] for i in Terminals(claude_dir, platform="darwin").list()] == [""]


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


def test_send_request_is_not_replayed_after_response_loss_or_restart(claude_dir, monkeypatch):
    db = claude_dir / 'lingnet.db'
    calls = []
    monkeypatch.setattr(Terminals, '_control', lambda *args: calls.append(args))
    parts = [{'text': '同一消息'}, {'path': '/image.png'}]
    first = Terminals(claude_dir, store=Store(db))
    first.send('session', parts, request_id='one-send')
    # 模拟客户端没有收到成功回包，服务重建后用原提交 ID 重试。
    second = Terminals(claude_dir, store=Store(db))
    second.send('session', parts, request_id='one-send')
    assert len(calls) == 1
    with pytest.raises(LingnetError, match='不同消息'):
        second.send('session', [{'text': '改过的消息'}], request_id='one-send')
    second.send('session', parts, request_id='intentional-new-send')
    assert len(calls) == 2


def test_uncertain_write_is_never_retried_automatically(claude_dir, monkeypatch):
    calls = []
    def uncertain(*args):
        calls.append(args)
        raise OSError('模拟已写入终端，但回执丢失')
    monkeypatch.setattr(Terminals, '_control', uncertain)
    t = Terminals(claude_dir, store=Store(claude_dir / 'lingnet.db'))
    with pytest.raises(OSError):
        t.send('session', [{'text': 'hello'}], request_id='uncertain')
    with pytest.raises(Uncertain, match='确定没发出去再重发'):
        t.send('session', [{'text': 'hello'}], request_id='uncertain')
    assert len(calls) == 1


def test_failure_before_typing_can_retry_same_request(claude_dir, monkeypatch):
    """找不到窗口、没权限这类输入前的失败，文字没进终端：同一编号直接重试，不会被当成已发过。"""
    calls = []

    def flaky(*args):
        calls.append(args)
        if len(calls) == 1:
            raise NotDelivered('iTerm2 里找不到这个会话的窗口')
        return 'ok'

    monkeypatch.setattr(Terminals, '_control', flaky)
    t = Terminals(claude_dir, store=Store(claude_dir / 'lingnet.db'))
    with pytest.raises(NotDelivered):
        t.send('session', [{'text': 'hello'}], request_id='retry-me')
    t.send('session', [{'text': 'hello'}], request_id='retry-me')
    t.send('session', [{'text': 'hello'}], request_id='retry-me')  # 成功后再提交同一编号不会重发
    assert len(calls) == 2


def test_iterm_script_receives_session_and_text(monkeypatch):
    """会话 id、动作、要输入的文字都作为 osascript 参数传进去（漏传时 AppleScript 报 item 1 of {}）。"""
    from lingnet.terminal_backends import iterm2
    seen = {}

    def fake_run(cmd, **kwargs):
        seen['cmd'] = cmd
        return type('P', (), {'returncode': 0, 'stdout': 'ok\n', 'stderr': ''})()

    monkeypatch.setattr(iterm2.subprocess, 'run', fake_run)
    backend = iterm2.ITerm2Backend('darwin')
    backend.control({'control': 'iterm', 'iterm': 'UUID-1'}, 'type', ['你好'], True)
    assert seen['cmd'] == ['osascript', '-', 'UUID-1', 'type', '1', '你好']


