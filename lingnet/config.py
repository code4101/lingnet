"""节点配置与对端名录：保存在数据目录的 JSON 文件里（权限 600），令牌也在其中。

- 授权（grants）：发给其他设备的访问令牌，每台设备一个，可单独吊销，一处泄露不必全部重新配对。
- 管理口令（admin_token）：本机管理员的兜底凭据，宿主宕机时仍能打开灵网的应急页面。只在本机命令行查看。
"""

from __future__ import annotations

import hmac
import json
import secrets
import threading
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from lingnet.errors import LingnetError

NODE_DEFAULTS: dict[str, Any] = {
    # 未开启前不接待其他设备的请求；本机对话和配置页不受影响。
    "enabled": False,
    "display_name": "",
    # 本节点的对外地址（宿主的公网根地址），用于生成连接串。
    "public_url": "",
    "role": "steward",
    "role_notes": "",
    "device_role": "",
    "local_context": "",
    "responsibilities": "",
    "runtime": "claude-code",
    "model": "",
    # 默认逐项审批：-p 模式下需审批的操作直接被拒，相当于只读。要让主体真正办事，由本机管理员在配置页放开。
    "permission_mode": "default",
    "cwd": str(Path.home()),
    "timeout_seconds": 900,
    "notify": True,
}
EDITABLE_PEER_FIELDS = ("name", "url", "token", "notes")


def _write_private(path: Path, payload: Any) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(path)


