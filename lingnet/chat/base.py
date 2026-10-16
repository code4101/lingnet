"""本机对话的通用部分：人直接和本机某个 AI（Claude Code、Codex……）对话。

每个 AI 实现一个 ChatBackend：列会话、读历史、发起运行。每次提问是一个后台运行（Run），事件按序缓存，
页面断开后可凭 run_id 续接。事件与消息条目（item）的格式各 AI 统一，前端只认这一种：

- 事件：session / delta / items / permission / permission_resolved / result / error / done
- 条目：user / text / thinking / image / tool / tool_result
"""

from __future__ import annotations

import asyncio
import time
import uuid
from abc import ABC, abstractmethod
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lingnet.node import Node

RUN_RETENTION_SECONDS = 600
UPLOAD_MAX_BYTES = 30 * 1024 * 1024
#: 优雅停止后等这么久仍没结束，就强制取消。
FORCE_STOP_AFTER = 5
IMAGE_TYPES = ("image/png", "image/jpeg", "image/gif", "image/webp")


class ChatError(Exception):
    pass


def save_upload(directory: Path, name: str, media_type: str, content: bytes) -> dict[str, Any]:
    """保存粘贴或选择的文件，返回附件描述；图片直接交给 AI，其他文件在消息里给出本机路径。"""
    if len(content) > UPLOAD_MAX_BYTES:
        raise ChatError(f"文件超过 {UPLOAD_MAX_BYTES // 1024 // 1024} MB：{name}")
    safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in Path(name or "file").name)[-80:] or "file"
    folder = directory / time.strftime("%Y-%m-%d")
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{uuid.uuid4().hex[:8]}-{safe}"
    path.write_bytes(content)
    kind = "image" if media_type in IMAGE_TYPES else "file"
    return {"path": str(path), "name": name or safe, "size": len(content), "media_type": media_type, "kind": kind}


def with_file_note(prompt: str, attachments: list[dict[str, Any]]) -> str:
    """非图片附件以路径告诉 AI，由它自己读取（与在终端里引用文件路径一致）。"""
    files = [a for a in attachments if a["kind"] != "image"]
    if not files:
        return prompt
    lines = "\n".join(f"- {a['path']}（{a['name']}，{a['size']} 字节）" for a in files)
    return f"{prompt}\n\n附件（已保存在本机）：\n{lines}".strip()


class Run(ABC):
    def __init__(self, backend: ChatBackend, prompt: str, session_id: str | None, permission_mode: str,
                 attachments: list[dict[str, Any]] | None = None):
        self.backend = backend
        self.id = uuid.uuid4().hex
        self.prompt = prompt
        self.session_id = session_id
        self.permission_mode = permission_mode
        self.attachments = attachments or []
        self.events: list[dict[str, Any]] = []
        self.done = False
        self.finished_at = 0.0
        self.task: asyncio.Task | None = None
        #: 等待页面审批的请求（只有支持审批的 AI 会用到）。
        self.pending: dict[str, asyncio.Future] = {}
        self._changed = asyncio.Event()

    def emit(self, event: dict[str, Any]) -> None:
        event["seq"] = len(self.events)
        self.events.append(event)
        self._changed.set()

    async def wait(self, after: int, timeout: float) -> None:
        if len(self.events) > after or self.done:
            return
        self._changed.clear()
        try:
            await asyncio.wait_for(self._changed.wait(), timeout)
        except asyncio.TimeoutError:
            pass

    @abstractmethod
    async def execute(self) -> None:
        """跑完这一轮，过程中 emit 事件；结束、出错、取消的收尾由 run() 统一处理。"""

    async def stop(self) -> bool:
        """尽量优雅地停止当前运行；做不到时返回 False，由 interrupt() 直接取消任务。"""
        return False

    async def run(self) -> None:
        try:
            await self.execute()
        except asyncio.CancelledError:
            self.emit({"type": "error", "message": "已停止"})
        except Exception as exc:  # noqa: BLE001 - 错误原样交给页面显示
            self.emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_result({"allow": False, "message": "运行已结束"})
            self.done = True
            self.finished_at = time.time()
            self.emit({"type": "done", "session_id": self.session_id})

    async def interrupt(self) -> None:
        if self.done:
            return
        for future in list(self.pending.values()):
            if not future.done():
                future.set_result({"allow": False, "message": "用户已停止", "interrupt": True})
        try:
            stopped = await asyncio.wait_for(self.stop(), 5)
        except Exception:  # noqa: BLE001 - 停止失败时直接取消任务
            stopped = False
        if not self.task or self.task.done():
            return
        if stopped:
            # 优雅停止已发出，给它几秒收尾；AI 卡住不响应时强制取消，退出客户端会结束 CLI 进程。
            await asyncio.wait({self.task}, timeout=FORCE_STOP_AFTER)
        if not self.task.done():
            self.task.cancel()

    def answer(self, request_id: str, answer: dict[str, Any]) -> None:
        future = self.pending.get(request_id)
        if not future or future.done():
            raise LookupError("审批请求不存在或已处理")
        future.set_result(answer)

    def summary(self) -> dict[str, Any]:
        pending = [e for e in self.events if e["type"] == "permission" and e["request_id"] in self.pending]
        return {"run_id": self.id, "ai": self.backend.id, "session_id": self.session_id, "done": self.done,
                "prompt": self.prompt, "permission_mode": self.permission_mode, "pending_permissions": pending,
                "event_count": len(self.events)}


