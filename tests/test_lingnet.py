import json
import sys
import subprocess
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from lingnet import Lingnet
from lingnet.config import ConfigStore, parse_connection
from lingnet.errors import LingnetError
from lingnet.host import Host
from lingnet.mcp import Server
from lingnet.node import MAX_HOPS, TRACE_KEY, parse_report, reply_report
from lingnet.platform import GenericPlatform
from lingnet.runtime import RunResult
from lingnet.runtime.claude_code import ClaudeCodeRuntime

ADMIN = {"X-Admin": "yes"}


class FakeHost(Host):
    name = "TestHost"

    def __init__(self, directory):
        self.directory = directory

    def data_dir(self):
        return self.directory

    def admin_dependency(self):
        def guard(x_admin: str = Header("")):
            if x_admin != "yes":
                raise HTTPException(403, "仅管理员")
        return guard

    def node_defaults(self):
        return {"display_name": "测试节点", "cwd": str(self.directory)}


class QuietPlatform(GenericPlatform):
    def __init__(self):
        self.notices = []

    def find_executable(self, name):
        if name == "dsh":  # 可选的 AI 默认当没装，用到的测试自己装上（test_dsh）
            return None
        return f"/usr/local/bin/{name}"

    def notify(self, title, body):
        self.notices.append((title, body))


@pytest.fixture
def runs(monkeypatch):
    """假的 Claude Code：记录每次调用，返回 JSON 报告。"""
    calls = []

    def fake_run(self, request):
        calls.append(request)
        report = {"status": "completed", "summary": f"第{len(calls)}轮", "findings": ["ok"], "final_message": "done"}
        return RunResult(text=f"```json\n{json.dumps(report, ensure_ascii=False)}\n```", thread_id="thread-1")

    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    return calls


@pytest.fixture
def lingnet(tmp_path, monkeypatch, runs):
    instance = Lingnet(FakeHost(tmp_path), QuietPlatform())
    # 轮次同步执行，便于断言。
    monkeypatch.setattr(instance.node, "start_turn", instance.node.run_turn)
    return instance


@pytest.fixture
def client(lingnet):
    app = FastAPI()
    for router in lingnet.routers():
        app.include_router(router)
    # 保持同一个事件循环，本机对话的后台任务才能跨请求运行。
    with TestClient(app) as test_client:
        yield test_client


def bearer(lingnet):
    return {"Authorization": f"Bearer {lingnet.node.config()['token']}"}


def request(**extra):
    return {"requester": {"kind": "device", "id": "ln-peer", "display_name": "对端"},
            "request_type": "ask", "instruction": "看看磁盘空间", **extra}


def test_peer_api_requires_node_token(client, lingnet):
    assert client.get("/api/lingnet/manifest").status_code == 401
    assert client.get("/api/lingnet/manifest", headers={"Authorization": "Bearer wrong"}).status_code == 401
    manifest = client.get("/api/lingnet/manifest", headers=bearer(lingnet)).json()
    assert manifest["status"] == "disabled" and manifest["lingnet"]["node_id"].startswith("ln-")
    # CodeYun 旧实现走 /api/device-agent 与 X-Device-Token。
    legacy = {"X-Device-Token": lingnet.node.config()["token"]}
    assert client.get("/api/device-agent/manifest", headers=legacy).json()["display_name"] == "测试节点"
    assert client.put("/api/lingnet/config", headers=bearer(lingnet), json={}).status_code == 403


def test_host_identity_and_device_token(tmp_path):
    class DeviceHost(FakeHost):
        def node_id(self):
            return "device-123"

        def verify_peer_token(self, token):
            return token == "host-device-token"

    instance = Lingnet(DeviceHost(tmp_path), QuietPlatform())
    app = FastAPI()
    for router in instance.routers():
        app.include_router(router)
    client = TestClient(app)
    legacy = {"X-Device-Token": "host-device-token"}
    manifest = client.get("/api/device-agent/manifest", headers=legacy).json()
    assert manifest["device_id"] == "device-123" and manifest["lingnet"]["node_id"] == "device-123"
    assert ConfigStore(tmp_path / "lingnet").node()["node_id"] == "device-123"
    assert client.get("/api/lingnet/manifest", headers={"X-Device-Token": "other"}).status_code == 401


def test_disabled_node_rejects_requests(client, lingnet, runs):
    response = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request())
    assert response.status_code == 400 and "未开启" in response.json()["detail"]
    assert runs == []


def test_session_turns_resume_runtime_thread(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    created = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request(title="磁盘")).json()
    assert created["title"] == "磁盘" and created["peer_name"] == "对端"
    first = created["turns"][0]
    turn = client.get(f"/api/lingnet/turns/{first['id']}", headers=bearer(lingnet)).json()
    assert turn["status"] == "completed" and turn["result_report"]["summary"] == "第1轮"
    assert runs[0].resume is None and runs[0].permission_mode == "bypassPermissions"
    assert "lingnet" in runs[0].mcp_servers

    second = client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet),
                         json=request(instruction="再看看内存")).json()
    assert second["status"] == "completed" and runs[1].resume == "thread-1"
    detail = client.get(f"/api/lingnet/sessions/{created['id']}", headers=bearer(lingnet)).json()
    assert [t["instruction"] for t in detail["turns"]] == ["看看磁盘空间", "再看看内存"]
    # 其他设备的请求完成后通知本机的人。
    assert lingnet.node.platform.notices[-1] == ("灵网 · 对端", "第2轮")


