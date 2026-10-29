"""AI 运行时抽象：Claude Code、Codex 等底层统一成“跑一轮、可续接”。"""

from __future__ import annotations

from abc import ABC, abstractmethod
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from lingnet.platform import Platform


class RuntimeError_(RuntimeError):
    pass


@dataclass
class RunRequest:
    prompt: str
    system_prompt: str
    cwd: Path
    timeout: float
    #: 运行时自己的会话/线程 id，传入则接续上一轮上下文。
    resume: str | None = None
    permission_mode: str = "bypassPermissions"
    model: str = ""
    #: 提供给 AI 的 MCP 服务器，{名称: {command, args, env}}。
    mcp_servers: dict[str, Any] = field(default_factory=dict)
    #: 置位即强制结束本轮（连同子进程树），run() 抛 Cancelled。
    cancel: threading.Event | None = None


@dataclass
class RunResult:
    text: str
    thread_id: str | None
    #: 本轮用量：input_tokens、output_tokens、cache_read_input_tokens、cache_creation_input_tokens、cost_usd、num_turns 等，运行时有什么报什么。
    usage: dict[str, Any] = field(default_factory=dict)


class Runtime(ABC):
    id: str = ""
    label: str = ""
    permission_modes: tuple[str, ...] = ()

    def __init__(self, platform: Platform):
        self.platform = platform

    @abstractmethod
    def executable(self) -> str | None:
        """本机可用时返回 CLI 路径，不可用返回 None。"""

    @abstractmethod
    def run(self, request: RunRequest) -> RunResult:
        """同步跑完一轮；失败抛 RuntimeError_。"""

    def describe(self) -> dict[str, Any]:
        executable = self.executable()
        return {"id": self.id, "label": self.label, "available": bool(executable), "executable": executable or "",
                "permission_modes": list(self.permission_modes)}
