import json
import sys

import pytest

from lingnet.chat import codex as codex_module
from lingnet.chat.codex import CodexChat, message_items, tool_call
from lingnet.runtime.codex import codex_app_server_command, codex_command
from tests.test_lingnet import ADMIN, client, lingnet, runs  # noqa: F401  复用节点与应用夹具

URL = "/api/lingnet/admin/chat/codex"

LIVE_EVENTS = [
    {"type": "thread.started", "thread_id": "th-1"},
    {"type": "turn.started"},
    {"type": "item.completed", "item": {"id": "i0", "type": "reasoning", "text": "先看看"}},
    {"type": "item.started", "item": {"id": "i1", "type": "command_execution", "command": "/bin/zsh -lc 'ls / | head -1'",
                                      "aggregated_output": "", "exit_code": None, "status": "in_progress"}},
    {"type": "item.completed", "item": {"id": "i1", "type": "command_execution", "command": "/bin/zsh -lc 'ls / | head -1'",
                                        "aggregated_output": "Applications\n", "exit_code": 0, "status": "completed"}},
    {"type": "item.completed", "item": {"id": "i2", "type": "agent_message", "text": "根目录第一项是 Applications"}},
    {"type": "turn.completed", "usage": {"input_tokens": 10, "output_tokens": 5}},
]


def test_live_items_normalize():
    started = tool_call(LIVE_EVENTS[3]["item"])
    assert started == ({"kind": "tool", "id": "i1", "name": "Bash", "input": {"command": "ls / | head -1"}}, None)
    _, result = tool_call(LIVE_EVENTS[4]["item"])
    assert result == {"kind": "tool_result", "tool_use_id": "i1", "content": "Applications\n", "is_error": False}
    assert message_items(LIVE_EVENTS[2]["item"]) == [{"kind": "thinking", "text": "先看看"}]
    assert message_items({"type": "agent_message", "text": "  "}) == []