def test_long_context_rotates_to_new_runtime_session(client, lingnet, monkeypatch):
    """上一轮每步背的上下文超过阈值：这一轮不续旧会话，换新会话并带上最近几轮摘录和旧会话 id。"""
    calls = []

    def fake_run(self, request):
        calls.append(request)
        steps = 10
        return RunResult(text=f"回复{len(calls)}", thread_id=f"thread-{len(calls)}",
                         usage={"input_tokens": 10, "cache_read_input_tokens": 300_000 * steps, "num_turns": steps})

    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    lingnet.node.save_config({"enabled": True})
    created = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request()).json()
    client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet), json=request(instruction="再看看内存"))
    assert calls[1].resume is None
    assert "换了新的 AI 会话" in calls[1].prompt and "thread-1" in calls[1].prompt
    assert "【请求】看看磁盘空间" in calls[1].prompt and "【回复】回复1" in calls[1].prompt
    assert calls[1].prompt.rstrip().endswith("再看看内存")


def test_stuck_failure_names_last_step(client, lingnet, monkeypatch):
    def fake_run(self, request):
        request.progress("Bash：python gui.py")
        raise RuntimeError("Claude Code 连续 900 秒没有任何输出，判定卡住已结束")

    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    lingnet.node.save_config({"enabled": True})
    turn = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request()).json()["turns"][0]
    assert turn["status"] == "failed"
    assert "最后在做：Claude Code · Bash：python gui.py" in turn["error_message"]


def test_call_chain_hop_limit(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    deep = request(context={TRACE_KEY: {"trace_id": "t", "hops": MAX_HOPS + 1, "origin": "ln-a"}})
    response = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=deep)
    assert response.status_code == 400 and "跳" in response.json()["detail"]
    # 到达上限的那一跳仍会处理，但不再提供联系其他设备的工具。
    edge = request(context={TRACE_KEY: {"trace_id": "t", "hops": MAX_HOPS, "origin": "ln-a"}})
    assert client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=edge).status_code == 200
    assert runs[-1].mcp_servers == {}


def test_request_selects_runtime_without_changing_defaults(client, lingnet, runs, monkeypatch):
    from lingnet.runtime.codex import CodexRuntime
    codex_calls = []

    def run_codex(self, req):
        codex_calls.append(req)
        return RunResult(text='{"status":"completed","summary":"codex ok"}', thread_id="codex-thread")

    monkeypatch.setattr(CodexRuntime, "run", run_codex)
    lingnet.node.save_config({"enabled": True, "model": "claude-model"})
    headers = bearer(lingnet)
    created = client.post('/api/lingnet/sessions', headers=headers,
                          json=request(runtime='codex', model='codex-model')).json()
    first = created['turns'][0]
    assert first['status'] == 'completed' and first['runtime'] == 'codex'
    assert codex_calls[-1].model == 'codex-model' and codex_calls[-1].resume is None
    assert runs == []
    assert lingnet.node.config()['runtime'] == 'claude-code'
    assert lingnet.node.config()['model'] == 'claude-model'
    url = f"/api/lingnet/sessions/{created['id']}/turns"
    # Omission uses the node default, never the preceding turn's override.
    assert client.post(url, headers=headers, json=request()).json()['runtime'] == 'claude-code'
    assert runs[-1].resume is None and runs[-1].model == 'claude-model'
    client.post(url, headers=headers, json=request(runtime='codex'))
    assert codex_calls[-1].resume == 'codex-thread' and codex_calls[-1].model == ''
    client.post(url, headers=headers, json=request())
    assert runs[-1].resume == 'thread-1'


def test_runtime_selection_rejects_unknown_and_preserves_permission(client, lingnet, runs):
    lingnet.node.save_config({'enabled': True})
    headers = bearer(lingnet)
    response = client.post('/api/lingnet/sessions', headers=headers, json=request(runtime='unknown'))
    assert response.status_code == 400 and runs == []
    assert lingnet.node.list_sessions() == []
    lingnet.node.save_config({'permission_mode': 'plan'})
    response = client.post('/api/lingnet/sessions', headers=headers, json=request(runtime='codex'))
    assert response.status_code == 400 and '权限模式' in response.json()['detail']


def test_queued_selection_survives_default_change(client, lingnet, runs, monkeypatch):
    lingnet.node.save_config({'enabled': True, 'model': 'original'})
    monkeypatch.setattr(lingnet.node, 'start_turn', lambda _: None)
    created = client.post('/api/lingnet/sessions', headers=bearer(lingnet), json=request()).json()
    turn = created['turns'][0]
    lingnet.node.save_config({'model': 'changed'})
    lingnet.node.run_turn(turn['id'])
    assert runs[-1].model == 'original'


def test_client_refuses_silent_default_on_old_peer(monkeypatch):
    from lingnet.peers import PeerClient
    from lingnet.errors import PeerError
    client = PeerClient('https://example.com', 'test')
    sent = []
    monkeypatch.setattr(client, 'manifest', lambda: {'capabilities': ['turns']})
    monkeypatch.setattr(client, 'request', lambda *a, **kw: sent.append(a))
    with pytest.raises(PeerError, match='升级'):
        client.send(request(runtime='codex'))
    assert sent == []


def test_old_storage_upgrade_retains_receipts_and_is_repeatable(tmp_path):
    import sqlite3
    from lingnet.store import SCHEMA, Store
    path = tmp_path / 'legacy.db'
    with sqlite3.connect(path) as db:
        db.executescript(SCHEMA)
        db.execute("INSERT INTO sessions(id, created_at, updated_at, runtime_thread_id) VALUES('s', 1, 1, 'legacy')")
        db.execute("INSERT INTO turns(id, session_id, created_at, updated_at) VALUES('t', 's', 1, 1)")
    store = Store(path)
    assert store.get_turn('t')['runtime'] == ''
    assert store.get_session('s')['runtime_threads'] == {}
    store.update_session('s', runtime_threads={'codex': 'new-thread'})
    reopened = Store(path)
    assert reopened.get_session('s')['runtime_threads'] == {'codex': 'new-thread'}
    assert reopened.get_session('s')['runtime_thread_id'] == 'legacy'


