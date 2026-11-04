"""节点配置与对端名录：保存在数据目录的 JSON 文件里（权限 600），令牌也在其中。

- 访问令牌（token）：其他设备凭它联系本机；“复制本机配置”导出的就是地址加这个令牌。
- 管理口令（admin_token）：本机管理员的兜底凭据，宿主宕机时仍能打开灵网的应急页面。只在本机命令行查看。
"""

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
    # 默认跳过所有审批，主体可以直接办事；接待本身默认关闭，开启时页面会再确认一次。
    # 各设备都是用户本人的，访问边界靠本机令牌（泄露时在配置页重新生成）。
    "permission_mode": "bypassPermissions",
    "cwd": str(Path.home()),
    "timeout_seconds": 900,
    "notify": True,
    # 其他设备发来的文件存放处。
    "inbox_dir": str(Path.home() / "Downloads" / "LingNet"),
    # 允许持有本机令牌的设备读取本机文件（“从对方取文件”）。各设备都是用户本人的，默认允许。
    "share_files": True,
    # 允许持有本机令牌的设备删除本机文件（移进回收站，可恢复）、运行命令。权限高，默认关闭，在配置页打开。
    "remote_control": False,
    # Claude Code 会话（网页，及 iTerm2 终端里的续流钩子 auto-continue.sh）中途 API 报错：同一会话自动「继续」几次，用完后写交接文件、新开会话接替几代（0 = 不接替）
    "chat_retry_max": 5,
    "chat_handoff_max": 2,
    # 每轮结束后给「猜你下一句」
    "chat_suggestions": True,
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
    def __init__(self, directory: Path, defaults: dict[str, Any] | None = None, node_id: str | None = None):
        self.dir = directory
        # 宿主已有设备身份时沿用它，节点 ID 写进 node.json，MCP 子进程读到的也是同一个。
        self.fixed_node_id = node_id
        self.node_path = directory / "node.json"
        self.peers_path = directory / "peers.json"
        self.defaults = {**NODE_DEFAULTS, **(defaults or {})}
        # 旧宿主配置里的 terminal_mode 已废弃（终端组按平台自动选），忽略
        self.defaults.pop("terminal_mode", None)
        self._lock = threading.Lock()

    # ---------- 本节点 ----------

    def _stored(self) -> dict[str, Any]:
        """读出 node.json，缺少的身份字段补齐后写回。"""
        stored = _read(self.node_path, {})
        stored = stored if isinstance(stored, dict) else {}
        fixed = self.fixed_node_id
        if stored.get("node_id") and stored.get("token") and stored.get("admin_token") and (
                not fixed or stored["node_id"] == fixed):
            return stored
        with self._lock:
            stored = _read(self.node_path, {}) if self.node_path.is_file() else {}
            if fixed:
                stored["node_id"] = fixed
            stored.setdefault("node_id", f"ln-{uuid.uuid4().hex[:12]}")
            # 曾短暂试行过“每台设备一个授权”，沿用其中第一个（即原来的令牌），已连接的设备不受影响。
            grants = stored.pop("grants", None)
            if not stored.get("token") and isinstance(grants, list) and grants:
                stored["token"] = grants[0]["token"]
            stored.setdefault("token", new_token())
            stored.setdefault("admin_token", new_token("lna"))
            _write_private(self.node_path, stored)
        return stored

    def node(self) -> dict[str, Any]:
        stored = self._stored()
        config = {**self.defaults, **{k: v for k, v in stored.items() if k in self.defaults}}
        config["node_id"], config["token"] = stored["node_id"], stored["token"]
        return config

    def local_setting(self, key: str) -> Any:
        """只在本机 node.json 手工配置、不在页面上编辑的项（如 after_code_update）。"""
        return self._stored().get(key)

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

    def regenerate_token(self) -> str:
        self._stored()
        with self._lock:
            stored = _read(self.node_path, {})
            stored["token"] = new_token()
            _write_private(self.node_path, stored)
        return stored["token"]

    def admin_token(self) -> str:
        return self._stored()["admin_token"]

    # ---------- 对端名录 ----------

    def peers(self) -> list[dict[str, Any]]:
        peers = _read(self.peers_path, [])
        return peers if isinstance(peers, list) else []

    def peer(self, key: str) -> dict[str, Any]:
        """按 id、节点 id 或名称（不区分大小写）查找对端；名称也可只写唯一的前缀，如 CodeYun@codepc_mf 写 CodeYun。"""
        lowered = (key or "").strip().lower()
        peers = self.peers()
        for peer in peers:
            if lowered in (peer["id"], str(peer.get("node_id") or "").lower(), str(peer.get("name") or "").lower()):
                return peer
        matches = [peer for peer in peers if lowered and str(peer.get("name") or "").lower().startswith(lowered)]
        if len(matches) == 1:
            return matches[0]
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
