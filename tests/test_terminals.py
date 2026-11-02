import json
import os

import pytest

from lingnet import terminals as module
from lingnet.errors import LingnetError, NotDelivered, Uncertain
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
    items = Terminals(claude_dir, platform="darwin", mode="iterm2").list()
    assert [(i["session_id"], i["iterm"], i["status"]) for i in items] == [("s-live", f"UUID-{os.getpid()}", "busy")]


def test_rename_persists_without_touching_claude_registration(claude_dir):
    register(claude_dir, os.getpid(), 's-live', entrypoint='cli')
    registration = claude_dir / 'sessions' / f'{os.getpid()}.json'
    before = registration.read_bytes()
    db = claude_dir / 'lingnet.db'
    t = Terminals(claude_dir, platform='win32', store=Store(db))
    assert t.rename('s-live', '  工作区会话  ')['name'] == '工作区会话'
    # 模拟重建服务；CC 自己更新登记和标题也不能覆盖人工名称。
    register(claude_dir, os.getpid(), 's-live', name='自动标题', entrypoint='cli')
    assert Terminals(claude_dir, platform='win32', store=Store(db)).list()[0]['name'] == '工作区会话'
    assert json.loads(before)['name'] == '测试'
    assert json.loads(registration.read_bytes())['name'] == '自动标题'
    for name in (' ', 'a\nb', 'x' * 201):
        with pytest.raises(LingnetError):
            t.rename('s-live', name)
    with pytest.raises(LookupError):
        t.rename('missing', '无效')


def test_exited_terminal_remains_readable_after_registration_removed(claude_dir):
    register(claude_dir, os.getpid(), 's-closed', entrypoint='cli')
    path = claude_dir / 'projects' / '-repo' / 's-closed.jsonl'
    path.write_text(json.dumps({'type': 'user', 'message': {'content': '机器人问题'}}) + '\n', encoding='utf8')
    db = claude_dir / 'lingnet.db'
    t = Terminals(claude_dir, platform='win32', store=Store(db))
    assert t.list(include_closed=True)[0]['control'] == 'console'
    (claude_dir / 'sessions' / f'{os.getpid()}.json').unlink()
    restored = Terminals(claude_dir, platform='win32', store=Store(db))
    item = restored.list(include_closed=True)[0]
    assert item['session_id'] == 's-closed' and item['history'] and not item['control']
    assert item['pid'] < 0
    assert restored.items('s-closed')['items'][0]['text'] == '机器人问题'
    restored.rename('s-closed', '已结束的机器人会话')
    assert restored.list(include_closed=True)[0]['name'] == '已结束的机器人会话'


def test_recovers_named_legacy_session_without_live_process(claude_dir, monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr('claude_agent_sdk.list_sessions', lambda **kwargs: [
        SimpleNamespace(session_id='legacy', custom_title='研发机器人', cwd=str(claude_dir),
                        last_modified=20, created_at=10),
        SimpleNamespace(session_id='automation', custom_title=None),
    ])
    t = Terminals(claude_dir, platform='win32', store=Store(claude_dir / 'lingnet.db'))
    assert [(i['session_id'], i['name'], i['history']) for i in t.list(include_closed=True)] == [
        ('legacy', '研发机器人', True),
    ]


def test_items_tail_then_incremental_and_notices(claude_dir):
    path = claude_dir / "projects" / "-repo" / "s1.jsonl"
    lines = [
        {"type": "user", "timestamp": "2026-10-30T01:00:00Z", "message": {"content": "你好"}},
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]}},
        {"type": "user", "isSidechain": True, "message": {"content": "子 agent 的不显示"}},
        {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "a.txt"}]}},
    ]
    path.write_text("".join(json.dumps(line) + "\n" for line in lines))
    t = Terminals(claude_dir, platform="darwin", mode="iterm2")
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
    t = Terminals(claude_dir, platform="darwin", mode="iterm2")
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
    items = Terminals(claude_dir, platform="darwin", mode="iterm2").list()
    assert [(i["session_id"], i["name"], i["background"]) for i in items] == [("s-b", "数据平台", False), ("s-a", "测试", False)]
    # 标签已关掉（iTerm2 里找不到）的算后台，排最后、不能操作
    monkeypatch.setattr(ITerm2Backend, "order", lambda self: [(f"UUID-{first}", "")])
    items = Terminals(claude_dir, platform="darwin", mode="iterm2").list()
    assert [(i["session_id"], i["control"], i["background"]) for i in items] == [("s-a", "iterm", False), ("s-b", "", True)]
    # 程序拉起的 claude -p 继承了标签的 ITERM_SESSION_ID，也算后台
    register(claude_dir, first, "s-a", startedAt=1, entrypoint="sdk-cli")
    items = Terminals(claude_dir, platform="darwin", mode="iterm2").list()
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
    t = Terminals(claude_dir, platform="darwin", mode="iterm2")
    page = t.items("s1")
    assert [i["text"] for i in page["items"]] == ["问3", "答3-0", "答3-1"]
    assert page["offset"] == path.stat().st_size - len('{"type": "us')
    seen = [page["items"]]
    while page["start"]:
        page = t.items("s1", before=page["start"])
        seen.insert(0, page["items"])
    assert [i["text"] for chunk in seen for i in chunk][::3] == ["问0", "问1", "问2", "问3"]


