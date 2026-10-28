"""宿主资源的一次性配置：从对端（如 CodeYun）取模型资源，填进本机配置或注入子进程环境。

模板和文档里只写占位符 {{resource:<资源 id>.<字段>}}（如 {{resource:custom-opencode-go.api_key}}），
真值只在填写或运行的那一刻取，不打印、不写日志；渲染出的文件权限 0600。
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from lingnet.config import ConfigStore
from lingnet.errors import LingnetError
from lingnet.peers import PeerClient

PLACEHOLDER = re.compile(r"\{\{\s*resource:([A-Za-z0-9_.\-]+?)\.([A-Za-z_]+)\s*\}\}")


def client(store: ConfigStore, peer_key: str) -> PeerClient:
    peer = store.peer(peer_key)
    return PeerClient(peer["url"], peer["token"])


def _field(resources: dict[str, dict[str, Any]], peer: PeerClient, resource_id: str, field: str) -> str:
    if resource_id not in resources:
        resources[resource_id] = peer.get_resource(resource_id)
    value = resources[resource_id].get(field)
    if not isinstance(value, str) or not value:
        raise LingnetError(f"资源 {resource_id} 没有字段 {field}")
    return value


def render(peer: PeerClient, template: str) -> tuple[str, list[str]]:
    """替换模板里的占位符，返回结果文本和用到的占位符（id.字段）。"""
    resources: dict[str, dict[str, Any]] = {}
    used: list[str] = []

    def replace(match: re.Match) -> str:
        used.append(f"{match[1]}.{match[2]}")
        return _field(resources, peer, match[1], match[2])

    return PLACEHOLDER.sub(replace, template), used


def render_file(peer: PeerClient, template: Path, output: Path) -> list[str]:
    text, used = render(peer, Path(template).read_text(encoding="utf-8"))
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=output.parent, prefix=f".{output.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(text)
        os.chmod(temporary, 0o600)
        os.replace(temporary, output)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return used


def run(peer: PeerClient, env: list[str], command: list[str]) -> int:
    """env 形如 OPENAI_API_KEY=custom-opencode-go.api_key；值只进子进程环境。"""
    resources: dict[str, dict[str, Any]] = {}
    extra = {}
    for item in env:
        name, sep, ref = item.partition("=")
        resource_id, dot, field = ref.rpartition(".")
        if not (sep and dot and name and resource_id and field):
            raise LingnetError(f"--env 格式应为 变量=资源id.字段：{item}")
        extra[name] = _field(resources, peer, resource_id, field)
    if not command:
        raise LingnetError("缺少要运行的命令")
    return subprocess.call(command, env={**os.environ, **extra})


def summary(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """列表展示用：宿主本不该在列表里带 Key，这里再兜底去掉。"""
    return [{k: v for k, v in item.items() if k != "api_key"} for item in items]
