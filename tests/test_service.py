import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from lingnet.config import ConfigStore
from lingnet.server import Service


class FakeHostAuth(BaseHTTPRequestHandler):
    """宿主的管理员核验接口：只认 Bearer host-admin。"""

    def do_GET(self):
        ok = self.headers.get("Authorization") == "Bearer host-admin"
        self.send_response(200 if ok else 401)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


@pytest.fixture
def host_auth():
    server = HTTPServer(("127.0.0.1", 0), FakeHostAuth)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/check"
    server.shutdown()


@pytest.fixture
def service(tmp_path, host_auth):
    (tmp_path / "host.json").write_text(json.dumps({"name": "TestHost", "auth_url": host_auth,
                                                    "node_defaults": {"display_name": "独立节点", "cwd": str(tmp_path)}}))
    return Service(tmp_path)


def test_service_admin_accepts_host_login_or_admin_token(service, tmp_path):
    client = TestClient(service.app)
    assert client.get("/api/lingnet/health").json()["ok"] is True
    assert "<title>" in client.get("/api/lingnet/ui").text
    assert client.get("/api/lingnet/admin/node").status_code == 401
    assert client.get("/api/lingnet/admin/node", headers={"Authorization": "Bearer someone"}).status_code == 401
    view = client.get("/api/lingnet/admin/node", headers={"Authorization": "Bearer host-admin"}).json()
    assert view["host"] == "TestHost" and view["display_name"] == "独立节点" and view["service"]["mode"] == "service"
    admin = {"Authorization": f"Bearer {ConfigStore(tmp_path).admin_token()}"}
    assert client.get("/api/lingnet/admin/node", headers=admin).status_code == 200


def test_restart_waits_until_idle(service, tmp_path, monkeypatch):
    client = TestClient(service.app)
    admin = {"Authorization": f"Bearer {ConfigStore(tmp_path).admin_token()}"}
    exited = threading.Event()
    service.on_idle_exit = exited.set
    busy = [True]
    monkeypatch.setattr(service.lingnet, "busy", lambda: busy[0])
    watcher = threading.Thread(target=service.watch_restart, daemon=True)
    watcher.start()
    assert client.post("/api/lingnet/admin/service/restart", headers=admin).json()["restart_pending"] is True
    assert not exited.wait(0.3)
    busy[0] = False
    assert exited.wait(5)


def test_legacy_terminal_mode_is_ignored(service, tmp_path):
    client = TestClient(service.app)
    admin = {"Authorization": f"Bearer {ConfigStore(tmp_path).admin_token()}"}
    # 旧 node.json / 页面还带着 terminal_mode：不再出现在配置里，也不报错
    service.lingnet.node.config_store.save_node({'terminal_mode': 'iterm2'})
    assert 'terminal_mode' not in client.get('/api/lingnet/admin/node', headers=admin).json()['config']
    assert client.put('/api/lingnet/admin/node', headers=admin, json={'terminal_mode': 'iterm2'}).status_code == 200


def test_terminal_input_endpoint_retries_do_not_write_twice(service, tmp_path, monkeypatch):
    client = TestClient(service.app)
    admin = {"Authorization": f"Bearer {ConfigStore(tmp_path).admin_token()}"}
    calls = []
    monkeypatch.setattr(service.lingnet.node.terminals, '_control', lambda *args: calls.append(args))
    payload = {'parts': [{'text': '只发送一次'}], 'request_id': 'retry-same-message'}
    for _ in range(3):
        assert client.post('/api/lingnet/admin/terminals/session/input', headers=admin, json=payload).status_code == 200
    assert len(calls) == 1


def test_host_restart_does_not_log_out_or_rate_limit(tmp_path):
    """宿主热重载那几秒连不上：用过的登录令牌照常放行，新令牌回 503（页面不当成登录失效），都不计失败次数。"""
    server = HTTPServer(("127.0.0.1", 0), FakeHostAuth)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    (tmp_path / "host.json").write_text(json.dumps({"name": "TestHost", "auth_url": f"http://127.0.0.1:{server.server_port}/check",
                                                    "node_defaults": {"cwd": str(tmp_path)}}))
    service = Service(tmp_path)
    host = service.lingnet.node.host
    host.limiter.per_source = 2
    client = TestClient(service.app)
    login = {"Authorization": "Bearer host-admin"}
    assert client.get("/api/lingnet/admin/node", headers=login).status_code == 200
    server.shutdown()
    server.server_close()
    host.verifier.ttl = 0  # 让短缓存过期，逼它真去问宿主
    for _ in range(5):
        assert client.get("/api/lingnet/admin/node", headers=login).status_code == 200
        assert client.get("/api/lingnet/admin/node", headers={"Authorization": "Bearer new"}).status_code == 503
        assert client.get("/api/lingnet/admin/node").status_code == 401
    assert client.get("/api/lingnet/admin/node", headers=login).status_code == 200
