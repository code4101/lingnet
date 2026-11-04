"""AI 运行时抽象：Claude Code、Codex 等底层统一成“跑一轮、可续接”。"""

from __future__ import annotations

from abc import ABC, abstractmethod
import queue
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from lingnet.platform import Platform


class RuntimeError_(RuntimeError):
    pass


class Steering:
    """执行中插话：本轮跑着时，别的消息经 offer() 直接写进 AI 的输入，在下一个工具间隙并入这一轮，不排队等这轮结束。

    运行时 attach() 接上自己的 stdin 队列，结果出来时 close()；没接上或已结束时 offer() 返回 False，调用方照常排队。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._queue: queue.Queue | None = None

    def attach(self, stdin_queue: queue.Queue, encode: Callable[[str], str]) -> None:
        with self._lock:
            self._queue, self._encode = stdin_queue, encode

    def offer(self, text: str) -> bool:
        with self._lock:
            if self._queue is None:
                return False
            self._queue.put(self._encode(text))
            return True

    def close(self) -> None:
        with self._lock:
            if self._queue is not None:
                self._queue.put(None)
            self._queue = None


@dataclass
class RunRequest:
    prompt: str
    system_prompt: str
    cwd: Path
    #: 连续这么久没有任何输出（AI 不再产生事件）才算卡死并结束；一直有输出就一直跑。
    idle_timeout: float
    #: 运行时自己的会话/线程 id，传入则接续上一轮上下文。
    resume: str | None = None
    permission_mode: str = "bypassPermissions"
    model: str = ""
    #: 提供给 AI 的 MCP 服务器，{名称: {command, args, env}}。
    mcp_servers: dict[str, Any] = field(default_factory=dict)
    #: 置位即强制结束本轮（连同子进程树），run() 抛 Cancelled。
    cancel: threading.Event | None = None
    #: 进度回调：AI 每做一步（调用工具、开始回复）报一句简短描述，用于心跳和显示当前在做什么。
    progress: Callable[[str], None] | None = None
    #: 执行中插话的通道；运行时支持时在本轮里接上（见 Steering）。
    steering: Steering | None = None
    #: AI 搭配给的渠道（Combos.session_channel）：claude-code 用其中的 settings 文件，codex 接成 model_provider；
    #: None 即照 harness 自己的配置跑。
    channel: dict[str, Any] | None = None


@dataclass
class RunResult:
    text: str
    thread_id: str | None
    #: 本轮用量：input_tokens、output_tokens、cache_read_input_tokens、cache_creation_input_tokens、cost_usd、num_turns 等，运行时有什么报什么。
    usage: dict[str, Any] = field(default_factory=dict)


def describe_tool(name: str, arguments: Any) -> str:
    """把一次工具调用压成一句进度：工具名加命令或路径的开头。"""
    arguments = arguments if isinstance(arguments, dict) else {}
    detail = next((str(arguments[key]) for key in ("command", "file_path", "path", "pattern", "url", "description")
                   if arguments.get(key)), "")
    detail = " ".join(detail.split())
    return f"{name}：{detail[:80]}" if detail else name


class Runtime(ABC):
    id: str = ""
    label: str = ""
    permission_modes: tuple[str, ...] = ()
    #: 支持执行中插话（RunRequest.steering）
    steerable: bool = False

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
