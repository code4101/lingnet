import json
import sys

import pytest

from lingnet.chat import create_chats
from lingnet.chat import dsh as dsh_module
from lingnet.chat.dsh import DshChat, model_choices, record_items, update_items
from tests.test_lingnet import ADMIN, client, lingnet, runs  # noqa: F401  复用节点与应用夹具

URL = "/api/lingnet/admin/chat/dsh"
SESSION = "83e9e606-8289-4c41-bab4-deced50c30e9"

#: 取自 mf 上 dsh 0.1.5 真实会话记录（session.v3.jsonl.zstd 解压后），删去无关字段
RECORDS = [
    {"type": "session", "version": 3, "id": SESSION, "createdAt": 1789309184469, "cwd": "/tmp/work", "agentPreset": "standard"},
    {"type": "user/message", "seq": 8, "time": 1789309209876, "data": {
        "content": [{"type": "image", "attachment": {"name": "upload-test.png"}}, {"type": "text", "text": "看下目录"}],
        "source": {"kind": "user"}, "role": "user", "id": "u-1"}},
    {"type": "user/message", "seq": 9, "time": 1789309209876, "data": {
        "content": [{"type": "text", "text": "Current runtime context."}], "source": {"kind": "plugin"}, "role": "user", "id": "u-2"}},
    {"type": "session/title", "seq": 12, "data": {"title": "看下目录"}},
    {"type": "assistant/message", "seq": 16, "time": 1789309210000, "data": {"message": {"role": "assistant", "id": "a-1", "content": [
        {"type": "reasoning", "text": "先列一下"},
        {"type": "tool-call", "id": "call_1", "name": "pwsh", "arguments": "{\"command\": \"Get-ChildItem\", \"description\": \"列目录\"}"}]}}},
    {"type": "tool/call", "seq": 17, "data": {"callId": "call_1", "name": "pwsh"}},
    {"type": "tool/result", "seq": 18, "time": 1789309211000, "data": {"message": {"content": [
        {"type": "tool-result", "toolCallId": "call_1", "content": [{"type": "text", "text": "a.txt"}], "isError": False}]}}},
    {"type": "assistant/message", "seq": 19, "time": 1789309212000, "data": {"message": {"role": "assistant", "id": "a-2", "content": [
        {"type": "text", "text": "只有 a.txt"}]}}},
    {"type": "session/title", "seq": 20, "data": {"title": "列目录"}},
    {"type": "turn/end", "seq": 21, "data": {"turn": 1, "reason": {"kind": "completed"}}},
    {"type": "turn/end", "seq": 30, "data": {"turn": 2, "reason": {"kind": "aborted"}}},
]


def test_record_items():
    items = record_items(RECORDS)
    assert [i["kind"] for i in items] == ["user", "user", "thinking", "tool", "tool_result", "text", "result"]
    assert items[0] == {"kind": "user", "text": "[图片：upload-test.png]", "ts": 1789309209876, "mid": "u-1"}
    assert items[1]["mid"] == "u-1#1" and items[1]["text"] == "看下目录"
    assert items[3] == {"kind": "tool", "id": "call_1", "name": "Bash", "ts": 1789309210000,
                        "input": {"command": "Get-ChildItem", "description": "列目录"}}
    assert items[4]["content"] == "a.txt" and items[4]["tool_use_id"] == "call_1" and not items[4]["is_error"]
    assert items[5]["mid"] == "a-2" and items[6]["error"]


def test_update_items_and_models():
    tool = update_items({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "pwsh", "status": "in_progress",
                         "rawInput": {"command": "Get-Date"}})
    assert tool == [{"kind": "tool", "id": "c1", "name": "Bash", "input": {"command": "Get-Date"}}]
    done = update_items({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed",
                         "content": [{"type": "content", "content": {"type": "text", "text": "19:29"}}]})
    assert done == [{"kind": "tool_result", "tool_use_id": "c1", "content": "19:29", "is_error": False}]
    assert update_items({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "好"}}) == [{"kind": "text", "text": "好"}]
    assert update_items({"sessionUpdate": "usage_update", "used": 1}) == []
    choices = model_choices(CONFIG_OPTIONS)
    assert [m["id"] for m in choices["models"]] == ["deepseek-v4-flash", "deepseek-v4-pro"]
    assert choices["current"] == "deepseek-v4-flash" and choices["efforts"] == ["off", "high"] and choices["effort"] == "high"


CONFIG_OPTIONS = [
    {"id": "model", "type": "select", "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "options": [
        {"group": "deepseek-official", "name": "DeepSeek", "options": [
            {"value": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "name": "DeepSeek-V4-Flash"},
            {"value": "[\"deepseek-official\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro"}]}]},
    {"id": "reasoning_effort", "type": "select", "currentValue": "high", "options": [{"value": "off"}, {"value": "high"}]},
]


@pytest.fixture
def dsh_home(tmp_path, monkeypatch):
    """假的 $DSH_HOME：会话记录直接写明文 JSONL（解压换成读原文）。"""
    home = tmp_path / "dsh"
    folder = home / "sessions" / "--tmp-work--" / SESSION
    folder.mkdir(parents=True)
    (folder / "session.jsonl.zstd").write_text("{}", encoding="utf-8")  # 旧格式，应读版本更高的那份
    (folder / "session.v3.jsonl.zstd").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in RECORDS), encoding="utf-8")
    monkeypatch.setenv("DSH_HOME", str(home))
    monkeypatch.setattr(dsh_module, "decompress", lambda path: path.read_bytes())
    return home


