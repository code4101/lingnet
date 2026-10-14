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