def test_default_is_local_even_on_mac_and_does_not_call_iterm(claude_dir, monkeypatch):
    def forbidden(*args):
        raise AssertionError('普通版不应调用 iTerm2')
    monkeypatch.setattr(ITerm2Backend, 'order', forbidden)
    register(claude_dir, os.getpid(), 'mac-local', entrypoint='cli')
    t = Terminals(claude_dir, platform='darwin')
    assert t.describe()['kind'] == 'local'
    item = t.list()[0]
    assert item['backend'] == 'local' and item['control'] == '' and item['iterm'] == ''


def test_local_uses_configured_cwd_and_windows_console(claude_dir, monkeypatch):
    from types import SimpleNamespace
    from lingnet.terminal_backends.local import LocalBackend
    from lingnet import winconsole
    calls = []
    monkeypatch.setattr('lingnet.terminal_backends.local.shutil.which', lambda name: 'claude.exe')
    monkeypatch.setattr('lingnet.terminal_backends.local.subprocess.Popen',
                        lambda args, **kwargs: calls.append((args, kwargs)) or SimpleNamespace(pid=123))
    config = {'cwd': str(claude_dir), 'terminal_mode': 'local'}
    t = Terminals(claude_dir, platform='win32', config=lambda: config)
    token = t.backend.open(config['cwd'])
    assert token['pid'] == 123
    assert calls[0][0][1:] == ['--session-id', token['session_id']]
    assert t.backend.matches({'pid': 456, 'session_id': token['session_id']}, token)
    assert not t.backend.matches({'pid': 123, 'session_id': 'another'}, token)
    assert calls[0][1]['cwd'] == str(claude_dir)
    register(claude_dir, os.getpid(), 'local-live', entrypoint='cli')
    monkeypatch.setattr(winconsole, 'call', lambda *args: calls.append(args) or 'ok')
    t.send('local-live', [{'text': 'hello'}], submit=False)
    assert calls[-1] == (os.getpid(), 'type', ['\x1b[200~hello\x1b[201~'], False)
    assert isinstance(t.backend, LocalBackend)


def test_explicit_iterm_mode_is_separate_and_rejects_windows(claude_dir):
    from lingnet.terminal_backends import create_backend
    assert Terminals(claude_dir, platform='darwin', mode='iterm2').describe()['kind'] == 'iterm2'
    adapter = create_backend('iterm2', 'win32')
    assert not adapter.describe()['supported']
    with pytest.raises(LingnetError, match='未知终端版本'):
        create_backend('auto', 'darwin')


def test_mode_changes_are_explicit_and_history_stays_shared(claude_dir):
    cfg = {'terminal_mode': 'local'}
    t = Terminals(claude_dir, platform='darwin', config=lambda: cfg)
    assert t.backend.kind == 'local'
    cfg['terminal_mode'] = 'iterm2'
    assert t.backend.kind == 'iterm2'
    cfg['terminal_mode'] = 'local'
    assert t.backend.kind == 'local'


def test_http_schema_rejects_cross_version_transport(claude_dir):
    from pydantic import TypeAdapter, ValidationError
    from lingnet.api import TerminalSession
    register(claude_dir, os.getpid(), 'schema', entrypoint='cli')
    item = Terminals(claude_dir, platform='win32').list()[0]
    schema = TypeAdapter(TerminalSession)
    assert schema.validate_python(item).backend == 'local'
    with pytest.raises(ValidationError):
        schema.validate_python({**item, 'control': 'iterm', 'iterm': 'UUID'})
    assert schema.validate_python({**item, 'backend': 'iterm2', 'control': 'iterm', 'iterm': 'UUID'}).backend == 'iterm2'