class ChatBackend(ABC):
    """一个 AI 的本机对话后端。"""

    id: str = ""
    label: str = ""
    executable_name: str = ""
    #: 权限模式及页面上的说明，第一个之外的默认值见 default_mode。
    permission_modes: dict[str, str] = {}
    default_mode: str = ""
    run_class: type[Run]

    def __init__(self, node: Node):
        self.node = node
        self.runs: dict[str, Run] = {}

    def workdir(self) -> str:
        return str(Path(self.node.config()["cwd"]).expanduser())

    def executable(self) -> str | None:
        return self.node.platform.find_executable(self.executable_name)

    def info(self) -> dict[str, Any]:
        executable = self.executable()
        return {"id": self.id, "label": self.label, "cwd": self.workdir(), "executable": executable or "",
                "available": bool(executable), "permission_modes": self.permission_modes,
                "default_mode": self.default_mode}

    @abstractmethod
    def sessions(self, limit: int = 50, offset: int = 0) -> list[dict[str, Any]]:
        """历史会话（按最近修改倒序分页）：session_id、title、last_modified（毫秒）、git_branch、cwd、active_run_id。"""

    @abstractmethod
    def session_items(self, session_id: str) -> list[dict[str, Any]]:
        """一个历史会话的全部消息条目。"""

    @abstractmethod
    def remove_session(self, session_id: str) -> None:
        """删除会话；会话不存在时抛 FileNotFoundError。"""

    def active_runs(self) -> dict[str, str]:
        return {run.session_id: run.id for run in self.runs.values() if not run.done and run.session_id}

    def ensure_idle(self, session_id: str) -> None:
        if session_id in self.active_runs():
            raise ChatError("该会话正在运行，请等待完成或先停止")

    def _prune(self) -> None:
        cutoff = time.time() - RUN_RETENTION_SECONDS
        for run_id in [rid for rid, run in self.runs.items() if run.done and run.finished_at < cutoff]:
            self.runs.pop(run_id, None)

    def uploads_dir(self) -> Path:
        return self.node.dir / "uploads"

    def check_attachments(self, attachments: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """附件只能是本节点上传目录里的文件，防止借附件读取任意路径。"""
        root = self.uploads_dir().resolve()
        checked = []
        for item in attachments:
            path = Path(str(item.get("path") or "")).resolve()
            if not path.is_relative_to(root) or not path.is_file():
                raise ChatError(f"附件不存在：{item.get('name') or path.name}")
            media_type = str(item.get("media_type") or "")
            checked.append({"path": str(path), "name": str(item.get("name") or path.name), "size": path.stat().st_size,
                            "media_type": media_type, "kind": "image" if media_type in IMAGE_TYPES else "file"})
        return checked

    def start_run(self, prompt: str, session_id: str | None, permission_mode: str | None,
                  attachments: list[dict[str, Any]] | None = None) -> Run:
        self._prune()
        permission_mode = permission_mode or self.default_mode
        if permission_mode not in self.permission_modes:
            raise ChatError(f"不支持的权限模式：{permission_mode}")
        if not self.executable():
            raise ChatError(f"本机未找到 {self.label}")
        if session_id:
            self.ensure_idle(session_id)
        run = self.run_class(self, prompt, session_id, permission_mode, self.check_attachments(attachments or []))
        self.runs[run.id] = run
        run.task = asyncio.create_task(run.run())
        return run

    def get_run(self, run_id: str) -> Run:
        run = self.runs.get(run_id)
        if not run:
            raise LookupError("运行不存在或已过期")
        return run