def write_history(home):
    session_id = "01a133ed-4e14-7821-b92c-0ae2cb29fa87"
    day = home / "sessions" / "2026" / "10" / "13"
    day.mkdir(parents=True)
    records = [
        {"type": "session_meta", "payload": {"id": session_id, "cwd": "/tmp/work"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context/>"}]}},
        {"type": "event_msg", "payload": {"type": "item_completed", "item": {
            "type": "UserMessage", "content": [{"type": "text", "text": "看下磁盘\n"}, {"type": "local_image", "path": "/nonexistent.png"}]}}},
        {"type": "event_msg", "payload": {"type": "item_completed", "item": {"type": "Reasoning", "summary_text": ["**想一想**"]}}},
        {"type": "event_msg", "payload": {"type": "item_completed", "item": {
            "type": "CommandExecution", "id": "c1", "command": ["/bin/zsh", "-lc", "df -h"], "aggregated_output": "100G",
            "exit_code": 1, "status": "completed"}}},
        {"type": "event_msg", "payload": {"type": "item_completed", "item": {
            "type": "FileChange", "id": "f1", "changes": {"/tmp/a.txt": {"type": "add", "content": "x"}}, "status": "completed"}}},
        {"type": "event_msg", "payload": {"type": "item_completed", "item": {
            "type": "AgentMessage", "content": [{"type": "Text", "text": "还剩 100G"}]}}},
    ]
    (day / f"rollout-2026-10-13T14-22-32-{session_id}.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in records), encoding="utf-8")
    (home / "session_index.jsonl").write_text(json.dumps({"id": session_id, "thread_name": "磁盘空间"}) + "\n")
    return session_id


def test_history_sessions_and_items(lingnet, tmp_path, monkeypatch):
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex")
    session_id = write_history(tmp_path / "codex")
    chat = lingnet.chats["codex"]
    [session] = chat.sessions()
    assert session["session_id"] == session_id and session["title"] == "磁盘空间" and session["cwd"] == "/tmp/work"
    assert chat.session_items(session_id) == [
        {"kind": "user", "text": "看下磁盘"},
        {"kind": "user", "text": "[图片]"},
        {"kind": "thinking", "text": "**想一想**"},
        {"kind": "tool", "id": "c1", "name": "Bash", "input": {"command": "df -h"}},
        {"kind": "tool_result", "tool_use_id": "c1", "content": "100G", "is_error": True},
        {"kind": "tool", "id": "f1", "name": "FileChange", "input": {"file_path": "/tmp/a.txt", "changes": "add /tmp/a.txt"}},
        {"kind": "tool_result", "tool_use_id": "f1", "content": "add /tmp/a.txt", "is_error": False},
        {"kind": "text", "text": "还剩 100G"},
    ]
    with pytest.raises(FileNotFoundError):
        chat.session_items("missing")


#: app-server 里同一轮的通知（v2 协议，字段驼峰），turn/start 之后依次发出
V2_NOTIFICATIONS = [
    {"method": "turn/started", "params": {"turn": {"id": "turn-1", "status": "inProgress"}}},
    {"method": "item/completed", "params": {"item": {"id": "u0", "type": "userMessage", "content": [{"type": "text", "text": "看看根目录"}]}}},
    {"method": "item/completed", "params": {"item": {"id": "i0", "type": "reasoning", "summary": ["先看看"], "content": []}}},
    {"method": "item/started", "params": {"item": {"id": "i1", "type": "commandExecution", "command": "/bin/zsh -lc 'ls / | head -1'",
                                                   "aggregatedOutput": None, "exitCode": None, "status": "inProgress"}}},
    {"method": "item/completed", "params": {"item": {"id": "i1", "type": "commandExecution", "command": "/bin/zsh -lc 'ls / | head -1'",
                                                     "aggregatedOutput": "Applications\n", "exitCode": 0, "status": "completed"}}},
    {"method": "item/completed", "params": {"item": {"id": "i2", "type": "agentMessage", "text": "根目录第一项是 Applications"}}},
    {"method": "thread/tokenUsage/updated", "params": {"tokenUsage": {"total": {"inputTokens": 10, "outputTokens": 5}}}},
    {"method": "turn/completed", "params": {"turn": {"id": "turn-1", "status": "completed"}}},
]

FAKE_APP_SERVER = """
import json, sys
from pathlib import Path
log = Path(sys.argv[1])
log.write_text(" ".join(sys.argv[2:]) + "\\n", encoding="utf-8")
notes = json.loads(sys.argv[-1])
for line in sys.stdin:
    msg = json.loads(line)
    with log.open("a", encoding="utf-8") as f:
        f.write(json.dumps(msg, ensure_ascii=False) + "\\n")
    method, rid = msg.get("method"), msg.get("id")
    if rid is None:
        continue
    result = {}
    if method in ("thread/start", "thread/resume"):
        result = {"thread": {"id": msg["params"].get("threadId") or "th-1"}}
    elif method == "turn/start":
        result = {"turn": {"id": "turn-1", "status": "inProgress"}}
    print(json.dumps({"id": rid, "result": result}), flush=True)
    if method == "turn/start":
        for note in notes:
            print(json.dumps(note, ensure_ascii=False), flush=True)
"""


@pytest.fixture
def fake_codex(tmp_path, monkeypatch):
    """假的 codex app-server：记录命令行和收到的 JSON-RPC，turn/start 后按 V2_NOTIFICATIONS 发通知。"""
    script = tmp_path / "fake_app_server.py"
    log = tmp_path / "codex.log"
    script.write_text(FAKE_APP_SERVER, encoding="utf-8")
    monkeypatch.setattr(CodexChat, "executable", lambda self: "/bin/codex")
    monkeypatch.setattr(codex_module, "codex_app_server_command", lambda executable, **kwargs:
                        [sys.executable, str(script), str(log), *codex_app_server_command(executable, **kwargs)[1:],
                         json.dumps(V2_NOTIFICATIONS, ensure_ascii=False)])
    return log


def stream(client, run_id):
    with client.stream("GET", f"{URL}/runs/{run_id}/events", headers=ADMIN) as response:
        for line in response.iter_lines():
            if line.startswith("data: "):
                event = json.loads(line[6:])
                yield event
                if event["type"] == "done":
                    return


def test_run_streams_codex_events(client, fake_codex):
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "看看根目录"}).json()
    assert run["permission_mode"] == "danger-full-access" and run["ai"] == "codex"
    events = list(stream(client, run["run_id"]))
    assert [e["type"] for e in events] == ["session", "items", "items", "items", "items", "result", "done"]
    assert events[2]["items"][0]["name"] == "Bash" and events[3]["items"][0]["kind"] == "tool_result"
    assert events[-1]["session_id"] == "th-1"
    args, *calls = fake_codex.read_text(encoding="utf-8").splitlines()
    assert args.startswith("app-server") and 'sandbox_mode="danger-full-access"' in args
    turn = next(json.loads(c) for c in calls if json.loads(c).get("method") == "turn/start")
    assert turn["params"]["threadId"] == "th-1" and turn["params"]["input"][0]["text"] == "看看根目录"
    assert events[-2]["tokens"] == {"input": 10, "output": 5}
    assert client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "x", "permission_mode": "bypassPermissions"}).status_code == 409