def test_mcp_forwards_runtime_and_reports_actual_selection(tmp_path, monkeypatch):
    from lingnet.peers import PeerClient
    from lingnet.node import new_trace
    config = ConfigStore(tmp_path)
    config.add_peer(url='https://peer.example', token='test', name='peer')
    captured = []

    def send(self, body, session_id=None):
        captured.append(body)
        return {'id': 't', 'session_id': 's', 'status': 'completed',
                'runtime': body['runtime'], 'model': body['model']}

    monkeypatch.setattr(PeerClient, 'send', send)
    monkeypatch.setattr(PeerClient, 'wait', lambda self, turn, **kw: turn)
    result = Server(tmp_path, new_trace(config.node()['node_id'])).ask_peer(
        'peer', 'repair', runtime='codex', model='test-model')
    assert captured[0]['runtime'] == result['runtime'] == 'codex'
    assert captured[0]['model'] == result['model'] == 'test-model'


def test_admin_config_and_token_rotation(client, lingnet):
    assert client.get("/api/lingnet/admin/node").status_code == 403
    old = bearer(lingnet)
    view = client.put("/api/lingnet/admin/node", headers=ADMIN,
                      json={"public_url": "https://example.com/", "enabled": True}).json()
    assert view["endpoint"] == "https://example.com/api/lingnet" and view["service"] is None
    assert view["connection"] == f"https://example.com/api/lingnet#{view['config']['token']}"
    assert view["status"] == "available" and view["config"]["permission_mode"] == "bypassPermissions"
    assert "admin_token" not in view["config"]
    bad = client.put("/api/lingnet/admin/node", headers=ADMIN, json={"permission_mode": "yolo"})
    assert bad.status_code == 400

    client.post("/api/lingnet/admin/node/token", headers=ADMIN)
    assert client.get("/api/lingnet/manifest", headers=old).status_code == 401
    assert client.get("/api/lingnet/manifest", headers=bearer(lingnet)).status_code == 200


def test_briefly_used_grants_fold_back_into_single_token(tmp_path):
    (tmp_path / "node.json").write_text(json.dumps({"node_id": "ln-old", "grants": [
        {"id": "a", "name": "默认", "token": "ln_original"}, {"id": "b", "name": "邀请", "token": "ln_extra"}]}))
    store = ConfigStore(tmp_path)
    assert store.node()["token"] == "ln_original" and store.admin_token().startswith("lna_")
    assert "grants" not in json.loads((tmp_path / "node.json").read_text())


def test_failed_token_attempts_are_rate_limited(client, lingnet):
    lingnet.node.limiter.per_source = 3
    for _ in range(3):
        assert client.get("/api/lingnet/manifest", headers={"Authorization": "Bearer guess"}).status_code == 401
    assert client.get("/api/lingnet/manifest", headers={"Authorization": "Bearer guess"}).status_code == 429
    assert client.get("/api/lingnet/manifest", headers=bearer(lingnet)).status_code == 429


def test_admin_talks_to_self(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    turn = client.post("/api/lingnet/admin/targets/self/sessions", headers=ADMIN, json={"instruction": "你好"}).json()
    assert turn["requester"]["kind"] == "user" and turn["status"] == "completed"
    sessions = client.get("/api/lingnet/admin/targets/self/sessions", headers=ADMIN).json()
    assert sessions[0]["requester_kind"] == "user"
    assert lingnet.node.platform.notices == []  # 人自己发起的不再通知


def test_peers_registry(client, lingnet, monkeypatch):
    from lingnet.peers import PeerClient

    monkeypatch.setattr(PeerClient, "manifest", lambda self: {
        "device_id": "ln-remote", "display_name": "远端", "status": "available", "lingnet": {"version": "0.1"}})
    peer = client.post("/api/lingnet/admin/peers", headers=ADMIN,
                       json={"connection": "https://remote.example/api/lingnet#ln_secret"}).json()
    assert peer["name"] == "远端" and peer["node_id"] == "ln-remote" and peer["status"] == "available"
    assert peer["url"] == "https://remote.example/api/lingnet" and peer["token"] == "ln_secret"
    duplicate = client.post("/api/lingnet/admin/peers", headers=ADMIN,
                            json={"url": "https://remote.example/api/lingnet", "token": "x"})
    assert duplicate.status_code == 400
    assert lingnet.node.config_store.peer("远端")["id"] == peer["id"]
    assert lingnet.node.config_store.peer("远")["id"] == peer["id"]
    assert client.delete(f"/api/lingnet/admin/peers/{peer['id']}", headers=ADMIN).status_code == 200
    assert client.get("/api/lingnet/admin/peers", headers=ADMIN).json() == []


def test_parse_connection():
    assert parse_connection(" https://a.example/api/lingnet/#ln_x ") == ("https://a.example/api/lingnet", "ln_x")
    with pytest.raises(LingnetError):
        parse_connection("https://a.example/api/lingnet")


def test_mcp_server_tools(lingnet, monkeypatch):
    from lingnet.peers import PeerClient

    lingnet.node.config_store.add_peer(url="https://remote.example/api/lingnet", token="ln_t", name="远端")
    sent = []

    def fake_send(self, body, session_id=None):
        sent.append(body)
        return {"id": "turn-1", "session_id": "s-1", "status": "completed", "result_report": {"summary": "好了"}}

    monkeypatch.setattr(PeerClient, "send", fake_send)
    server = Server(lingnet.node.dir, {"trace_id": "t", "hops": 1, "origin": "ln-origin"})
    init = server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}})
    assert init["result"]["protocolVersion"] == "2025-03-26"
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    names = [tool["name"] for tool in server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]]
    assert names == ["list_peers", "ask_peer", "get_turn", "cancel_turn", "send_message", "send_file", "fetch_file", "run_command", "delete_file"]
    result = server.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                            "params": {"name": "ask_peer", "arguments": {"peer": "远端", "instruction": "在吗"}}})["result"]
    assert json.loads(result["content"][0]["text"])["reply"] == "好了"
    assert sent[0]["context"][TRACE_KEY] == {"trace_id": "t", "hops": 2, "origin": "ln-origin"}
    missing = server.handle({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                             "params": {"name": "ask_peer", "arguments": {"peer": "不存在", "instruction": "x"}}})
    assert missing["result"]["isError"]


