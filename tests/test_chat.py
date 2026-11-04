import asyncio
import json
import time

import pytest
from claude_agent_sdk import (
    AssistantMessage, ResultMessage, SessionMessage, SystemMessage, TextBlock, ToolPermissionContext, ToolUseBlock,
    UserMessage,
)

from lingnet.chat import claude_code as chat_module
from tests.test_lingnet import ADMIN, client, lingnet, runs  # noqa: F401  复用节点与应用夹具

URL = "/api/lingnet/admin/chat/claude-code"


class FakeClient:
    """模拟 ClaudeSDKClient：发起一次工具审批，再按审批结果回复；回显读入的每条输入（replay-user-messages）。"""

    def __init__(self, options):
        self.options = options
        self.inputs: asyncio.Queue = asyncio.Queue()
        #: 写入时 AI 已在给最终回复、要等结果之后才读到的追加消息。
        self.late: list[str] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def query(self, prompt):
        self.inputs.put_nowait(prompt)

    async def interrupt(self):
        pass

    def result(self):
        return ResultMessage(subtype="success", duration_ms=10, duration_api_ms=5, is_error=False, num_turns=1, session_id="s1")

    async def receive_messages(self):
        self.prompt = await self.inputs.get()
        yield SystemMessage(subtype="init", data={"session_id": "s1", "model": "claude-test", "permissionMode": "default"})
        yield UserMessage(content=self.prompt)
        yield AssistantMessage(content=[ToolUseBlock(id="t1", name="Write", input={"file_path": "a.txt"})], model="m")
        decision = await self.options.can_use_tool("Write", {"file_path": "a.txt"}, ToolPermissionContext(tool_use_id="t1"))
        # 工具间隙：执行中追加的消息并入这一轮。
        merged = []
        while not self.inputs.empty():
            merged.append(self.inputs.get_nowait())
            yield UserMessage(content=merged[-1])
        yield AssistantMessage(content=[TextBlock(text=f"{decision.behavior}:{'+'.join([self.prompt, *merged])}")], model="m")
        yield self.result()
        # 结果之后才读到的追加：紧接着再答一轮。
        for late in self.late:
            await asyncio.sleep(0.05)
            yield UserMessage(content=late)
            yield AssistantMessage(content=[TextBlock(text=f"late:{late}")], model="m")
            yield self.result()
        await asyncio.Event().wait()


@pytest.fixture
def fake_claude(monkeypatch):
    monkeypatch.setattr(chat_module, "SUGGEST_GRACE", 0.05)
    clients = []

    def factory(options):
        clients.append(FakeClient(options))
        return clients[-1]

    monkeypatch.setattr(chat_module, "ClaudeSDKClient", factory)
    return clients


def events(client, run_id, after=0):
    with client.stream("GET", f"{URL}/runs/{run_id}/events", params={"after": after}, headers=ADMIN) as response:
        for line in response.iter_lines():
            if line.startswith("data: "):
                event = json.loads(line[6:])
                yield event
                if event["type"] == "done":
                    return


def test_admin_only_and_backends(client, lingnet, fake_claude):
    assert client.get("/api/lingnet/admin/chat").status_code == 403
    backends = client.get("/api/lingnet/admin/chat", headers=ADMIN).json()
    assert [b["id"] for b in backends] == ["claude-code", "codex"]
    assert backends[0]["available"] and backends[0]["cwd"] == lingnet.chats["claude-code"].workdir()
    assert backends[1]["default_mode"] == "danger-full-access"
    assert client.get("/api/lingnet/admin/chat/gemini/sessions", headers=ADMIN).status_code == 404