def test_codex_command_resume_and_mcp():
    command = codex_command("/bin/codex", sandbox="read-only", resume="th-1", model="gpt-x",
                            mcp_servers={"lingnet": {"command": "/py", "args": ["-m", "lingnet.mcp"], "env": {"LINGNET_TRACE": '{"hops": 0}'}}})
    assert command[:5] == ["/bin/codex", "exec", "resume", "--json", "--skip-git-repo-check"]
    assert command[-2:] == ["th-1", "-"]
    assert 'mcp_servers.lingnet.args=["-m", "lingnet.mcp"]' in command
    assert 'mcp_servers.lingnet.env={LINGNET_TRACE = "{\\"hops\\": 0}"}' in command


def test_sessions_and_messages_paginate(client, tmp_path, monkeypatch):
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex")
    session_id = write_history(tmp_path / "codex")
    page = client.get(f"{URL}/sessions", params={"limit": 1}, headers=ADMIN).json()
    assert [s["session_id"] for s in page["items"]] == [session_id] and page["has_more"] is False
    assert client.get(f"{URL}/sessions", params={"offset": 1}, headers=ADMIN).json() == {"items": [], "has_more": False}
    # 共 8 条：最近 3 条从下标 5 开始；再往前 1 条本应从 4 开始，但那是工具结果，连同下标 3 的工具调用一起返回。
    last = client.get(f"{URL}/sessions/{session_id}/messages", params={"limit": 3}, headers=ADMIN).json()
    assert (last["start"], last["total"], len(last["items"])) == (5, 8, 3)
    earlier = client.get(f"{URL}/sessions/{session_id}/messages", params={"limit": 1, "before": 5}, headers=ADMIN).json()
    assert earlier["start"] == 3 and [i["kind"] for i in earlier["items"]] == ["tool", "tool_result"]
    assert client.get(f"{URL}/sessions/missing/messages", headers=ADMIN).status_code == 404


def test_messages_send_previews_and_items_on_demand(client, monkeypatch):
    """公网带宽窄：长工具输出只给开头、内嵌大图去掉 src，都按 index 单取全文和原图字节。"""
    import base64
    png = b"\x89PNG" + b"x" * 6000
    items = [{"kind": "tool", "id": "t1", "name": "Bash", "input": {}},
             {"kind": "tool_result", "tool_use_id": "t1", "content": "a" * 5000, "is_error": False},
             {"kind": "image", "src": "data:image/png;base64," + base64.b64encode(png).decode()},
             {"kind": "tool_result", "tool_use_id": "t2", "content": "short", "is_error": False}]
    monkeypatch.setattr(CodexChat, "session_items", lambda self, sid: items)
    page = client.get(f"{URL}/sessions/s1/messages", headers=ADMIN).json()["items"]
    assert len(page[1]["content"]) == 500 and page[1]["truncated"] == 5000 and page[1]["index"] == 1
    assert page[2]["src"] == "" and page[2]["index"] == 2
    assert page[3] == items[3]
    assert client.get(f"{URL}/sessions/s1/items/1", headers=ADMIN).json()["content"] == "a" * 5000
    image = client.get(f"{URL}/sessions/s1/items/2/image", headers=ADMIN)
    assert image.content == png and image.headers["content-type"] == "image/png"
    assert client.get(f"{URL}/sessions/s1/items/1/image", headers=ADMIN).status_code == 404
    assert client.get(f"{URL}/sessions/s1/items/9", headers=ADMIN).status_code == 404


