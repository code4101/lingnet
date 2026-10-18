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


class PeerClient:
    def __init__(self, url: str, token: str, *, timeout: float = 30):
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def _send(self, method: str, path: str, data: bytes | None, content_type: str,
              params: dict[str, Any] | None, timeout: float | None) -> bytes:
        url = f"{self.url}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        # 两个头都带：灵网认 Bearer，CodeYun 旧实现认 X-Device-Token。
        headers = {"Authorization": f"Bearer {self.token}", "X-Device-Token": self.token,
                   "Content-Type": content_type, "Accept": "application/json, application/octet-stream"}
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout or self.timeout) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")
            try:
                detail = json.loads(detail).get("detail", detail)
            except (json.JSONDecodeError, AttributeError):
                pass
            raise PeerError(f"HTTP {exc.code}：{str(detail)[:300]}", status=exc.code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise PeerError(f"无法连接 {self.url}：{getattr(exc, 'reason', exc)}") from exc

    def request(self, method: str, path: str, body: Any = None, params: dict[str, Any] | None = None,
                timeout: float | None = None) -> Any:
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        return json.loads(self._send(method, path, data, "application/json", params, timeout) or b"null")

    def raw(self, method: str, path: str, data: bytes | None = None, params: dict[str, Any] | None = None,
            timeout: float | None = None) -> bytes:
        """数据面：收发原始字节（文件块、测速）。"""
        return self._send(method, path, data, "application/octet-stream", params, timeout)

    def manifest(self) -> dict[str, Any]:
        return self.request("GET", "/manifest")

    def list_sessions(self, limit: int = 30) -> list[dict[str, Any]]:
        return self.request("GET", "/sessions", params={"limit": limit}).get("items", [])

    def get_session(self, session_id: str) -> dict[str, Any]:
        return self.request("GET", f"/sessions/{session_id}")

    def get_turn(self, turn_id: str) -> dict[str, Any]:
        return self.request("GET", f"/turns/{turn_id}")

    def cancel_turn(self, turn_id: str) -> dict[str, Any]:
        return self.request("POST", f"/turns/{turn_id}/cancel")

    def send(self, body: dict[str, Any], session_id: str | None = None) -> dict[str, Any]:
        """新建会话或在已有会话追加一轮，返回这一轮。"""
        if any(body.get(key) is not None for key in ("runtime", "model")):
            if "runtime_selection" not in self.manifest().get("capabilities", []):
                raise PeerError("对端尚不支持单次运行时/模型选择，请先升级；未发送任务，不会退回默认运行时")
        if session_id:
            return self.request("POST", f"/sessions/{session_id}/turns", body)
        return self.request("POST", "/sessions", body)["turns"][0]

    def wait(self, turn: dict[str, Any], *, timeout: float, interval: float = 3) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while turn.get("status") not in TERMINAL_STATUSES and time.monotonic() < deadline:
            time.sleep(interval)
            turn = self.get_turn(turn["id"])
        return turn


def check_peer(store: ConfigStore, peer_key: str) -> dict[str, Any]:
    """请求对端 manifest，记录连通状态、节点 id 和展示名。"""
    peer = store.peer(peer_key)
    try:
        manifest = PeerClient(peer["url"], peer["token"], timeout=15).manifest()
    except PeerError as exc:
        return store.update_peer(peer["id"], {"status": "error", "error": str(exc), "checked_at": time.time()})
    summary = {key: manifest.get(key) for key in ("display_name", "hostname", "device_role", "responsibilities",
                                                   "configured_provider", "status")}
    summary["lingnet"] = bool(manifest.get("lingnet"))
    summary["capabilities"] = manifest.get("capabilities") or []
    return store.update_peer(peer["id"], {
        "status": manifest.get("status") or "available", "error": "", "checked_at": time.time(),
        "node_id": manifest.get("device_id") or "", "manifest": summary,
        "name": peer["name"] or manifest.get("display_name") or manifest.get("hostname") or peer["url"],
    })