def test_run_streams_events_and_waits_for_approval(client, lingnet, fake_claude):
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "写文件", "permission_mode": "default"}).json()
    # TestClient 会缓冲整个响应，先通过运行列表拿到待审批项（也是页面断线重连的路径）。
    for _ in range(100):
        pending = client.get(f"{URL}/runs", headers=ADMIN).json()[0]["pending_permissions"]
        if pending:
            break
        time.sleep(0.02)
    assert pending[0]["tool_name"] == "Write" and pending[0]["tool_use_id"] == "t1"
    assert client.post(f"{URL}/runs/{run['run_id']}/permissions/{pending[0]['request_id']}", headers=ADMIN,
                       json={"allow": False, "message": "不行"}).status_code == 200
    seen = list(events(client, run["run_id"]))
    assert [e["type"] for e in seen] == ["session", "items", "permission", "permission_resolved", "items", "result", "settled", "done"]
    assert seen[4]["items"] == [{"kind": "text", "text": "deny:写文件"}]
    assert seen[-1]["session_id"] == "s1"
    # 续接只返回游标之后的事件。
    assert [e["type"] for e in events(client, run["run_id"], after=5)] == ["result", "settled", "done"]
    assert client.get(f"{URL}/runs", headers=ADMIN).json() == []
    # 本机对话使用原生提示词，只追加「给用户看文件写本机路径」的说明，并挂上灵网工具。
    options = fake_claude[0].options
    assert options.system_prompt == {"type": "preset", "preset": "claude_code", "append": chat_module.SHOW_FILES_HINT}
    assert "lingnet" in options.mcp_servers


def wait_pending(client):
    for _ in range(100):
        runs = client.get(f"{URL}/runs", headers=ADMIN).json()
        if runs and runs[0]["pending_permissions"]:
            return runs[0]["pending_permissions"]
        time.sleep(0.02)
    raise AssertionError("没等到审批")


def test_steer_merges_into_running_turn(client, lingnet, fake_claude):
    assert client.get("/api/lingnet/admin/chat", headers=ADMIN).json()[0]["steerable"] is True
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "写文件", "permission_mode": "default"}).json()
    pending = wait_pending(client)
    assert client.post(f"{URL}/runs/{run['run_id']}/messages", headers=ADMIN, json={"prompt": "顺便加注释"}).json() == {"ok": True}
    client.post(f"{URL}/runs/{run['run_id']}/permissions/{pending[0]['request_id']}", headers=ADMIN, json={"allow": True})
    seen = list(events(client, run["run_id"]))
    texts = [i["text"] for e in seen if e["type"] == "items" for i in e["items"] if i["kind"] == "text"]
    assert texts == ["allow:写文件+顺便加注释"]
    assert [e["type"] for e in seen].count("result") == 1
    # 运行结束后不再接收追加，页面改为新开一轮。
    assert client.post(f"{URL}/runs/{run['run_id']}/messages", headers=ADMIN, json={"prompt": "迟了"}).json() == {"ok": False}


def test_steer_after_result_waits_for_extra_turn(client, lingnet, fake_claude):
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "写文件", "permission_mode": "default"}).json()
    pending = wait_pending(client)
    target = lingnet.chats["claude-code"].get_run(run["run_id"])
    # 模拟追加的消息写入时 AI 已在给出最终回复：计入追加数，但等结果之后才读到。
    target._steers += 1
    fake_claude[0].late.append("再看看")
    client.post(f"{URL}/runs/{run['run_id']}/permissions/{pending[0]['request_id']}", headers=ADMIN, json={"allow": True})
    seen = list(events(client, run["run_id"]))
    texts = [i["text"] for e in seen if e["type"] == "items" for i in e["items"] if i["kind"] == "text"]
    assert texts == ["allow:写文件", "late:再看看"]


def test_rejects_unknown_permission_mode(client, fake_claude):
    response = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "hi", "permission_mode": "yolo"})
    assert response.status_code == 409


