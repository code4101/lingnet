"""联系其他设备的客户端。对端可以是灵网节点，也可以是讲 device-agent v1 协议的旧实现（如 CodeYun）。"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import TYPE_CHECKING, Any

from lingnet.errors import PeerError

if TYPE_CHECKING:
    from lingnet.config import ConfigStore

TERMINAL_STATUSES = ("completed", "failed")
#: 长等待每次挂多久：网关（code4101 的 nginx）单个请求约一分钟断开，所以每次挂 40 秒、结束即回，接着再挂，总等待不受限。
LONG_POLL_SECONDS = 40
#: 等待中对端持续连不上多久才放弃（对端在跑的轮次不受影响，之后可接着查）
UNREACHABLE_SECONDS = 1800
# 断连、网关错误、对端重启中：可以重试；4xx 等是确定的失败，不重试
TRANSIENT_STATUSES = (502, 503, 504)
# 对端直连，不走本机系统代理：本机代理转发 code4101.com 时 TLS 握手会超时
DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def transient(exc: PeerError) -> bool:
    return exc.status is None or exc.status in TRANSIENT_STATUSES


class PeerClient:
    """retry_seconds：临时错误（见 transient）的重试总时长（默认 30 秒，跨设备任务用 300），退避 1、2、4…最多 30 秒一次。

    只读请求和带 request_id 的新建轮次会重试；新建轮次重发时对端按 request_id 返回已建的那一轮，不会重复执行。
    """

    def __init__(self, url: str, token: str, *, timeout: float = 30, retry_seconds: float = 30):
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.retry_seconds = retry_seconds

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
            with DIRECT.open(request, timeout=timeout or self.timeout) as response:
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
                timeout: float | None = None, retry: bool | None = None) -> Any:
        """retry 默认只对 GET 打开；非幂等的写请求要调用方确认可以重发（如带 request_id）才传 True。"""
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        deadline = time.monotonic() + (self.retry_seconds if (method == "GET" if retry is None else retry) else 0)
        delay = 1.0
        while True:
            try:
                return json.loads(self._send(method, path, data, "application/json", params, timeout) or b"null")
            except PeerError as exc:
                if not transient(exc) or time.monotonic() + delay > deadline:
                    raise
            time.sleep(delay)
            delay = min(delay * 2, 30)

    def raw(self, method: str, path: str, data: bytes | None = None, params: dict[str, Any] | None = None,
            timeout: float | None = None) -> bytes:
        """数据面：收发原始字节（文件块、测速）。"""
        return self._send(method, path, data, "application/octet-stream", params, timeout)

    def manifest(self) -> dict[str, Any]:
        return self.request("GET", "/manifest")

    def list_resources(self) -> list[dict[str, Any]]:
        return self.request("GET", "/resources")["items"]

    def get_resource(self, resource_id: str) -> dict[str, Any]:
        """含明文 api_key，调用方只放进内存或写入目标配置，不要打印。"""
        return self.request("GET", f"/resources/{urllib.parse.quote(resource_id, safe='')}")

    def save_resource(self, resource_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        """resource_id 为空串表示新建。fields 里的 api_key 是明文，只经 HTTPS 发往资源宿主。"""
        return self.request("PUT", f"/resources/{urllib.parse.quote(resource_id or '_new', safe='')}", fields)

    def reorder_resources(self, ids: list[str]) -> None:
        self.request("POST", "/resources/order", {"ids": ids})

    def delete_resource(self, resource_id: str) -> None:
        self.request("DELETE", f"/resources/{urllib.parse.quote(resource_id, safe='')}")

    def list_sessions(self, limit: int = 30) -> list[dict[str, Any]]:
        return self.request("GET", "/sessions", params={"limit": limit}).get("items", [])

    def get_session(self, session_id: str) -> dict[str, Any]:
        return self.request("GET", f"/sessions/{session_id}")

    def get_turn(self, turn_id: str, wait: float = 0) -> dict[str, Any]:
        """wait>0：对端挂到轮次结束或 wait 秒再回（旧对端忽略该参数、立即返回）。"""
        if wait <= 0:
            return self.request("GET", f"/turns/{turn_id}")
        return self.request("GET", f"/turns/{turn_id}", params={"wait": int(wait)}, timeout=wait + 30)

    def cancel_turn(self, turn_id: str) -> dict[str, Any]:
        return self.request("POST", f"/turns/{turn_id}/cancel")

    def send(self, body: dict[str, Any], session_id: str | None = None) -> dict[str, Any]:
        """新建会话或在已有会话追加一轮，返回这一轮。"""
        if any(body.get(key) is not None for key in ("runtime", "model")):
            if "runtime_selection" not in self.manifest().get("capabilities", []):
                raise PeerError("对端尚不支持单次运行时/模型选择，请先升级；未发送任务，不会退回默认运行时")
        body = {**body, "context": {"request_id": uuid.uuid4().hex, **(body.get("context") or {})}}
        if session_id:
            return self.request("POST", f"/sessions/{session_id}/turns", body, retry=True)
        return self.request("POST", "/sessions", body, retry=True)["turns"][0]

    def wait(self, turn: dict[str, Any], *, timeout: float | None = None, interval: float = 3) -> dict[str, Any]:
        """等到这一轮结束：一次次长等待接起来，timeout=None 不限时（对端连续无输出会自己判卡死结束这一轮）；
        中途断线不放弃，对端重启后会自动续跑这一轮；只有对端持续连不上 UNREACHABLE_SECONDS 才抛错。"""
        deadline = None if timeout is None else time.monotonic() + timeout
        reached = time.monotonic()
        while turn.get("status") not in TERMINAL_STATUSES and (deadline is None or time.monotonic() < deadline):
            started = time.monotonic()
            hold = LONG_POLL_SECONDS if deadline is None else min(LONG_POLL_SECONDS, max(1, deadline - started))
            try:
                turn = self.get_turn(turn["id"], wait=hold)
                reached = time.monotonic()
            except PeerError as exc:
                if not transient(exc) or time.monotonic() - reached > UNREACHABLE_SECONDS:
                    raise
            # 旧对端不认 wait、立即返回，或刚断线：按间隔再查，不空转
            if turn.get("status") not in TERMINAL_STATUSES and time.monotonic() - started < interval:
                time.sleep(interval)
        return turn


def check_peer(store: ConfigStore, peer_key: str) -> dict[str, Any]:
    """请求对端 manifest，记录连通状态、节点 id 和展示名。"""
    peer = store.peer(peer_key)
    try:
        manifest = PeerClient(peer["url"], peer["token"], timeout=15, retry_seconds=0).manifest()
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
