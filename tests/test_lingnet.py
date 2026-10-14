import json
import urllib.parse

import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from lingnet import Lingnet
from lingnet.config import ConfigStore, parse_connection
from lingnet.errors import LingnetError
from lingnet.host import Host
from lingnet.mcp import Server
from lingnet.node import MAX_HOPS, TRACE_KEY, parse_report
from lingnet.peers import IDENTITY_HEADER, PeerClient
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


def grant_token(lingnet):
    grants = lingnet.node.config_store.grants() or [lingnet.node.config_store.add_grant("对端")]
    return grants[0]["token"]


def bearer(lingnet):
    return {"Authorization": f"Bearer {grant_token(lingnet)}"}


def request(**extra):
    return {"requester": {"kind": "device", "id": "ln-peer", "display_name": "对端"},
            "request_type": "ask", "instruction": "看看磁盘空间", **extra}


def test_peer_api_requires_node_token(client, lingnet):
    assert client.get("/api/lingnet/manifest").status_code == 401
    assert client.get("/api/lingnet/manifest", headers={"Authorization": "Bearer wrong"}).status_code == 401
    manifest = client.get("/api/lingnet/manifest", headers=bearer(lingnet)).json()
    assert manifest["status"] == "disabled" and manifest["lingnet"]["node_id"].startswith("ln-")
    # CodeYun 旧实现走 /api/device-agent 与 X-Device-Token。
    legacy = {"X-Device-Token": grant_token(lingnet)}
    assert client.get("/api/device-agent/manifest", headers=legacy).json()["display_name"] == "测试节点"
    assert client.put("/api/lingnet/config", headers=bearer(lingnet), json={}).status_code == 403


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
    assert runs[0].resume is None and runs[0].permission_mode == "default"
    assert "lingnet" in runs[0].mcp_servers

    second = client.post(f"/api/lingnet/sessions/{created['id']}/turns", headers=bearer(lingnet),
                         json=request(instruction="再看看内存")).json()
    assert second["status"] == "completed" and runs[1].resume == "thread-1"
    detail = client.get(f"/api/lingnet/sessions/{created['id']}", headers=bearer(lingnet)).json()
    assert [t["instruction"] for t in detail["turns"]] == ["看看磁盘空间", "再看看内存"]
    # 其他设备的请求完成后通知本机的人。
    assert lingnet.node.platform.notices[-1] == ("灵网 · 对端", "第2轮")


def test_call_chain_hop_limit(client, lingnet, runs):
    lingnet.node.save_config({"enabled": True})
    deep = request(context={TRACE_KEY: {"trace_id": "t", "hops": MAX_HOPS + 1, "origin": "ln-a"}})
    response = client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=deep)
    assert response.status_code == 400 and "跳" in response.json()["detail"]
    # 到达上限的那一跳仍会处理，但不再提供联系其他设备的工具。
    edge = request(context={TRACE_KEY: {"trace_id": "t", "hops": MAX_HOPS, "origin": "ln-a"}})
    assert client.post("/api/lingnet/sessions", headers=bearer(lingnet), json=edge).status_code == 200
    assert runs[-1].mcp_servers == {}


def test_admin_config_and_grants(client, lingnet):
    assert client.get("/api/lingnet/admin/node").status_code == 403
    view = client.put("/api/lingnet/admin/node", headers=ADMIN,
                      json={"public_url": "https://example.com/", "enabled": True, "permission_mode": "bypassPermissions"}).json()
    assert view["endpoint"] == "https://example.com/api/lingnet"
    assert view["status"] == "available" and view["config"]["permission_mode"] == "bypassPermissions"
    assert "token" not in view["config"] and "admin_token" not in view["config"] and view["service"] is None
    bad = client.put("/api/lingnet/admin/node", headers=ADMIN, json={"permission_mode": "yolo"})
    assert bad.status_code == 400

    # 每台设备一个令牌，吊销一个不影响另一个。
    a = client.post("/api/lingnet/admin/grants", headers=ADMIN, json={"name": "CodeYun"}).json()
    b = client.post("/api/lingnet/admin/grants", headers=ADMIN, json={"name": "笔记本"}).json()
    assert a["connection"] == f"https://example.com/api/lingnet#{a['token']}"
    assert [g["name"] for g in client.get("/api/lingnet/admin/node", headers=ADMIN).json()["grants"]] == ["CodeYun", "笔记本"]
    client.delete(f"/api/lingnet/admin/grants/{a['id']}", headers=ADMIN)
    assert client.get("/api/lingnet/manifest", headers={"Authorization": f"Bearer {a['token']}"}).status_code == 401
    assert client.get("/api/lingnet/manifest", headers={"Authorization": f"Bearer {b['token']}"}).status_code == 200