@pytest.fixture
def dsh(lingnet, monkeypatch, dsh_home):
    monkeypatch.setattr(DshChat, "executable", lambda self: "/bin/dsh")
    chat = DshChat(lingnet.node)
    lingnet.node.chats["dsh"] = chat
    return chat


def test_optional_backend_hidden_when_missing(lingnet, monkeypatch):
    monkeypatch.setattr(DshChat, "executable", lambda self: None)
    assert "dsh" not in create_chats(lingnet.node)
    monkeypatch.setattr(DshChat, "executable", lambda self: "/bin/dsh")
    assert "dsh" in create_chats(lingnet.node)


def test_sessions_and_items(dsh, dsh_home):
    [entry] = dsh.sessions()
    assert entry["session_id"] == SESSION and entry["title"] == "列目录" and entry["cwd"] == "/tmp/work"
    assert [i["kind"] for i in dsh.session_items(SESSION)][:2] == ["user", "user"]
    # 投影缓存里有标题就不用解压
    cache = dsh_home / "storages" / "session_projcache" / "sessions"
    cache.mkdir(parents=True)
    (cache / f"{SESSION}.json").write_text(json.dumps({"identity": {"cwd": "/tmp/w2", "createdAt": 1},
                                                      "rows": {"title": {"val": "缓存标题"}}}), encoding="utf-8")
    assert dsh.index()[0]["name"] == "缓存标题"
    dsh.remove_session(SESSION)
    assert dsh.sessions() == [] and not (cache / f"{SESSION}.json").exists()
    assert not (dsh_home / "sessions" / "--tmp-work--").exists()


FAKE_ACP = r'''
import json, sys
log = open(sys.argv[1], "a", encoding="utf-8")
log.write(json.dumps(sys.argv[2:]) + "\n")
options = json.loads(sys.argv[2])
def send(message):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n"); sys.stdout.flush()
def update(update):
    send({"method": "session/update", "params": {"sessionId": "s-1", "update": update}})
for line in sys.stdin:
    message = json.loads(line)
    log.write(line); log.flush()
    method, mid = message.get("method"), message.get("id")
    if method == "initialize":
        send({"id": mid, "result": {"protocolVersion": 1}})
    elif method in ("session/new", "session/resume"):
        send({"id": mid, "result": {"sessionId": "s-1", "configOptions": options}})
    elif method == "session/set_config_option":
        send({"id": mid, "result": {"configOptions": options}})
    elif method == "session/prompt":
        update({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "pwsh", "status": "in_progress", "rawInput": {"command": "Get-Date"}})
        update({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed",
                "content": [{"type": "content", "content": {"type": "text", "text": "19:29"}}]})
        update({"sessionUpdate": "agent_message_chunk", "messageId": "m1", "content": {"type": "text", "text": "现在 19:29"}})
        update({"sessionUpdate": "usage_update", "used": 8538, "size": 1000000})
        send({"id": mid, "result": {"stopReason": "end_turn"}})
    elif method == "session/close":
        send({"id": mid, "result": {}})
'''


@pytest.fixture
def fake_acp(dsh, tmp_path, monkeypatch):
    script = tmp_path / "fake_acp.py"
    log = tmp_path / "acp.log"
    script.write_text(FAKE_ACP, encoding="utf-8")
    monkeypatch.setattr(dsh.node.platform, "resolve_command", lambda command:
                        [sys.executable, str(script), str(log), json.dumps(CONFIG_OPTIONS), *command[1:]])
    return log


def stream(client, run_id):
    with client.stream("GET", f"{URL}/runs/{run_id}/events", headers=ADMIN) as response:
        for line in response.iter_lines():
            if line.startswith("data: "):
                event = json.loads(line[6:])
                yield event
                if event["type"] == "done":
                    return


def test_run_over_acp(client, dsh, fake_acp):
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "几点了", "model": "deepseek-v4-pro", "effort": "off"}).json()
    events = list(stream(client, run["run_id"]))
    assert [e["type"] for e in events] == ["session", "items", "items", "items", "result", "done"]
    assert events[1]["items"][0]["name"] == "Bash" and events[2]["items"][0]["content"] == "19:29"
    assert events[-1]["session_id"] == "s-1" and events[-2]["tokens"]["input"] == 8538
    argv, *calls = fake_acp.read_text(encoding="utf-8").splitlines()
    assert json.loads(argv)[1:] == ["--profile", "acp"]
    calls = [json.loads(c) for c in calls]
    methods = [c["method"] for c in calls]
    assert methods == ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt", "session/close"]
    assert calls[1]["params"]["mcpServers"][0]["name"] == "lingnet"
    assert calls[2]["params"] == {"sessionId": "s-1", "configId": "model", "value": "[\"deepseek-official\",\"deepseek-v4-pro\"]"}
    assert calls[4]["params"]["prompt"] == [{"type": "text", "text": "几点了"}]
    # 模型清单记下来给页面用
    assert [m["id"] for m in dsh.models()] == ["deepseek-v4-flash", "deepseek-v4-pro"] and dsh.default_model() == "deepseek-v4-flash"