def test_session_items_normalizes_history(lingnet, monkeypatch):
    def message(kind, content, parent=None):
        return SessionMessage(type=kind, uuid="u", session_id="s1", message={"content": content}, parent_tool_use_id=parent)

    history = [
        message("user", "<system-reminder>内部提醒</system-reminder>"),
        message("user", [{"type": "text", "text": "你好"},
                         {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw"}}]),
        message("assistant", [{"type": "thinking", "thinking": ""}, {"type": "text", "text": "要读文件"},
                              {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a"}}]),
        message("user", [{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": "内容"}]}]),
        message("assistant", [{"type": "text", "text": "子代理内部"}], parent="t0"),
    ]
    monkeypatch.setattr(chat_module, "get_session_messages", lambda session_id, directory: history)
    assert lingnet.chats["claude-code"].session_items("s1") == [
        {"kind": "user", "text": "你好", "mid": "u"},
        {"kind": "image", "src": "data:image/png;base64,iVBORw"},
        # 消息 id 取会话记录的 uuid，同一条记录的第二块起加 #序号
        {"kind": "text", "text": "要读文件", "mid": "u#1"},
        {"kind": "tool", "id": "t1", "name": "Read", "input": {"file_path": "a"}},
        {"kind": "tool_result", "tool_use_id": "t1", "content": "内容", "is_error": False},
    ]


def test_interrupt_forces_stop_when_ai_hangs(client, lingnet, monkeypatch):
    """优雅 interrupt 发出后 AI 仍不结束，过一会儿强制取消。"""
    import asyncio
    from lingnet.chat import base

    class HangingClient(FakeClient):
        async def query(self, prompt):
            self.interrupted = False

        async def interrupt(self):
            self.interrupted = True

        async def receive_response(self):
            yield SystemMessage(subtype="init", data={"session_id": "s1", "model": "m", "permissionMode": "default"})
            await asyncio.sleep(60)

    clients = []
    monkeypatch.setattr(chat_module, "ClaudeSDKClient", lambda options: clients.append(HangingClient(options)) or clients[-1])
    monkeypatch.setattr(base, "FORCE_STOP_AFTER", 0.2)
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "hi"}).json()
    for _ in range(100):
        if client.get(f"{URL}/runs", headers=ADMIN).json()[0]["event_count"]:
            break
        time.sleep(0.02)
    started = time.monotonic()
    assert client.post(f"{URL}/runs/{run['run_id']}/interrupt", headers=ADMIN).status_code == 200
    assert time.monotonic() - started < 3 and clients[0].interrupted
    seen = list(events(client, run["run_id"]))
    assert [e["type"] for e in seen][-2:] == ["error", "done"] and seen[-2]["message"] == "已停止"


def test_run_passes_model_and_effort(client, lingnet, fake_claude):
    info = client.get("/api/lingnet/admin/chat", headers=ADMIN).json()[0]
    assert "claude-sonnet-5-5" in [m["id"] for m in info["models"]] and info["models"][0]["efforts"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={
        "prompt": "hi", "permission_mode": "bypassPermissions", "model": "claude-sonnet-5-5", "effort": "high"}).json()
    assert all(isinstance(e["ts"], int) for e in events(client, run["run_id"]))
    options = fake_claude[0].options
    assert (options.model, options.effort) == ("claude-sonnet-5-5", "high")
    # 不选就交给 Claude Code 自己的默认设置。
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "hi", "permission_mode": "bypassPermissions"}).json()
    list(events(client, run["run_id"]))
    assert (fake_claude[1].options.model, fake_claude[1].options.effort) == (None, None)
    for bad in ({"model": "gpt-4"}, {"effort": "turbo"}):
        response = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "hi", "permission_mode": "bypassPermissions", **bad})
        assert response.status_code == 409



def test_run_uses_chosen_cwd(client, lingnet, fake_claude, tmp_path, monkeypatch):
    info = client.get("/api/lingnet/admin/chat", headers=ADMIN).json()[0]
    assert info["cwd_fixed"] is True
    body = {"prompt": "hi", "permission_mode": "bypassPermissions"}
    run = client.post(f"{URL}/runs", headers=ADMIN, json={**body, "cwd": str(tmp_path)}).json()
    list(events(client, run["run_id"]))
    assert fake_claude[0].options.cwd == str(tmp_path.resolve())
    # 不存在的目录、相对路径都拒绝
    for bad in (str(tmp_path / "nope"), "relative/dir"):
        assert client.post(f"{URL}/runs", headers=ADMIN, json={**body, "cwd": bad}).status_code == 409
    # CC 已有会话不能换目录，原目录照常
    backend = lingnet.node.chats["claude-code"]
    monkeypatch.setattr(backend, "session_cwd", lambda sid: str(tmp_path) if sid else backend.workdir())
    other = tmp_path / "other"
    other.mkdir()
    response = client.post(f"{URL}/runs", headers=ADMIN, json={**body, "session_id": "s1", "cwd": str(other)})
    assert response.status_code == 409 and "新建会话" in response.json()["detail"]
    assert backend.run_cwd("s1", str(tmp_path)) == str(tmp_path.resolve())

def test_session_items_carry_time_and_thinking_duration(lingnet, monkeypatch):
    def message(uuid, kind, content):
        return SessionMessage(type=kind, uuid=uuid, session_id="s1", message={"content": content}, parent_tool_use_id=None)

    # 一次回复里分两段的思考合成一块；中间被过滤掉的空思考不影响计时起点。
    history = [message("a", "user", "你好"), message("x", "assistant", [{"type": "thinking", "thinking": ""}]),
               message("b", "assistant", [{"type": "thinking", "thinking": "想一想"}]),
               message("b2", "assistant", [{"type": "thinking", "thinking": "再想想"}]),
               message("c", "assistant", [{"type": "text", "text": "好的"}])]
    stamps = {"a": "2026-10-22T02:00:00.000Z", "x": "2026-10-22T02:00:12.400Z", "b": "2026-10-22T02:00:12.450Z",
              "b2": "2026-10-22T02:00:12.500Z", "c": "2026-10-22T02:00:13.000Z"}
    monkeypatch.setattr(chat_module, "get_session_messages", lambda session_id, directory: history)
    monkeypatch.setattr(chat_module, "_read_session_file", lambda session_id, directory: "\n".join(
        json.dumps({"uuid": uuid, "timestamp": ts}) for uuid, ts in stamps.items()))
    start = 1792634400000
    assert lingnet.chats["claude-code"].session_items("s1") == [
        {"kind": "user", "text": "你好", "ts": start, "mid": "a"},
        {"kind": "thinking", "text": "想一想\n\n再想想", "ts": start + 12500, "duration_ms": 12500},
        {"kind": "text", "text": "好的", "ts": start + 13000, "mid": "c"},
    ]


def test_session_items_include_messages_sent_mid_turn(lingnet, monkeypatch):
    def message(uuid, kind, content):
        return SessionMessage(type=kind, uuid=uuid, session_id="s1", message={"content": content}, parent_tool_use_id=None)

    history = [message("a", "user", "先做这个"), message("b", "assistant", [{"type": "text", "text": "好的"}]),
               message("c", "assistant", [{"type": "text", "text": "做完了"}])]
    records = [{"uuid": "a", "timestamp": "2026-11-03T00:00:00.000Z"}, {"uuid": "b", "timestamp": "2026-11-03T00:00:10.000Z"},
               {"uuid": "c", "timestamp": "2026-11-03T00:00:30.000Z"},
               # 终端里干活时插进来的消息：queued_command 附加记录，带截图的是文字 + 图片块
               {"type": "attachment", "uuid": "q1", "timestamp": "2026-11-03T00:00:20.000Z", "attachment": {
                   "type": "queued_command", "origin": {"kind": "human"},
                   "prompt": [{"type": "text", "text": "[Image #1] 顺便看下这个"},
                              {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}}]}},
               {"type": "attachment", "uuid": "q2", "timestamp": "2026-11-03T00:00:21.000Z", "attachment": {
                   "type": "queued_command", "origin": {"kind": "human"}, "prompt": "还有一句"}},
               {"type": "attachment", "uuid": "q3", "timestamp": "2026-11-03T00:00:22.000Z", "attachment": {
                   "type": "queued_command", "origin": {"kind": "task-notification"}, "prompt": "后台任务通知"}}]
    monkeypatch.setattr(chat_module, "get_session_messages", lambda session_id, directory: history)
    monkeypatch.setattr(chat_module, "_read_session_file", lambda session_id, directory: "\n".join(json.dumps(r) for r in records))
    items = lingnet.chats["claude-code"].session_items("s1")
    assert [(i["kind"], i.get("text", "")) for i in items] == [
        ("user", "先做这个"), ("text", "好的"), ("user", "[Image #1] 顺便看下这个"), ("image", ""), ("user", "还有一句"),
        ("text", "做完了")]


class FlakyClient(FakeClient):
    """每个客户端按剧本走一次：'error' 中途 API 报错（结果出错），'ok' 正常回复。记下每次收到的提问和续接的会话。"""
    script: list[str] = []
    seen: list[tuple[str, str | None]] = []

    async def receive_messages(self):
        prompt = await self.inputs.get()
        FlakyClient.seen.append((prompt, self.options.resume))
        outcome = FlakyClient.script.pop(0)
        # 续接沿用原会话；新开的会话（首轮或接替）按第几个客户端编号
        sid = self.options.resume or f"s{len(FlakyClient.seen)}"
        yield SystemMessage(subtype="init", data={"session_id": sid, "model": "claude-test", "permissionMode": "bypassPermissions"})
        yield UserMessage(content=prompt)
        if outcome in ("synthetic", "synthetic-generic", "synthetic-eof"):
            yield AssistantMessage(content=[TextBlock(text="API Error: 499 Client Closed Request")], model="<synthetic>", error="unknown")
        if outcome == "synthetic-eof":
            return
        if outcome in ("error", "synthetic", "synthetic-generic"):
            yield ResultMessage(subtype="success", duration_ms=10, duration_api_ms=5, is_error=True, num_turns=1,
                                session_id=sid, result=None if outcome == "synthetic-generic" else "API Error: 499 Client Closed Request")
        else:
            yield AssistantMessage(content=[TextBlock(text=f"ok:{prompt}")], model="m")
            yield self.result()
        await asyncio.Event().wait()


@pytest.fixture
def flaky(monkeypatch):
    monkeypatch.setattr(chat_module, "ClaudeSDKClient", FlakyClient)
    monkeypatch.setattr(chat_module, "RETRY_DELAYS", (0, 0, 0, 0, 0))
    monkeypatch.setattr(chat_module, "SUGGEST_GRACE", 0.05)
    FlakyClient.seen = []
    return FlakyClient


def test_api_error_retries_with_continue(client, lingnet, flaky):
    flaky.script = ["error", "error", "ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    retries = [e for e in seen if e["type"] == "retry"]
    assert [(r["attempt"], r["max"]) for r in retries] == [(1, 5), (2, 5)] and "499" in retries[0]["reason"]
    # 续接同一会话、发「继续」，最后正常结束，不报错
    assert flaky.seen == [("干活", None), ("继续", "s1"), ("继续", "s1")]
    assert any(e["type"] == "items" and e["items"][0].get("text") == "ok:继续" for e in seen)
    assert not [e for e in seen if e["type"] == "error"] and seen[-1]["type"] == "done"


def test_api_error_gives_up_after_max(client, lingnet, flaky, monkeypatch):
    flaky.script = ["error"] * 6
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    retries = [e for e in events(client, run["run_id"]) if e["type"] == "retry"]
    assert [r["attempt"] for r in retries] == [1, 2, 3, 4, 5, 5] and retries[-1]["gave_up"]
    assert len(flaky.seen) == 6 and not flaky.script


def test_synthetic_api_errors_do_not_reset_retry_count_or_repeat_in_stream(client, lingnet, flaky, monkeypatch):
    flaky.script = ["synthetic-generic"] * 6
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    retries = [e for e in seen if e["type"] == "retry"]
    assert [e["attempt"] for e in retries] == [1, 2, 3, 4, 5, 5]
    assert retries[-1]["gave_up"] and "499" in retries[-1]["reason"]
    assert not [e for e in seen if e["type"] in ("items", "result")]
    assert len(flaky.seen) == 6


def test_api_error_hands_off_to_new_session(client, lingnet, flaky, monkeypatch, tmp_path):
    claude_dir = tmp_path / "claude"
    monkeypatch.setattr(lingnet.node.terminals, "claude_dir", claude_dir)
    transcript = claude_dir / "projects" / "p" / "s1.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text("\n".join(json.dumps(r) for r in [
        {"type": "user", "message": {"content": "干活"}},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "做到一半"}]}},
        {"type": "assistant", "isApiErrorMessage": True, "message": {"content": [{"type": "text", "text": "API Error: 499"}]}},
        {"type": "user", "message": {"content": "继续"}}]), encoding="utf-8")
    lingnet.node.sessions.add_web("claude-code", "s1")
    lingnet.node.sessions.rename("claude-code", "s1", "我的任务")
    flaky.script = ["error"] * 6 + ["ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    retries = [e for e in seen if e["type"] == "retry"]
    assert retries[-1]["handoff"] and retries[-1]["from_session"] == "s1" and not retries[-1].get("gave_up")
    # 第 7 个客户端是新会话（不 resume），提示词指向交接文件
    prompt, resume = flaky.seen[-1]
    doc = claude_dir / "hooks" / "handoff" / "s1.md"
    assert resume is None and str(doc) in prompt and doc.is_file()
    text = doc.read_text(encoding="utf-8")
    assert "做到一半" in text and "API Error" not in text
    assert any(e["type"] == "session" and e.get("session_id") == "s7" for e in seen) and seen[-1]["type"] == "done"
    # 新会话顶替旧会话在网页组的位置，沿用名字
    store = lingnet.node.sessions.store
    assert store.session_names().get(("claude-code", "s7")) == "我的任务"
    web = [w["session_id"] for w in store.web_sessions()]
    assert "s7" in web and "s1" not in web


def test_synthetic_api_error_then_stream_closes_retries(client, lingnet, flaky):
    flaky.script = ["synthetic-eof", "ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    assert [e["attempt"] for e in seen if e["type"] == "retry"] == [1]
    assert flaky.seen == [("干活", None), ("继续", "s1")]
    assert any(e["type"] == "items" and e["items"][0].get("text") == "ok:继续" for e in seen)


def test_permanent_errors_not_retried():
    assert chat_module.transient_error("API Error: 499 Client Closed Request")
    assert chat_module.transient_error("API Error: 529 overloaded_error")
    for text in ("API Error: 401 authentication_error", "Prompt is too long", "Credit balance is too low", "error_during_execution", None):
        assert not chat_module.transient_error(text)


def test_rename_feedback_tag_api(client, lingnet, monkeypatch):
    # 请求体按 JSON 收（模型定义在函数里时 FastAPI 会误当查询参数，报 Field required）
    calls = []
    monkeypatch.setattr(lingnet.node.feedback, "rename_tag", lambda old, new: calls.append((old, new)) or 1)
    resp = client.post("/api/lingnet/admin/feedback/tags/rename", headers=ADMIN, json={"old": "设计", "new": "版式"})
    assert resp.status_code == 200 and resp.json() == {"changed": 1} and calls == [("设计", "版式")]


def test_retry_settings_come_from_node_config(client, lingnet, flaky):
    # 会话栏「设置」里改的重试次数生效；找不到会话记录、接替不了时用完即停
    lingnet.node.save_config({"chat_retry_max": 2})
    flaky.script = ["error"] * 3
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    retries = [e for e in events(client, run["run_id"]) if e["type"] == "retry"]
    assert [(r["attempt"], r["max"]) for r in retries] == [(1, 2), (2, 2), (2, 2)] and retries[-1]["gave_up"]


def test_suggestions_can_be_turned_off(client, lingnet, flaky):
    lingnet.node.save_config({"chat_suggestions": False})
    flaky.script = ["ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    assert seen[-1]["type"] == "done"
    lingnet.node.save_config({"chat_suggestions": "x"})
    assert lingnet.node.config()["chat_suggestions"] is True


def test_renew_starts_new_session_with_old_settings(client, lingnet, flaky, monkeypatch, tmp_path):
    """「换新」：新会话读交接文件，照搬旧会话的模型、思考强度、权限模式、工作目录，顶替位置、分组和名字。"""
    claude_dir = tmp_path / "claude"
    monkeypatch.setattr(lingnet.node.terminals, "claude_dir", claude_dir)
    work = tmp_path / "proj"
    work.mkdir()
    transcript = claude_dir / "projects" / "p" / "old1.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text("\n".join(json.dumps(r) for r in [
        {"type": "permission-mode", "permissionMode": "default"},
        {"type": "user", "cwd": str(work), "perTurnEffort": "high", "permissionMode": "plan", "message": {"content": "做调研"}},
        {"type": "assistant", "cwd": str(work), "message": {"model": "claude-sonnet-5-5", "content": [{"type": "text", "text": "调研到第三节"}]}},
    ]), encoding="utf-8")
    options = []

    class Recording(FlakyClient):
        def __init__(self, opts):
            super().__init__(opts)
            options.append(opts)

    monkeypatch.setattr(chat_module, "ClaudeSDKClient", Recording)
    sessions = lingnet.node.sessions
    folder = sessions.add_folder("调研")["id"]
    sessions.add_web("claude-code", "old1")
    sessions.move("claude-code", "old1", folder)
    sessions.rename("claude-code", "old1", "我的调研")
    flaky.script = ["ok"]
    result = client.post("/api/lingnet/admin/sessions/claude-code/old1/renew", headers=ADMIN).json()
    assert result["session_id"] == "s1"
    seen = list(events(client, result["run_id"]))
    prompt, resume = flaky.seen[-1]
    doc = claude_dir / "hooks" / "handoff" / "old1.md"
    assert resume is None and str(doc) in prompt and "换新" in prompt and "调研到第三节" in doc.read_text(encoding="utf-8")
    opts = options[-1]
    assert (opts.model, opts.permission_mode, str(opts.cwd)) == ("claude-sonnet-5-5", "plan", str(work))
    assert seen[-1]["type"] == "done"
    store = sessions.store
    assert store.session_names().get(("claude-code", "s1")) == "我的调研"
    web = {w["session_id"]: w["folder"] for w in store.web_sessions()}
    assert web == {"s1": folder}