def test_legacy_single_token_becomes_default_grant(tmp_path):
    (tmp_path / "node.json").write_text(json.dumps({"node_id": "ln-old", "token": "ln_legacy"}), encoding="utf-8")
    store = ConfigStore(tmp_path)
    assert store.node()["node_id"] == "ln-old"
    assert [(g["name"], g["token"]) for g in store.grants()] == [("默认", "ln_legacy")]
    assert store.find_grant("ln_legacy") and not store.find_grant("ln_other")
    assert store.admin_token().startswith("lna_")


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
    assert names == ["list_peers", "ask_peer", "get_turn"]
    result = server.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                            "params": {"name": "ask_peer", "arguments": {"peer": "远端", "instruction": "在吗"}}})["result"]
    assert json.loads(result["content"][0]["text"])["report"] == {"summary": "好了"}
    assert sent[0]["context"][TRACE_KEY] == {"trace_id": "t", "hops": 2, "origin": "ln-origin"}
    missing = server.handle({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                             "params": {"name": "ask_peer", "arguments": {"peer": "不存在", "instruction": "x"}}})
    assert missing["result"]["isError"]


def test_parse_report_fallback():
    assert parse_report('{"summary": "s", "findings": ["a"]}')["findings"] == ["a"]
    loose = parse_report("没有 JSON")
    assert loose["status"] == "partial" and loose["final_message"] == "没有 JSON"


def test_copy_and_import_config_pairs_devices(client, lingnet, tmp_path, monkeypatch, runs):
    """A 复制本机配置（新发令牌）→ B 导入；B 第一次连上来时 A 的邀请授权按 B 的身份改名。"""
    assert client.post("/api/lingnet/admin/invite", headers=ADMIN, json={}).status_code == 400  # 还没填对外地址
    lingnet.node.save_config({"public_url": "https://a.example", "enabled": True})
    invite = client.post("/api/lingnet/admin/invite", headers=ADMIN, json={}).json()
    assert invite["lingnet"] == "invite" and invite["url"] == "https://a.example/api/lingnet"
    assert invite["node_id"] == lingnet.node.config()["node_id"] and invite["token"].startswith("ln_")
    pending = next(g for g in lingnet.node.config_store.grants() if g["token"] == invite["token"])
    assert pending["pending"] and pending["name"].startswith("邀请")

    # 本机导入自己的配置会被拦下。
    assert client.post("/api/lingnet/admin/peers/import", headers=ADMIN, json={"invite": invite}).status_code == 400

    other = Lingnet(FakeHost(tmp_path / "b"), QuietPlatform())
    monkeypatch.setattr("lingnet.node.check_peer", lambda store, peer_id, identity=None: store.peer(peer_id))
    peer = other.node.import_invite(json.dumps(invite))  # 剪贴板里是字符串
    assert peer["url"] == invite["url"] and peer["name"] == invite["name"]
    # 再次导入（对方重新复制）只更新令牌，不重复添加。
    again = {**invite, "token": "ln_new"}
    other.node.config_store.update_peer(peer["id"], {"node_id": invite["node_id"]})
    other.node.import_invite(again)
    assert [(p["url"], p["token"]) for p in other.node.config_store.peers()] == [(invite["url"], "ln_new")]
    assert other.node.import_invite("https://c.example/api/lingnet#ln_c")["url"] == "https://c.example/api/lingnet"
    with pytest.raises(LingnetError):
        other.node.import_invite('{"hello": 1}')

    # B 带着身份头第一次访问 A。
    client_b = PeerClient(invite["url"], invite["token"], identity=other.node.identity())
    headers = {k: v for k, v in [("Authorization", f"Bearer {invite['token']}"),
                                 (IDENTITY_HEADER, urllib.parse.quote(json.dumps(client_b.identity, ensure_ascii=False)))]}
    assert client.get("/api/lingnet/manifest", headers=headers).status_code == 200
    claimed = next(g for g in lingnet.node.config_store.grants() if g["token"] == invite["token"])
    assert not claimed["pending"] and claimed["name"] == other.node.display_name()
    assert claimed["peer_node_id"] == other.node.config()["node_id"]