def test_parse_report_fallback():
    assert parse_report('{"summary": "s", "findings": ["a"]}')["findings"] == ["a"]
    loose = parse_report("没有 JSON")
    assert loose["status"] == "partial" and loose["final_message"] == "没有 JSON"


def test_copy_and_import_config_pairs_devices(client, lingnet, tmp_path, monkeypatch):
    """A“复制本机配置”得到 JSON，B“导入配置”后即可联系 A；重复导入只更新令牌。"""
    assert client.get("/api/lingnet/admin/node/export", headers=ADMIN).status_code == 400  # 还没填对外地址
    lingnet.node.save_config({"public_url": "https://a.example"})
    exported = client.get("/api/lingnet/admin/node/export", headers=ADMIN).json()
    assert exported == {"lingnet": 1, "node_id": lingnet.node.config()["node_id"], "name": "测试节点", "host": "TestHost",
                        "url": "https://a.example/api/lingnet", "token": lingnet.node.config()["token"]}
    # 本机导入自己的配置会被拦下。
    assert client.post("/api/lingnet/admin/peers/import", headers=ADMIN, json={"config": exported}).status_code == 400

    other = Lingnet(FakeHost(tmp_path / "b"), QuietPlatform())
    monkeypatch.setattr("lingnet.node.check_peer", lambda store, peer_id: store.peer(peer_id))
    peer = other.node.import_config(json.dumps(exported))  # 剪贴板里是字符串
    assert peer["url"] == exported["url"] and peer["name"] == "测试节点" and peer["token"] == exported["token"]
    other.node.config_store.update_peer(peer["id"], {"node_id": exported["node_id"]})
    other.node.import_config({**exported, "token": "ln_rotated"})
    assert [(p["url"], p["token"]) for p in other.node.config_store.peers()] == [(exported["url"], "ln_rotated")]
    assert other.node.import_config("https://c.example/api/lingnet#ln_c")["url"] == "https://c.example/api/lingnet"
    with pytest.raises(LingnetError):
        other.node.import_config('{"hello": 1}')


def test_cancel_signal_cannot_overwrite_finished_stage(tmp_path, monkeypatch):
    instance = Lingnet(FakeHost(tmp_path), QuietPlatform())
    node = instance.node
    node.save_config({"enabled": True})
    monkeypatch.setattr(node, "start_turn", lambda turn_id: None)
    turn = node.create_session(requester={"kind": "device", "id": "peer"},
                               request_type="ask", instruction="取消竞态", context={}, title="")["turns"][0]

    class ImmediateCancel:
        def set(self):
            # 模拟执行线程在收到信号的一刻就落成终态。
            node.store.update_turn(turn["id"], status="failed", stage_label="已取消")

    node._cancels[turn["id"]] = ImmediateCancel()
    assert node.cancel_turn(turn["id"])["stage_label"] == "已取消"
    node.store.mark_turn_stopping(turn["id"])
    assert node.get_turn(turn["id"])["stage_label"] == "已取消"


def test_cancel_turn_stops_running_and_queued(tmp_path, monkeypatch):
    import threading
    from lingnet.platform import Cancelled
    started = threading.Event()

    def blocking_run(self, request):
        started.set()
        assert request.cancel.wait(5)
        raise Cancelled("已取消")

    monkeypatch.setattr(ClaudeCodeRuntime, "run", blocking_run)
    instance = Lingnet(FakeHost(tmp_path), QuietPlatform())
    node = instance.node
    node.save_config({"enabled": True})
    requester = {"kind": "device", "id": "ln-peer", "display_name": "对端"}
    first = node.create_session(requester=requester, request_type="ask", instruction="一", context={}, title="")["turns"][0]
    assert started.wait(5)
    second = node.append_turn(first["session_id"], requester=requester, request_type="ask", instruction="二", context={})
    assert node.get_turn(second["id"])["status"] == "pending"  # 排在第一轮之后

    node.cancel_turn(second["id"])
    node.cancel_turn(first["id"])
    for turn_id in (first["id"], second["id"]):
        for _ in range(50):
            if node.get_turn(turn_id)["status"] == "failed":
                break
            time.sleep(0.1)
        turn = node.get_turn(turn_id)
        assert turn["status"] == "failed" and turn["stage_label"] == "已取消"
        assert node.cancel_turn(turn_id)["status"] == "failed"  # 已结束的再取消原样返回


