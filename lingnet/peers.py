"""联系其他设备的客户端。对端可以是灵网节点，也可以是讲 device-agent v1 协议的旧实现（如 CodeYun）。"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any

from lingnet.errors import PeerError

if TYPE_CHECKING:
    from lingnet.config import ConfigStore

TERMINAL_STATUSES = ("completed", "failed")


#: 灵网节点之间附带的发起方身份（URL 编码的 JSON {id, name}），对方据此给“邀请”授权起名。
IDENTITY_HEADER = "X-Lingnet-From"


class PeerClient:
    def __init__(self, url: str, token: str, *, timeout: float = 30, identity: dict[str, str] | None = None):
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.identity = identity

    def request(self, method: str, path: str, body: Any = None, params: dict[str, Any] | None = None) -> Any:
        url = f"{self.url}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        # 两个头都带：灵网认 Bearer，CodeYun 旧实现认 X-Device-Token。
        headers = {"Authorization": f"Bearer {self.token}", "X-Device-Token": self.token,
                   "Content-Type": "application/json", "Accept": "application/json"}
        if self.identity:
            headers[IDENTITY_HEADER] = urllib.parse.quote(json.dumps(self.identity, ensure_ascii=False))
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read() or b"null")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")
            try:
                detail = json.loads(detail).get("detail", detail)
            except (json.JSONDecodeError, AttributeError):
                pass
            raise PeerError(f"HTTP {exc.code}：{str(detail)[:300]}", status=exc.code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise PeerError(f"无法连接 {self.url}：{getattr(exc, 'reason', exc)}") from exc

    def manifest(self) -> dict[str, Any]:
        return self.request("GET", "/manifest")

    def list_sessions(self, limit: int = 30) -> list[dict[str, Any]]:
        return self.request("GET", "/sessions", params={"limit": limit}).get("items", [])

    def get_session(self, session_id: str) -> dict[str, Any]:
        return self.request("GET", f"/sessions/{session_id}")

    def get_turn(self, turn_id: str) -> dict[str, Any]:
        return self.request("GET", f"/turns/{turn_id}")

    def send(self, body: dict[str, Any], session_id: str | None = None) -> dict[str, Any]:
        """新建会话或在已有会话追加一轮，返回这一轮。"""
        if session_id:
            return self.request("POST", f"/sessions/{session_id}/turns", body)
        return self.request("POST", "/sessions", body)["turns"][0]

    def wait(self, turn: dict[str, Any], *, timeout: float, interval: float = 3) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while turn.get("status") not in TERMINAL_STATUSES and time.monotonic() < deadline:
            time.sleep(interval)
            turn = self.get_turn(turn["id"])
        return turn


def check_peer(store: ConfigStore, peer_key: str, identity: dict[str, str] | None = None) -> dict[str, Any]:
    """请求对端 manifest，记录连通状态、节点 id 和展示名。"""
    peer = store.peer(peer_key)
    try:
        manifest = PeerClient(peer["url"], peer["token"], timeout=15, identity=identity).manifest()
    except PeerError as exc:
        return store.update_peer(peer["id"], {"status": "error", "error": str(exc), "checked_at": time.time()})
    summary = {key: manifest.get(key) for key in ("display_name", "hostname", "device_role", "responsibilities",
                                                   "configured_provider", "status")}
    summary["lingnet"] = bool(manifest.get("lingnet"))
    return store.update_peer(peer["id"], {
        "status": manifest.get("status") or "available", "error": "", "checked_at": time.time(),
        "node_id": manifest.get("device_id") or "", "manifest": summary,
        "name": peer["name"] or manifest.get("display_name") or manifest.get("hostname") or peer["url"],
    })