def test_manual_creation_is_saved_before_launch_and_survives_failure(claude_dir, monkeypatch):
    from lingnet.terminal_backends.local import LocalBackend
    store = Store(claude_dir / 'lingnet.db')
    ids = []
    monkeypatch.setattr(LocalBackend, 'describe', lambda self: {'available': True})

    def fail_launch(self, cwd, session_id=None, resume=False):
        assert session_id in store.manual_terminal_ids()  # 启动之前就已持久保存。
        ids.append(session_id)
        raise OSError('模拟启动失败')

    monkeypatch.setattr(LocalBackend, 'open', fail_launch)
    t = Terminals(claude_dir, platform='win32', store=store, config=lambda: {'cwd': str(claude_dir)})
    with pytest.raises(OSError):
        t.create([])
    # 全新服务实例，无进程登记、无 CC 历史文件，入口仍然存在。
    restored = Terminals(claude_dir, platform='win32', store=Store(claude_dir / 'lingnet.db'))
    [item] = restored.list(include_closed=True)
    assert item['session_id'] == ids[0] and item['manual'] and item['history']


def test_manual_sessions_survive_scan_failure_and_history_limit(claude_dir, monkeypatch):
    from types import SimpleNamespace
    store = Store(claude_dir / 'lingnet.db')
    store.remember_manual_terminal({'session_id': 'manual-old', 'name': '保留会话', 'cwd': str(claude_dir),
                                    'started_at': 1, 'updated_at': 2, 'backend': 'local'})
    # SDK 最近一百条里没有它，也不能把它从目录移除。
    monkeypatch.setattr('claude_agent_sdk.list_sessions', lambda **kwargs: [
        SimpleNamespace(session_id=f'auto-{i}', custom_title=None) for i in range(100)
    ])
    assert Terminals(claude_dir, store=store).list(include_closed=True)[0]['session_id'] == 'manual-old'

    def broken_scan(**kwargs):
        raise RuntimeError('模拟 SDK 不可用')

    monkeypatch.setattr('claude_agent_sdk.list_sessions', broken_scan)
    items = Terminals(claude_dir, store=Store(claude_dir / 'lingnet.db')).list(include_closed=True)
    assert len(items) == 1 and items[0]['manual'] and items[0]['name'] == '保留会话'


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


def test_duplicate_new_session_request_returns_original_session(claude_dir, monkeypatch):
    from lingnet.terminal_backends.local import LocalBackend
    opened = []
    monkeypatch.setattr(LocalBackend, 'describe', lambda self: {'available': True})
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    def open_session(self, cwd, session_id=None, resume=False):
        opened.append(session_id)
        register(claude_dir, os.getpid(), session_id, entrypoint='cli')
        return {'session_id': session_id}
    monkeypatch.setattr(LocalBackend, 'open', open_session)
    t = Terminals(claude_dir, platform='win32', store=Store(claude_dir / 'lingnet.db'),
                  config=lambda: {'cwd': str(claude_dir)})
    first = t.create([], request_id='create-once')
    second = t.create([], request_id='create-once')
    assert first['session_id'] == second['session_id']
    assert len(opened) == 1


def test_explicit_delete_removes_entry_without_stopping_cc_or_deleting_history(claude_dir, monkeypatch):
    from types import SimpleNamespace
    register(claude_dir, os.getpid(), 'user-session', entrypoint='cli')
    registration = claude_dir / 'sessions' / f'{os.getpid()}.json'
    transcript = claude_dir / 'projects' / '-repo' / 'user-session.jsonl'
    transcript.write_text('{"type":"user","message":{"content":"保留历史"}}\n', encoding='utf8')
    store = Store(claude_dir / 'lingnet.db')
    t = Terminals(claude_dir, platform='win32', store=store)
    assert t.list(include_closed=True)
    store.remember_manual_terminal(t.list()[0])
    t.delete('user-session')
    t.delete('user-session')  # 重复删除幂等。
    monkeypatch.setattr('claude_agent_sdk.list_sessions', lambda **kwargs: [
        SimpleNamespace(session_id='user-session', custom_title='自动扫描旧入口')
    ])
    restored = Terminals(claude_dir, platform='win32', store=Store(claude_dir / 'lingnet.db'))
    assert restored.list(include_closed=True) == []
    # 在途的旧列表落盘也不能复活已删除入口。
    store.remember_terminals([{'session_id': 'user-session', 'name': '旧请求'}])
    assert store.terminal_sessions() == []
    assert 'user-session' not in store.manual_terminal_ids()
    assert registration.exists() and transcript.exists()
    assert restored.items('user-session')['items'][0]['text'] == '保留历史'