def test_uploads_and_attachments(client, lingnet, fake_codex, tmp_path):
    files = [("files", ("shot.png", b"\x89PNG fake", "image/png")), ("files", ("a b.txt", "你好".encode(), "text/plain"))]
    image, text = client.post("/api/lingnet/admin/chat/uploads", headers=ADMIN, files=files).json()
    assert image["kind"] == "image" and text["kind"] == "file" and text["path"].endswith("a_b.txt")
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "", "attachments": [image, text]}).json()
    list(stream(client, run["run_id"]))
    log = fake_codex.read_text()
    assert f'"type": "localImage", "path": "{image['path']}"' in log and text["path"] in log  # 图片走 localImage，其他文件以路径写进消息
    # 只能引用上传目录里的文件。
    outside = tmp_path / "secret.txt"
    outside.write_text("x")
    bad = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "看看", "attachments": [{"path": str(outside)}]})
    assert bad.status_code == 409 and "附件不存在" in bad.json()["detail"]
    assert client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": " "}).status_code == 409
    # 发过的附件可以取回预览、重新下载；上传目录外的路径一律 404。
    got = client.get("/api/lingnet/admin/chat/uploads/file", headers=ADMIN, params={"path": text["path"]})
    assert got.status_code == 200 and got.content == "你好".encode() and "a_b.txt" in got.headers["content-disposition"]
    assert client.get("/api/lingnet/admin/chat/uploads/file", headers=ADMIN, params={"path": str(outside)}).status_code == 404
    assert client.get("/api/lingnet/admin/chat/uploads/file", params={"path": text["path"]}).status_code == 403
    # AI 回复里引用的本机文件：绝对路径可取回；密钥类文件、节点数据目录（上传目录除外）、相对路径不给。
    files_url = "/api/lingnet/admin/chat/files"
    shot = tmp_path / "shot.png"
    shot.write_bytes(b"png")
    assert client.get(files_url, headers=ADMIN, params={"path": str(shot)}).content == b"png"
    assert client.get(files_url, headers=ADMIN, params={"path": text["path"]}).status_code == 200
    (tmp_path / ".ssh").mkdir()
    (tmp_path / ".ssh" / "config").write_text("x")
    (tmp_path / ".env").write_text("x")
    for bad_path in (tmp_path / ".ssh" / "config", tmp_path / ".env", lingnet.node.dir / "node.json"):
        assert client.get(files_url, headers=ADMIN, params={"path": str(bad_path)}).status_code == 404
    assert client.get(files_url, headers=ADMIN, params={"path": "shot.png"}).status_code == 400
    assert client.get(files_url, params={"path": str(shot)}).status_code == 403


def make_goal(home, thread_id, status="active"):
    import sqlite3

    home.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(home / codex_module.GOALS_DB)
    db.execute("CREATE TABLE IF NOT EXISTS thread_goals (thread_id TEXT PRIMARY KEY, goal_id TEXT, objective TEXT,"
               " status TEXT, token_budget INTEGER, tokens_used INTEGER DEFAULT 0, time_used_seconds INTEGER DEFAULT 0,"
               " created_at_ms INTEGER, updated_at_ms INTEGER)")
    db.execute("INSERT OR REPLACE INTO thread_goals VALUES (?, 'g1', '整理今晚的下载任务', ?, NULL, 1234, 60, 0, 0)",
               (thread_id, status))
    db.commit()
    db.close()


def test_goal_shows_and_continues(client, lingnet, fake_codex, tmp_path, monkeypatch):
    import time

    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex-home")
    monkeypatch.setattr(codex_module, "GOAL_CONTINUE_DELAY", 0)
    monkeypatch.setattr(codex_module, "GOAL_MAX_ROUNDS", 1)
    make_goal(tmp_path / "codex-home", "th-1")
    chat = lingnet.chats["codex"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "/goal 整理今晚的下载任务"}).json()
    events = list(stream(client, run["run_id"]))
    goal = next(e["goal"] for e in events if e["type"] == "goal")
    assert (goal["objective"], goal["status"], goal["tokens_used"]) == ("整理今晚的下载任务", "active", 1234)
    assert client.get(f"{URL}/sessions/th-1/goal", headers=ADMIN).json()["goal"]["status"] == "active"
    # 目标还在进行中：自动续跑一轮（续跑提示带目标原文），到上限就停
    deadline = time.time() + 10
    while time.time() < deadline and not any(r.auto_rounds == 1 and r.done for r in chat.runs.values()):
        time.sleep(0.05)
    follow = next(r for r in chat.runs.values() if r.auto_rounds == 1)
    assert follow.prompt.startswith(codex_module.GOAL_CONTINUE_HEAD) and "整理今晚的下载任务" in follow.prompt
    time.sleep(0.3)
    assert len(chat.runs) == 2
    # /goal pause|clear 直接改状态，不调模型
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "/goal pause", "session_id": "th-1"}).json()
    events = list(stream(client, run["run_id"]))
    assert events[0]["items"][0]["text"] == "目标已暂停" and chat.goal("th-1")["status"] == "paused"
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "/goal clear", "session_id": "th-1"}).json()
    list(stream(client, run["run_id"]))
    assert chat.goal("th-1") is None