def _read(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


def new_token(prefix: str = "ln") -> str:
    return f"{prefix}_{secrets.token_urlsafe(32)}"


def _new_grant(name: str, token: str | None = None, *, pending: bool = False) -> dict[str, Any]:
    """pending：复制本机配置时发出的邀请，还不知道给了哪台设备，对方第一次连上来时按它的身份改名。"""
    return {"id": uuid.uuid4().hex[:8], "name": name.strip() or "未命名", "token": token or new_token(),
            "created_at": time.time(), "pending": pending, "peer_node_id": ""}


def normalize_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise LingnetError(f"地址无效：{url or '（空）'}")
    return url


def parse_connection(text: str) -> tuple[str, str]:
    """连接串形如 https://host/api/lingnet#ln_xxx：地址在前，令牌放在 # 后面。"""
    url, sep, token = (text or "").strip().partition("#")
    if not sep or not token.strip():
        raise LingnetError("连接串格式应为 <地址>#<令牌>")
    return normalize_url(url), token.strip()


class ConfigStore:
    def __init__(self, directory: Path, defaults: dict[str, Any] | None = None):
        self.dir = directory
        self.node_path = directory / "node.json"
        self.peers_path = directory / "peers.json"
        self.defaults = {**NODE_DEFAULTS, **(defaults or {})}
        self._lock = threading.Lock()

    # ---------- 本节点 ----------

    def _stored(self) -> dict[str, Any]:
        """读出 node.json，缺少的身份字段补齐后写回；旧版的单一令牌迁移成名为“默认”的授权。"""
        stored = _read(self.node_path, {})
        stored = stored if isinstance(stored, dict) else {}
        if stored.get("node_id") and stored.get("admin_token") and isinstance(stored.get("grants"), list):
            return stored
        with self._lock:
            stored = _read(self.node_path, {}) if self.node_path.is_file() else {}
            stored.setdefault("node_id", f"ln-{uuid.uuid4().hex[:12]}")
            stored.setdefault("admin_token", new_token("lna"))
            if not isinstance(stored.get("grants"), list):
                legacy = stored.pop("token", None)
                stored["grants"] = [_new_grant("默认", legacy)] if legacy else []
            _write_private(self.node_path, stored)
        return stored

    def node(self) -> dict[str, Any]:
        stored = self._stored()
        config = {**self.defaults, **{k: v for k, v in stored.items() if k in self.defaults}}
        config["node_id"] = stored["node_id"]
        return config

    def save_node(self, changes: dict[str, Any], *, validate=None) -> dict[str, Any]:
        self._stored()
        with self._lock:
            stored = _read(self.node_path, {})
            for key, value in changes.items():
                if key not in self.defaults or value is None:
                    continue
                if validate:
                    value = validate(key, value)
                stored[key] = value
            _write_private(self.node_path, stored)
        return self.node()

    def admin_token(self) -> str:
        return self._stored()["admin_token"]

    # ---------- 授权：发给其他设备的访问令牌 ----------

    def grants(self) -> list[dict[str, Any]]:
        return list(self._stored()["grants"])

    def find_grant(self, token: str | None) -> dict[str, Any] | None:
        if not token:
            return None
        # 逐个比较且不提前返回，耗时与哪个令牌匹配无关。
        found = None
        for grant in self.grants():
            if hmac.compare_digest(token.encode(), str(grant["token"]).encode()):
                found = grant
        return found

    def add_grant(self, name: str, *, pending: bool = False) -> dict[str, Any]:
        self._stored()
        grant = _new_grant(name, pending=pending)
        with self._lock:
            stored = _read(self.node_path, {})
            stored["grants"] = [*stored.get("grants", []), grant]
            _write_private(self.node_path, stored)
        return grant

    def claim_grant(self, grant_id: str, *, name: str, node_id: str) -> None:
        """邀请授权第一次被使用：记下使用方的名称与节点 id。"""
        with self._lock:
            stored = _read(self.node_path, {})
            for grant in stored.get("grants", []):
                if grant["id"] == grant_id and grant.get("pending"):
                    grant.update(pending=False, name=name.strip()[:60] or grant["name"], peer_node_id=node_id)
                    _write_private(self.node_path, stored)
                    return

    def delete_grant(self, grant_id: str) -> None:
        self._stored()
        with self._lock:
            stored = _read(self.node_path, {})
            remaining = [g for g in stored.get("grants", []) if g["id"] != grant_id]
            if len(remaining) == len(stored.get("grants", [])):
                raise LookupError(f"没有这个授权：{grant_id}")
            stored["grants"] = remaining
            _write_private(self.node_path, stored)

    # ---------- 对端名录 ----------

    def peers(self) -> list[dict[str, Any]]:
        peers = _read(self.peers_path, [])
        return peers if isinstance(peers, list) else []

    def peer(self, key: str) -> dict[str, Any]:
        """按 id、节点 id 或名称（不区分大小写）查找对端。"""
        lowered = (key or "").strip().lower()
        for peer in self.peers():
            if lowered in (peer["id"], str(peer.get("node_id") or "").lower(), str(peer.get("name") or "").lower()):
                return peer
        raise LookupError(f"未连接的设备：{key}")

    def add_peer(self, *, url: str, token: str, name: str = "", notes: str = "") -> dict[str, Any]:
        peer = {"id": uuid.uuid4().hex[:8], "name": name.strip(), "url": normalize_url(url), "token": token.strip(),
                "notes": notes, "node_id": "", "status": "unknown", "manifest": {}, "checked_at": None,
                "created_at": time.time()}
        if not peer["token"]:
            raise LingnetError("令牌不能为空")
        with self._lock:
            peers = self.peers()
            if any(p["url"] == peer["url"] for p in peers):
                raise LingnetError(f"已连接过这个地址：{peer['url']}")
            _write_private(self.peers_path, [*peers, peer])
        return peer

    def upsert_peer(self, *, url: str, token: str, name: str = "", node_id: str = "") -> dict[str, Any]:
        """导入对方配置：同一节点（或同一地址）已连接过就换成新令牌，否则新增。"""
        url = normalize_url(url)
        for peer in self.peers():
            if (node_id and peer.get("node_id") == node_id) or peer["url"] == url:
                return self.update_peer(peer["id"], {"url": url, "token": token.strip(), "name": peer["name"] or name})
        return self.add_peer(url=url, token=token, name=name)

    def update_peer(self, peer_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            peers = self.peers()
            for peer in peers:
                if peer["id"] == peer_id:
                    for key, value in changes.items():
                        if value is None:
                            continue
                        peer[key] = normalize_url(value) if key == "url" else value
                    _write_private(self.peers_path, peers)
                    return peer
        raise LookupError(f"未连接的设备：{peer_id}")

    def delete_peer(self, peer_id: str) -> None:
        with self._lock:
            peers = self.peers()
            remaining = [p for p in peers if p["id"] != peer_id]
            if len(remaining) == len(peers):
                raise LookupError(f"未连接的设备：{peer_id}")
            _write_private(self.peers_path, remaining)