def test_cancel_turn_api(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    turn = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request()).json()["turns"][0]
    response = client.post(f"/api/lingnet/turns/{turn['id']}/cancel", headers=bearer(lingnet))
    assert response.status_code == 200 and response.json()["status"] == "completed"
    assert client.post("/api/lingnet/turns/nope/cancel", headers=bearer(lingnet)).status_code == 404
    admin = client.post(f"/api/lingnet/admin/targets/self/turns/{turn['id']}/cancel", headers=ADMIN)
    assert admin.status_code == 200


def test_restart_resumes_interrupted_turn_then_gives_up(lingnet, runs):
    from lingnet.node import MAX_RESUMES, RESUMES_KEY
    node = lingnet.node
    node.save_config({"enabled": True})
    turn = node.create_session(requester=request()["requester"], request_type="delegate", instruction="下载素材",
                               context={}, title="")["turns"][0]
    # 模拟执行到一半服务重启：轮次停在 running，重启后自动续跑，提示词说明被中断过
    node.store.update_turn(turn["id"], status="running", stage="calling_ai")
    assert lingnet.startup() == 1
    resumed = node.get_turn(turn["id"])
    assert resumed["status"] == "completed" and resumed["context"][RESUMES_KEY] == 1
    assert "被中断" in runs[-1].prompt and RESUMES_KEY not in runs[-1].prompt
    # 续跑次数用完才落成失败
    node.store.update_turn(turn["id"], status="running", context={RESUMES_KEY: MAX_RESUMES})
    lingnet.startup()
    assert node.get_turn(turn["id"])["status"] == "failed" and len(runs) == 2


def test_restart_does_not_steal_live_owners_turn_and_claims_orphan_once(tmp_path, lingnet, runs):
    """同一数据目录里另起一个灵网（如脚本/测试导入了宿主应用）：活着的执行者手里的轮次不能被续跑；
    执行者进程不在了，多个同时启动的实例也只有一个认领续跑。"""
    from lingnet.node import RESUMES_KEY
    node = lingnet.node
    node.save_config({"enabled": True})
    turn = node.create_session(requester=request()["requester"], request_type="delegate", instruction="干活",
                               context={}, title="")["turns"][0]
    node.store.update_turn(turn["id"], status="running", stage="calling_ai")
    node._cancels[turn["id"]] = threading.Event()  # 本实例的线程还在跑它

    others = [Lingnet(FakeHost(tmp_path), QuietPlatform()) for _ in range(3)]
    for other in others:
        monkey_sync(other)
        assert other.startup() == 0
    assert node.get_turn(turn["id"])["status"] == "running" and len(runs) == 1

    # 原执行者进程没了（pid 不存在）：三个实例并发启动，只续跑一次
    node.store.update_turn(turn["id"], owner="999999999:gone")
    barrier = threading.Barrier(len(others))

    def boot(instance):
        barrier.wait()
        instance.startup()

    threads = [threading.Thread(target=boot, args=(other,)) for other in others]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    resumed = node.get_turn(turn["id"])
    assert resumed["status"] == "completed" and resumed["context"][RESUMES_KEY] == 1 and len(runs) == 2


def monkey_sync(instance):
    instance.node.start_turn = instance.node.run_turn


def test_request_id_makes_turn_creation_idempotent(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    body = request(context={"request_id": "r-1"})
    first = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=body).json()
    again = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=body).json()
    assert again["id"] == first["id"] and again["turns"][0]["id"] == first["turns"][0]["id"] and len(runs) == 1
    follow = request(instruction="再看看内存", context={"request_id": "r-2"})
    second = client.post(f"/api/lingnet/sessions/{first['id']}/turns", headers=bearer(lingnet), json=follow).json()
    repeat = client.post(f"/api/lingnet/sessions/{first['id']}/turns", headers=bearer(lingnet), json=follow).json()
    assert repeat["id"] == second["id"] and len(runs) == 2
    assert "request_id" not in runs[-1].prompt


def test_client_retries_transient_errors_and_keeps_waiting(monkeypatch):
    from lingnet.errors import PeerError
    from lingnet.peers import PeerClient
    monkeypatch.setattr(time, "sleep", lambda s: None)
    client = PeerClient("https://peer", "t", retry_seconds=60)
    replies = iter([PeerError("无法连接"), PeerError("HTTP 502", status=502), b'{"turns": [{"id": "x", "status": "running"}]}',
                    PeerError("无法连接"), b'{"id": "x", "status": "completed"}'])
    bodies = []

    def fake_send(method, path, data, content_type, params, timeout):
        bodies.append(json.loads(data) if data else None)
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(client, "_send", fake_send)
    turn = client.send({"instruction": "x"})
    # 三次发送带同一个 request_id，对端据此去重
    assert len({b["context"]["request_id"] for b in bodies}) == 1 and len(bodies) == 3
    assert client.wait(turn, timeout=60, interval=0)["status"] == "completed"
    # 4xx 不重试
    monkeypatch.setattr(client, "_send", lambda *a: (_ for _ in ()).throw(PeerError("HTTP 401", status=401)))
    with pytest.raises(PeerError):
        client.get_turn("x")


def test_busy_in_reports_unfinished_turns_out_of_process(lingnet, tmp_path):
    from lingnet import busy_in
    node = lingnet.node
    assert busy_in(tmp_path / "nowhere") == 0 and busy_in(node.dir) == 0
    node.save_config({"enabled": True})
    turn = node.create_session(requester=request()["requester"], request_type="ask", instruction="x", context={}, title="")["turns"][0]
    node.store.update_turn(turn["id"], status="running")
    assert busy_in(node.dir) == 1