def test_reverted_session_reads_segments(tmp_path, monkeypatch):
    """thread/revert 后 Codex 另起分段文件 <id>_<分段>.jsonl，history_base 指上一段截到第几个字节：
    会话列表不多出一个会话，历史是上一段截断处之前 + 新一段。"""
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path)
    sid, seg = "01a1a66d-0ab2-7691-9ee8-a8266cd614ad", "01a1aa5a-382f-7a51-af2f-24a59817ef9b"
    day = tmp_path / "sessions" / "2026" / "11" / "05"
    day.mkdir(parents=True)

    def said(text, role="AgentMessage"):
        return json.dumps({"type": "event_msg", "timestamp": "2026-11-05T01:00:00Z", "payload": {"type": "item_completed", "item": {
            "type": role, "content": [{"type": "text", "text": text}]}}}, ensure_ascii=False) + "\n"
    head = json.dumps({"type": "session_meta", "payload": {"id": sid, "cwd": "/w"}}) + "\n" + said("一", "UserMessage") + said("好")
    base = day / f"rollout-2026-11-05T09-00-00-{sid}.jsonl"
    base.write_text(head + said("测试", "UserMessage") + said("收到"), encoding="utf-8")
    meta = {"type": "session_meta", "payload": {"id": sid, "cwd": "/w", "history_base": {
        "thread_id": sid, "end_byte_offset": len(head.encode())}}}
    (day / f"rollout-2026-11-05T14-16-41-{sid}_{seg}.jsonl").write_text(json.dumps(meta) + "\n" + said("二", "UserMessage"), encoding="utf-8")
    assert codex_module.rollout_thread(base) == sid
    newest = codex_module.find_rollout(sid, tmp_path)
    assert newest.name.endswith(f"_{seg}.jsonl")
    assert [i["text"] for i in codex_module.rollout_items(newest)] == ["一", "好", "二"]
    assert codex_module._created_ms(newest) == codex_module._created_ms(base)


def test_delete_session_drops_web_row(client, lingnet, tmp_path, monkeypatch):
    """删掉会话记录时，网页组里那一行一起去掉，不留只剩 id 的空行。"""
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex")
    session_id = write_history(tmp_path / "codex")
    monkeypatch.setattr(CodexChat, "remove_session", lambda self, sid: None)
    lingnet.node.store.add_web_session("codex", session_id)
    assert client.delete(f"{URL}/sessions/{session_id}", headers=ADMIN).status_code == 200
    assert all(row["session_id"] != session_id for row in lingnet.node.store.web_sessions())


def test_combo_session_with_account_picked_falls_back_to_api_channel(client, lingnet, fake_codex, monkeypatch):
    """AI 搭配渠道开的会话选了自带账号：不报错退回，自动换成这个模型那格里的 API 渠道接着跑，并提示一句。"""
    api = {"model": "gpt-x", "resource": "custom-gpt", "account": False, "label": "某 API", "provider": "p",
           "protocol": "openai", "base_url": "https://example.invalid/v1", "key": "sk-x"}
    monkeypatch.setattr(codex_module, "thread_provider", lambda sid, home=None: "lingnet_combo")
    monkeypatch.setattr(lingnet.node.combos, "session_channel", lambda *a, **k: {"model": "gpt-x", "resource": "account:codex", "account": True})
    monkeypatch.setattr(lingnet.node.combos, "api_channel", lambda app, model="": api)
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "接着做", "session_id": "th-1"}).json()
    events = list(stream(client, run["run_id"]))
    notes = [i["text"] for e in events if e["type"] == "items" for i in e["items"] if i.get("kind") == "result"]
    assert any("改用「某 API / gpt-x」" in n for n in notes)
    assert not any(e["type"] == "error" for e in events)
    args = fake_codex.read_text(encoding="utf-8").splitlines()[0]
    assert "https://example.invalid/v1" in args


def test_goal_continue_yields_to_queued_message(lingnet, tmp_path, monkeypatch):
    """目标进行中、灵网队列里排着用户的消息：自动续跑让路，先发用户的；队列暂停时照常续。"""
    import asyncio
    from types import SimpleNamespace
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex-home")
    monkeypatch.setattr(codex_module, "GOAL_CONTINUE_DELAY", 0)
    make_goal(tmp_path / "codex-home", "th-q")
    chat = lingnet.chats["codex"]
    started = []
    monkeypatch.setattr(chat, "start_run", lambda prompt, *a, **k: started.append(prompt) or SimpleNamespace(auto_rounds=0))
    store = lingnet.node.store
    store.add_outbox(ai="codex", session_id="th-q", channel="chat", text="用户排的", attachments=[], steer=False, options={}, pid=0)
    prev = SimpleNamespace(session_id="th-q", permission_mode="danger-full-access", model="", effort="", cwd="", auto_rounds=0)
    asyncio.run(chat._continue_goal(prev))
    assert started == []
    store.pause_outbox("codex", "th-q", True)
    asyncio.run(chat._continue_goal(prev))
    assert len(started) == 1 and started[0].startswith(codex_module.GOAL_CONTINUE_HEAD)
