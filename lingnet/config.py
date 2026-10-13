"""节点配置与对端名录：保存在数据目录的 JSON 文件里（权限 600），令牌也在其中。"""

from __future__ import annotations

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


def new_token() -> str:
    return f"ln_{secrets.token_urlsafe(32)}"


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

    def node(self) -> dict[str, Any]:
        stored = _read(self.node_path, {})
        stored = stored if isinstance(stored, dict) else {}
        if not stored.get("node_id") or not stored.get("token"):
            with self._lock:
                stored = _read(self.node_path, {}) if self.node_path.is_file() else {}
                stored.setdefault("node_id", f"ln-{uuid.uuid4().hex[:12]}")
                stored.setdefault("token", new_token())
                _write_private(self.node_path, stored)
        config = {**self.defaults, **{k: v for k, v in stored.items() if k in self.defaults}}
        config["node_id"], config["token"] = stored["node_id"], stored["token"]
        return config

    def save_node(self, changes: dict[str, Any], *, validate=None) -> dict[str, Any]:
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

    def regenerate_token(self) -> str:
        self.node()
        with self._lock:
            stored = _read(self.node_path, {})
            stored["token"] = new_token()
            _write_private(self.node_path, stored)
        return stored["token"]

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