class ResourceHost(FakeHost):
    SECRET = "sk-test-private-credential-123456"

    def list_resources(self):
        return [{"id": "custom-demo", "label": "Demo", "base_url": "https://demo.example/v1", "key_hint": "sk-t…3456"}]

    def get_resource(self, resource_id):
        if resource_id == "custom-demo":
            return {**self.list_resources()[0], "api_key": self.SECRET}
        if resource_id == "custom-off":
            raise LingnetError("百炼已停用，须用户同意")
        return None


def test_resources_require_token_and_host_support(client, lingnet, tmp_path):
    # 默认宿主不提供资源。
    assert client.get("/api/lingnet/resources", headers=bearer(lingnet)).status_code == 404
    instance = Lingnet(ResourceHost(tmp_path / "r"), QuietPlatform())
    app = FastAPI()
    for router in instance.routers():
        app.include_router(router)
    with TestClient(app) as test_client:
        assert test_client.get("/api/lingnet/resources").status_code == 401
        listed = test_client.get("/api/lingnet/resources", headers=bearer(instance)).json()["items"]
        assert ResourceHost.SECRET not in json.dumps(listed)
        item = test_client.get("/api/lingnet/resources/custom-demo", headers=bearer(instance)).json()
        assert item["api_key"] == ResourceHost.SECRET
        assert test_client.get("/api/lingnet/resources/missing", headers=bearer(instance)).status_code == 404
        refused = test_client.get("/api/lingnet/resources/custom-off", headers=bearer(instance))
        assert refused.status_code == 403 and "须用户同意" in refused.json()["detail"]


def test_render_and_run_fill_placeholders(tmp_path):
    from lingnet import resources

    class Peer:
        def get_resource(self, resource_id):
            return ResourceHost(tmp_path).get_resource(resource_id) or {}

    template = tmp_path / "env.tpl"
    template.write_text("BASE={{resource:custom-demo.base_url}}\nKEY={{ resource:custom-demo.api_key }}\n")
    output = tmp_path / "out" / ".env"
    assert resources.render_file(Peer(), template, output) == ["custom-demo.base_url", "custom-demo.api_key"]
    assert output.read_text() == f"BASE=https://demo.example/v1\nKEY={ResourceHost.SECRET}\n"
    if sys.platform != "win32":  # Windows 的 chmod 不提供 POSIX 权限位。
        assert (output.stat().st_mode & 0o777) == 0o600
    probe = tmp_path / "probe"
    code = resources.run(Peer(), ["DEMO_KEY=custom-demo.api_key"],
                         [sys.executable, "-c", "import os, pathlib; "
                          f"assert os.environ['DEMO_KEY'] == {ResourceHost.SECRET!r}; "
                          f"pathlib.Path({str(probe)!r}).touch()"])
    assert code == 0 and probe.exists()
    with pytest.raises(LingnetError):
        resources.render(Peer(), "{{resource:custom-demo.missing}}")


def test_native_reply_passes_words_through(client, lingnet, monkeypatch):
    """对方 AI 收到原话、回原话：不包 JSON 工单，也不要求 JSON 报告；用量记进报告。"""
    calls = []

    def fake_run(self, request):
        calls.append(request)
        return RunResult(text="## 磁盘还剩 120G\n\n详细：C 盘 80G。", thread_id="thread-9",
                         usage={"input_tokens": 10, "output_tokens": 5, "cost_usd": 0.01})

    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    lingnet.node.save_config({"enabled": True})
    body = request()
    body["requester"]["session"] = "cc-local-1"
    created = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=body).json()
    assert created["peer_ref"] == "cc-local-1"
    report = created["turns"][0]["result_report"]
    assert report["final_message"] == "## 磁盘还剩 120G\n\n详细：C 盘 80G。" and report["summary"] == "磁盘还剩 120G"
    assert report["usage"]["output_tokens"] == 5 and "findings" not in report
    assert calls[0].prompt.endswith("对端：\n\n看看磁盘空间") and "{" not in calls[0].prompt
    assert "JSON" not in calls[0].system_prompt
    client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet),
                json=request(instruction="内存呢", request_type="diagnose"))
    assert calls[1].prompt == "对端（排查）：\n\n内存呢" and calls[1].resume == "thread-9"


def test_reply_report_keeps_legacy_and_formatted_answers():
    legacy = reply_report('{"status": "partial", "summary": "s", "not_verified": ["x"], "final_message": "全文"}')
    assert legacy["status"] == "partial" and legacy["final_message"] == "全文" and legacy["not_verified"] == ["x"]
    # 请求方指定 JSON 格式（如微信中转）时，原样作为 final_message
    wechat = reply_report('{"action": "reply", "text": "好", "question_seqs": [1]}')
    assert json.loads(wechat["final_message"])["action"] == "reply"
    fenced = reply_report('```json\n{"action": "ignore", "text": "", "question_seqs": []}\n```')
    assert json.loads(fenced["final_message"])["action"] == "ignore"
    nested = reply_report('{"status": "completed", "final_message": {"action": "defer"}}')
    assert json.loads(nested["final_message"]) == {"action": "defer"}
    assert reply_report("")["summary"] == "（没有回复文字）"


def test_get_turn_long_poll_returns_when_finished(client, lingnet):
    lingnet.node.save_config({"enabled": True})
    lingnet.node.start_turn = lambda turn_id: None  # 留在 pending
    created = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request()).json()
    turn_id = created["turns"][0]["id"]
    started = time.monotonic()
    assert client.get(f"/api/lingnet/turns/{turn_id}?wait=2", headers=bearer(lingnet)).json()["status"] == "pending"
    assert time.monotonic() - started >= 1.5
    lingnet.node.run_turn(turn_id)
    started = time.monotonic()
    assert client.get(f"/api/lingnet/turns/{turn_id}?wait=30", headers=bearer(lingnet)).json()["status"] == "completed"
    assert time.monotonic() - started < 1