def test_groups_follow_origin_not_liveness_and_manual_tabs_stay_first(claude_dir):
    register(claude_dir, os.getpid(), 'human', entrypoint='cli', startedAt=20)
    register(claude_dir, os.getppid(), 'delegate', entrypoint='sdk-cli', startedAt=1)
    db = claude_dir / 'lingnet.db'
    t = Terminals(claude_dir, platform='win32', store=Store(db))
    items = t.list(include_closed=True)
    assert [(i['session_id'], i['manual']) for i in items] == [('human', True), ('delegate', False)]
    (claude_dir / 'sessions' / f'{os.getpid()}.json').unlink()
    restored = Terminals(claude_dir, platform='win32', store=Store(db)).list(include_closed=True)
    assert [(i['session_id'], i['manual']) for i in restored] == [('human', True), ('delegate', False)]
    assert restored[0]['history'] and restored[0]['started_at'] == 20
    (claude_dir / 'sessions' / f'{os.getppid()}.json').unlink()
    ended = Terminals(claude_dir, platform='win32', store=Store(db)).list(include_closed=True)
    assert [(i['session_id'], i['manual'], i['history']) for i in ended] == [
        ('human', True, True), ('delegate', False, True),
    ]


def test_explicit_manual_origin_survives_sdk_entrypoint_metadata(claude_dir):
    register(claude_dir, os.getpid(), 'human-created', entrypoint='sdk-cli')
    store = Store(claude_dir / 'lingnet.db')
    store.remember_manual_terminal({'session_id': 'human-created', 'name': '人工任务',
                                    'cwd': str(claude_dir), 'started_at': 1, 'updated_at': 2})
    [item] = Terminals(claude_dir, platform='win32', store=store).list(include_closed=True)
    assert item['manual'] and item['background']


def test_iterm_mode_creates_in_background_not_new_tab(claude_dir, monkeypatch):
    """iTerm2 版只镜像已有标签；新建会话在后台终端里跑，可直接发消息。"""
    from lingnet.terminal_backends.local import LocalBackend
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    monkeypatch.setattr(LocalBackend, 'describe', lambda self: {'available': True})
    monkeypatch.setattr(ITerm2Backend, 'order', lambda self: [])
    monkeypatch.setattr(ITerm2Backend, 'control', lambda *a: pytest.fail('不该经过 iTerm2'))
    typed = []
    monkeypatch.setattr(LocalBackend, 'owned', lambda self: {os.getpid()})
    monkeypatch.setattr(LocalBackend, 'control', lambda self, item, action, parts, submit: typed.append((item['session_id'], parts, submit)) or 'ok')

    def open_session(self, cwd, session_id=None, resume=False):
        assert not resume
        register(claude_dir, os.getpid(), session_id, entrypoint='cli')
        return {'pid': os.getpid(), 'session_id': session_id}

    monkeypatch.setattr(LocalBackend, 'open', open_session)
    t = Terminals(claude_dir, platform='darwin', mode='iterm2', store=Store(claude_dir / 'lingnet.db'),
                  config=lambda: {'cwd': str(claude_dir)})
    found = t.create([{'text': '你好'}])
    assert found['backend'] == 'local' and found['control'] == 'pty' and found['manual']
    assert typed == [(found['session_id'], [module.paste('你好')], True)]


def test_send_to_ended_session_resumes_in_background(claude_dir, monkeypatch):
    from lingnet.terminal_backends.local import LocalBackend
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    store = Store(claude_dir / 'lingnet.db')
    sid = 'ended-1'
    project = claude_dir / 'projects' / 'p'
    project.mkdir(parents=True)
    (project / f'{sid}.jsonl').write_text('')
    store.remember_manual_terminal({'session_id': sid, 'name': '旧会话', 'cwd': str(claude_dir),
                                    'backend': 'local', 'started_at': 1, 'updated_at': 2})
    opened, typed = [], []
    monkeypatch.setattr(LocalBackend, 'owned', lambda self: {os.getpid()} if opened else set())
    monkeypatch.setattr(LocalBackend, 'control', lambda self, item, action, parts, submit: typed.append(parts) or 'ok')

    def open_session(self, cwd, session_id=None, resume=False):
        opened.append((cwd, session_id, resume))
        register(claude_dir, os.getpid(), session_id, entrypoint='cli')
        return {'pid': os.getpid(), 'session_id': session_id}

    monkeypatch.setattr(LocalBackend, 'open', open_session)
    t = Terminals(claude_dir, platform='darwin', mode='iterm2', store=store, config=lambda: {})
    monkeypatch.setattr(ITerm2Backend, 'order', lambda self: [])
    [item] = t.list(include_closed=True)
    assert item['history']
    t.send(sid, [{'text': '接着问'}], request_id='r1')
    assert opened == [(str(claude_dir), sid, True)]
    assert typed == [[module.paste('接着问')]]
    [item] = t.list(include_closed=True)
    assert not item.get('history') and item['control'] == 'pty' and item['name'] == '旧会话'