def test_run_uses_picked_resource(client, lingnet, flaky, monkeypatch):
    # 输入框选的「供应 / 模型」原样交给 AI 搭配取渠道；显式选供应时模型不限于 AI 自带清单
    calls = []
    monkeypatch.setattr(lingnet.node.combos, "session_channel", lambda *args: calls.append(args) or None)
    flaky.script = ["ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions",
                                                          "model": "deepseek-v4-pro", "resource": "opencode-go"}).json()
    list(events(client, run["run_id"]))
    assert calls == [("session-cc", "deepseek-v4-pro", "", "opencode-go")]


def test_handoff_is_unlimited(client, lingnet, flaky, monkeypatch, tmp_path):
    """接替上来的会话又连续失败：再接替一次，不因次数停下。"""
    claude_dir = tmp_path / "claude"
    monkeypatch.setattr(lingnet.node.terminals, "claude_dir", claude_dir)
    (claude_dir / "projects" / "p").mkdir(parents=True)
    for sid in ("s1", "s7", "s13"):
        (claude_dir / "projects" / "p" / f"{sid}.jsonl").write_text(
            json.dumps({"type": "user", "message": {"content": "干活"}}), encoding="utf-8")
    flaky.script = ["error"] * 18 + ["ok"]
    run = client.post(f"{URL}/runs", headers=ADMIN, json={"prompt": "干活", "permission_mode": "bypassPermissions"}).json()
    seen = list(events(client, run["run_id"]))
    handoffs = [e["from_session"] for e in seen if e["type"] == "retry" and e.get("handoff")]
    assert handoffs == ["s1", "s7", "s13"] and not any(e.get("gave_up") for e in seen) and seen[-1]["type"] == "done"