def test_ask_peer_links_local_session_to_peer_session(tmp_path, monkeypatch):
    """首轮不带对方 id，记下对方回的会话；同一本机会话+话题自动接续，换话题或 new 另开。"""
    from lingnet.peers import PeerClient
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "cc-1")
    config = ConfigStore(tmp_path)
    config.add_peer(url="https://peer.example", token="t", name="peer")
    sent = []

    def send(self, body, session_id=None):
        sent.append((body, session_id))
        return {"id": f"turn-{len(sent)}", "session_id": session_id or f"remote-{len(sent)}", "status": "completed",
                "result_report": {"final_message": "ok"}}

    monkeypatch.setattr(PeerClient, "send", send)
    server = Server(tmp_path, {"trace_id": "t", "hops": 0, "origin": "me"})
    assert server.ask_peer("peer", "一")["session_id"] == "remote-1"
    assert sent[0][0]["requester"]["session"] == "cc-1" and sent[0][1] is None
    assert server.ask_peer("peer", "二")["session_id"] == "remote-1"
    assert server.ask_peer("peer", "另一件", topic="b")["session_id"] == "remote-3"
    assert server.ask_peer("peer", "三")["session_id"] == "remote-1"
    assert server.ask_peer("peer", "重开", new=True)["session_id"] == "remote-5"
    assert server.ask_peer("peer", "接新的")["session_id"] == "remote-5"
    # 默认话题隔了两小时以上再联系，开新会话；显式话题一直接续
    import sqlite3
    with sqlite3.connect(tmp_path / "lingnet.db") as db:
        db.execute("UPDATE links SET updated_at = updated_at - 3 * 3600")
    assert server.ask_peer("peer", "隔天")["session_id"] == "remote-7"
    assert server.ask_peer("peer", "b 的事", topic="b")["session_id"] == "remote-3"


def test_client_wait_uses_long_poll(monkeypatch):
    from lingnet.peers import PeerClient
    client = PeerClient("https://peer", "t")
    params = []

    def fake_send(method, path, data, content_type, params_, timeout):
        params.append((params_, timeout))
        return b'{"id": "x", "status": "completed"}'

    monkeypatch.setattr(client, "_send", fake_send)
    assert client.wait({"id": "x", "status": "running"}, timeout=600)["status"] == "completed"
    assert params == [({"wait": 40}, 70)]


def test_claude_runtime_streams_progress_and_reads_result(lingnet, monkeypatch):
    """stream-json：工具调用报进度（刷新心跳和当前在做什么），最后的 result 事件给回复、会话 id 和用量。"""
    from lingnet.runtime import RunRequest
    from lingnet.runtime.claude_code import ClaudeCodeRuntime as Runtime
    monkeypatch.undo()  # 用真的 ClaudeCodeRuntime.run，只替换子进程
    events = [{"type": "system"},
              {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {"command": "git  pull"}}]}},
              {"type": "assistant", "message": {"content": [{"type": "text", "text": "好了"}]}},
              {"type": "result", "result": "已更新", "session_id": "cc-9", "usage": {"input_tokens": 3, "output_tokens": 2},
               "total_cost_usd": 0.02, "num_turns": 2}]
    seen = {}

    def fake_run(command, *, on_line, idle_timeout, **kwargs):
        seen.update(command=command, idle=idle_timeout)
        for event in events:
            on_line(json.dumps(event) + "\n")
        return subprocess.CompletedProcess(command, 0, "", "")

    platform = QuietPlatform()
    monkeypatch.setattr(platform, "run", fake_run)
    progress = []
    result = Runtime(platform).run(RunRequest(prompt="x", system_prompt="s", cwd=Path("."), idle_timeout=600,
                                              progress=progress.append))
    assert "stream-json" in seen["command"] and seen["idle"] == 600
    assert progress == ["Bash：git pull", "回复中"]
    assert result.text == "已更新" and result.thread_id == "cc-9"
    assert result.usage == {"input_tokens": 3, "output_tokens": 2, "num_turns": 2}


def test_turn_progress_updates_heartbeat_and_stage(client, lingnet, monkeypatch):
    def fake_run(self, request):
        request.progress("Bash：ls")
        stage.append(lingnet.node.store.get_turn(turn_ids[-1])["stage_label"] if turn_ids else None)
        return RunResult(text="ok", thread_id="t")

    stage, turn_ids = [], []
    original = lingnet.node.store.create_turn

    def create_turn(**fields):
        turn = original(**fields)
        turn_ids.append(turn["id"])
        return turn

    monkeypatch.setattr(lingnet.node.store, "create_turn", create_turn)
    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    lingnet.node.save_config({"enabled": True})
    client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request())
    assert stage == ["Claude Code · Bash：ls"]


def test_background_exec_returns_job_then_long_polls(client, lingnet):
    lingnet.node.save_config({"remote_control": True})
    command = f'"{sys.executable}" -c "import time; time.sleep(1.5); print(42)"'
    job = client.post("/api/lingnet/exec", headers=bearer(lingnet),
                      json={"command": command, "timeout": 30, "background": True}).json()
    assert job["status"] == "running"
    done = client.get(f"/api/lingnet/exec/{job['job_id']}?wait=10", headers=bearer(lingnet)).json()
    assert done["status"] == "completed" and done["exit_code"] == 0 and done["stdout"].strip() == "42"
    assert client.get("/api/lingnet/exec/missing", headers=bearer(lingnet)).status_code == 404


def test_claude_code_relay_continues_same_session(monkeypatch):
    """API 临时报错：等一会儿在出错的会话里发「继续」，成功就返回；认证类错误不续流。"""
    import lingnet.runtime.claude_code as cc
    from lingnet.runtime import RunRequest
    from lingnet.runtime.base import RuntimeError_

    monkeypatch.setattr(cc, "RELAY_WAIT_SECONDS", 0)
    calls = []
    outcomes = [cc._Transient("API Error: 499 Client Closed Request", "sess-1"),
                cc._Transient("API Error: 502", "sess-1"),
                RunResult(text="好了", thread_id="sess-1")]

    def fake_once(self, request):
        calls.append((request.prompt, request.resume))
        outcome = outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(cc.ClaudeCodeRuntime, "_once", fake_once)
    runtime = cc.ClaudeCodeRuntime(QuietPlatform())
    request = RunRequest(prompt="原题", system_prompt="", cwd=Path("."), idle_timeout=60, resume=None)
    assert runtime.run(request).text == "好了"
    assert calls == [("原题", None), ("继续", "sess-1"), ("继续", "sess-1")]

    assert not cc._transient("API Error: 401 authentication failed")
    assert cc._transient("API Error: 499 Client Closed Request")


def test_claude_code_relay_restarts_then_gives_up(monkeypatch):
    """续流 3 次都失败：用原提示词重做一次，还不行就报错。"""
    import lingnet.runtime.claude_code as cc
    from lingnet.runtime import RunRequest
    from lingnet.runtime.base import RuntimeError_

    monkeypatch.setattr(cc, "RELAY_WAIT_SECONDS", 0)
    calls = []

    def fake_once(self, request):
        calls.append((request.prompt, request.resume))
        raise cc._Transient("API Error: 529 overloaded", "sess-x")

    monkeypatch.setattr(cc.ClaudeCodeRuntime, "_once", fake_once)
    runtime = cc.ClaudeCodeRuntime(QuietPlatform())
    with pytest.raises(RuntimeError_, match="已续流 3 次"):
        runtime.run(RunRequest(prompt="原题", system_prompt="", cwd=Path("."), idle_timeout=60, resume="old"))
    assert calls == [("原题", "old"), *[("继续", "sess-x")] * 3, ("原题", "old"), *[("继续", "sess-x")] * 3]


def test_steer_merges_into_running_turn(client, lingnet, monkeypatch):
    """会话正有一轮在跑时，steer 的新消息写进那一轮的输入，随它一起结束、拿同一份回复；没在跑就照常排队。"""
    import queue
    import threading
    started = threading.Event()

    def fake_run(self, request):
        q = queue.Queue()
        request.steering.attach(q, lambda text: text)
        started.set()
        extra = q.get(timeout=10)
        request.steering.close()
        return RunResult(text=f"做完了，也照补充做了：{extra.splitlines()[-1]}", thread_id="t")

    monkeypatch.setattr(ClaudeCodeRuntime, "run", fake_run)
    monkeypatch.setattr(lingnet.node, "start_turn",
                        lambda turn_id: threading.Thread(target=lingnet.node.run_turn, args=(turn_id,), daemon=True).start())
    lingnet.node.save_config({"enabled": True})
    created = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=request()).json()
    assert started.wait(10)
    merged = client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet),
                         json=request(instruction="顺便看看内存", steer=True)).json()
    assert merged["status"] == "running" and merged["stage_label"] == "已并入正在执行的一轮"
    main = client.get(f"/api/lingnet/turns/{created['turns'][0]['id']}?wait=10", headers=bearer(lingnet)).json()
    assert main["result_report"]["final_message"] == "做完了，也照补充做了：顺便看看内存"
    after = client.get(f"/api/lingnet/turns/{merged['id']}?wait=10", headers=bearer(lingnet)).json()
    assert after["status"] == "completed" and after["result_report"] == main["result_report"]
    # 没有在跑的轮次时 steer 照常起新一轮
    monkeypatch.setattr(ClaudeCodeRuntime, "run", lambda self, request: RunResult(text="新一轮", thread_id="t"))
    queued = client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet),
                         json=request(instruction="再来", steer=True)).json()
    done = client.get(f"/api/lingnet/turns/{queued['id']}?wait=10", headers=bearer(lingnet)).json()
    assert done["result_report"]["final_message"] == "新一轮" and "merged_into" not in done["context"]


def test_claude_runtime_steering_uses_stream_json_input(lingnet, monkeypatch):
    import queue
    from lingnet.runtime import RunRequest
    from lingnet.runtime.base import Steering
    from lingnet.runtime.claude_code import ClaudeCodeRuntime as Runtime
    monkeypatch.undo()
    seen = {}

    def fake_run(command, *, input, on_line, stdin_queue, **kwargs):
        seen.update(command=command, input=input)
        assert steering.offer("补一句")
        seen["supplement"] = stdin_queue.get_nowait()
        on_line(json.dumps({"type": "result", "result": "好了", "session_id": "cc-1"}) + "\n")
        seen["closed"] = stdin_queue.get_nowait() is None and not steering.offer("太晚了")
        return subprocess.CompletedProcess(command, 0, "", "")

    platform = QuietPlatform()
    monkeypatch.setattr(platform, "run", fake_run)
    steering = Steering()
    result = Runtime(platform).run(RunRequest(prompt="看磁盘", system_prompt="s", cwd=Path("."), idle_timeout=60,
                                              steering=steering))
    assert "--input-format" in seen["command"] and json.loads(seen["input"])["message"]["content"] == "看磁盘"
    assert json.loads(seen["supplement"])["message"]["content"] == "补一句" and seen["closed"]
    assert result.text == "好了"
