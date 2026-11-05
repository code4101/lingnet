"""本机对话的通用部分：人直接和本机某个 AI（Claude Code、Codex……）对话。

每个 AI 实现一个 ChatBackend：列会话、读历史、发起运行。每次提问是一个后台运行（Run），事件按序缓存，
页面断开后可凭 run_id 续接。事件与消息条目（item）的格式各 AI 统一，前端只认这一种：

- 事件：session / delta / items / permission / permission_resolved / result / error / done
- 条目：user / text / thinking / image / tool / tool_result

事件带 ts（毫秒）；历史条目尽量带 ts，思考条目另带 duration_ms（从上一条消息到思考结束）。
历史里的 user / text 条目带 mid：取自 AI 自己会话记录的消息 id（Claude Code 的记录 uuid、Codex 的 item id），
刷新、分页加载、流式结束后重读都不变，人工反馈按它关联消息。实时事件里的条目没有 mid，运行结束后页面按历史补上。
"""

from __future__ import annotations

import asyncio
import time
import uuid
from datetime import datetime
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


#: 本机对话被重启打断后自动续跑的提示词；同一会话连续续跑超过这么多次（每次都又被打断）就不再续，等人看
CHAT_RESUME_MAX = 5
_RESUME_PREFIX = "【灵网自动续跑"


def resume_prompt(started_at: float, attempt: int) -> str:
    when = time.strftime("%Y-%m-%d %H:%M", time.localtime(started_at))
    return (f"{_RESUME_PREFIX}·第 {attempt} 次】上一轮（{when} 开始）执行到一半时，灵网或宿主重启（如改代码触发的热重载）把它意外中断了，"
            "不是你主动停止。请先核对现场状态（文件改动、进程、租约、做到哪一步），再从中断处继续完成原任务；"
            "原任务已经做完就说明结论。")


def resume_attempt(prompt: str) -> int:
    """这条提示词是第几次自动续跑；不是续跑为 0。"""
    if not prompt.startswith(_RESUME_PREFIX):
        return 0
    digits = "".join(ch for ch in prompt[len(_RESUME_PREFIX):len(_RESUME_PREFIX) + 8] if ch.isdigit())
    return int(digits or 1)


class Run(ABC):
    #: 支持执行中追加消息：运行没结束时再发的消息直接交给这一轮的 AI（见 steer）。
    steerable = False

    def __init__(self, backend: ChatBackend, prompt: str, session_id: str | None, permission_mode: str,
                 attachments: list[dict[str, Any]] | None = None, model: str = "", effort: str = ""):
        self.backend = backend
        self.id = uuid.uuid4().hex
        self.prompt = prompt
        self.session_id = session_id
        self.permission_mode = permission_mode
        self.attachments = attachments or []
        #: 本轮指定的模型与思考强度，空串表示用 AI 自己的默认设置。
        self.model = model
        self.effort = effort
        #: 本轮显式选的供应（AI 搭配里的资源 id，含 account:<harness>）；空为按搭配表自动选
        self.resource = ""
        #: 嵌在别的页面里发起的（宿主页面的会话栏），会话不进网页组
        self.embedded = False
        #: 新会话登记进网页组的哪个分组（分组 id，空为默认网页组）；AI 排程拆出的会话跟着源会话的分组
        self.folder = ""
        #: 本轮的工作目录，由 start_run 定下（页面指定的，或会话原来的 / 节点默认的）。
        self.cwd = ""
        #: 用户点了停止（不再自动续跑目标）；auto_rounds：目标自动续跑到第几轮（用户发起的为 0）。
        self.interrupted = False
        self.auto_rounds = 0
        #: 这一轮已出结果，进程只是在等收尾消息（如「猜你下一句」）：对页面和会话已算空闲，新一轮来了就直接结束它。
        self.settled = False
        #: 队列信号灯，发件箱只在绿灯时给这个会话发下一条：
        #: yellow 正在跑；red 因 API 报错停着（等续流「继续」、接替新会话，或已放弃）；green 这一轮正常出了结果或正常结束。
        #: 只看显式的灯，不从「空闲」「出过结果」去猜：报错时 CC 也会出一个结果、进程也会空闲。
        self.light = "yellow"
        #: 为了发引导的消息被打断（不能执行中追加的 AI）：停下时只提示一句，不算报错
        self.steered_off = False
        #: AI 已经收到这一轮的提问（CC 发出了 query、Codex 的 turn/start 成功）。发件箱据此删掉这条；
        #: 没收到就结束了（开头就报错、灵网重启）的，这条退回队列标「未能发送」，不会凭空消失。
        self.delivered = False
        #: 最近一条报错（不含重试提示），退回队列时当原因
        self.last_error = ""
        self.started_at = int(time.time() * 1000)
        self.events: list[dict[str, Any]] = []
        self.done = False
        self.finished_at = 0.0
        self.task: asyncio.Task | None = None
        #: 等待页面审批的请求（只有支持审批的 AI 会用到）。
        self.pending: dict[str, asyncio.Future] = {}
        self._changed = asyncio.Event()

    def emit(self, event: dict[str, Any]) -> None:
        if event.get("type") == "session" and event.get("session_id"):
            # 新会话一拿到 id 就登记进「会话」的网页组
            self.backend.claim(event["session_id"], self.embedded, self.folder)
            store = getattr(self.backend.node, "store", None)
            if store is not None:  # 重启后续跑按会话找：在跑的轮次跟着记新 id
                try:
                    store.set_chat_run_session(self.id, event["session_id"])
                except Exception:  # noqa: BLE001
                    pass
        if event.get("type") == "error" and not event.get("notice") and event.get("message"):
            self.last_error = str(event["message"])
        event["seq"] = len(self.events)
        event["ts"] = int(time.time() * 1000)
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

    def stopped_event(self) -> dict[str, Any]:
        """停下时告诉页面的那一句：引导打断的是灰色提示，手动停止照旧。"""
        if self.steered_off:
            return {"type": "error", "message": "已打断这一轮，先发引导的消息", "notice": True}
        return {"type": "error", "message": "已停止"}

    async def steer(self, prompt: str, attachments: list[dict[str, Any]]) -> bool:
        """运行中追加一条消息；不支持或这一轮已在收尾时返回 False，由页面等这轮结束后再发。"""
        return False

    async def run(self) -> None:
        try:
            await self.execute()
        except asyncio.CancelledError:
            if not self.settled:  # 收尾阶段被新一轮顶掉不算停止
                self.emit(self.stopped_event())
        except Exception as exc:  # noqa: BLE001 - 错误原样交给页面显示
            self.emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_result({"allow": False, "message": "运行已结束"})
            if self.light == "yellow":  # 没出过结果就结束了（Codex、手动停止、普通报错）：照旧放行队列
                self.light = "green"
            self.done = True
            self.finished_at = time.time()
            store = getattr(self.backend.node, "store", None)
            if store is not None:
                try:
                    store.remove_chat_run(self.id)
                except Exception:  # noqa: BLE001
                    pass
            self.emit({"type": "done", "session_id": self.session_id})
            self.backend.after_run(self)

    async def interrupt(self) -> None:
        if self.done:
            return
        self.interrupted = True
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

    #: 这一轮到目前为止输出的 tokens；拿不到实时用量的 AI 为 None
    output_tokens: int | None = None

    @property
    def busy(self) -> bool:
        """还在干活：没结束，也不是出完结果只等收尾消息。"""
        return not self.done and not self.settled

    def settle(self) -> None:
        """这一轮已出结果：告诉页面可以当作结束了（停止转圈、发排队的消息），之后的收尾消息照常推送。"""
        if not self.settled:
            self.settled = True
            self.light = "green"
            self.emit({"type": "settled", "session_id": self.session_id})

    def summary(self) -> dict[str, Any]:
        pending = [e for e in self.events if e["type"] == "permission" and e["request_id"] in self.pending]
        return {"run_id": self.id, "ai": self.backend.id, "session_id": self.session_id, "done": self.done,
                "prompt": self.prompt, "permission_mode": self.permission_mode, "model": self.model,
                "effort": self.effort, "pending_permissions": pending, "started_at": self.started_at,
                "event_count": len(self.events)}


class ChatBackend(ABC):
    """一个 AI 的本机对话后端。"""

    id: str = ""
    label: str = ""
    executable_name: str = ""
    #: 权限模式及页面上的说明，第一个之外的默认值见 default_mode。
    permission_modes: dict[str, str] = {}
    default_mode: str = ""
    #: 会话按工作目录存放（Claude Code）：已有会话只能在原目录里接着聊。
    cwd_fixed = False
    #: 可选的 AI：本机没装时不列出（见 create_chats）
    optional = False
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
        return {"id": self.id, "label": self.label, "cwd": self.workdir(), "cwd_fixed": self.cwd_fixed,
                "executable": executable or "",
                "available": bool(executable), "permission_modes": self.permission_modes,
                "default_mode": self.default_mode, "models": self.models(), "default_model": self.default_model(),
                "steerable": self.run_class.steerable}

    def models(self) -> list[dict[str, Any]]:
        """可选模型：id、label、efforts（可选思考强度）、default_effort（空串表示交给 AI 自己决定）。"""
        return []

    def default_model(self) -> str:
        """AI 自身配置里的默认模型；读不到时为空串。"""
        return ""

    def check_model(self, model: str, effort: str) -> None:
        if not model and not effort:
            return
        choices = {m["id"]: m for m in self.models()}
        target = choices.get(model or self.default_model())
        if model and target is None:
            raise ChatError(f"不支持的模型：{model}")
        if effort and target is not None and effort not in target["efforts"]:
            raise ChatError(f"{target['label']} 不支持思考强度：{effort}")

    @abstractmethod
    def sessions(self, limit: int = 50, offset: int = 0) -> list[dict[str, Any]]:
        """历史会话（按最近修改倒序分页）：session_id、title、last_modified（毫秒）、git_branch、cwd、active_run_id。"""

    def index(self) -> list[dict[str, Any]]:
        """本机这个 AI 的全部会话（不限工作目录），按最近修改倒序：id、updated_at（毫秒）、name、cwd。
        name / cwd 读起来费事的可以给 None，由 fill 按需补上。"""
        return []

    def fill(self, entry: dict[str, Any]) -> dict[str, Any]:
        """补全 index 条目里留空的 name / cwd（原地修改并返回）。"""
        return entry

    def lookup(self, session_id: str) -> dict[str, Any] | None:
        """index 缓存里还没有的会话（刚新建的）单独查一次，格式同 index 条目；查不到为 None。"""
        return None

    def goal(self, session_id: str) -> dict[str, Any] | None:
        """会话的目标（/goal）：objective、status、tokens_used、token_budget、time_used_seconds；没有为 None。"""
        return None

    def after_run(self, run: Run) -> None:
        """一轮结束后的收尾（如目标还没完成时自动续跑），默认什么也不做。"""

    def claim(self, session_id: str, embedded: bool = False, folder: str = "") -> None:
        """把会话登记进「会话」的网页组（已在则不动顺序）；embedded 是嵌在别的页面里发起的，不进网页组。"""
        sessions = getattr(self.node, "sessions", None)
        if sessions is not None:
            sessions.add_web(self.id, session_id, embedded, folder)

    def succeed(self, old: str, new: str) -> None:
        """新会话接替旧会话（API 连续报错后的接替）：网页组里顶替旧会话、沿用名字。"""
        sessions = getattr(self.node, "sessions", None)
        if sessions is not None:
            sessions.succeed(self.id, old, new)
        else:
            self.claim(new)

    @abstractmethod
    def session_items(self, session_id: str) -> list[dict[str, Any]]:
        """一个历史会话的全部消息条目。"""

    @abstractmethod
    def remove_session(self, session_id: str) -> None:
        """删除会话；会话不存在时抛 FileNotFoundError。"""

    def active_runs(self) -> dict[str, str]:
        return {run.session_id: run.id for run in self.runs.values() if run.busy and run.session_id}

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

    def run_cwd(self, session_id: str | None, cwd: str = "") -> str:
        """本轮的工作目录：页面指定了就用它（须是本机已有的目录），否则会话原来的目录或节点默认目录。"""
        if not cwd.strip():
            return self.session_cwd(session_id)
        path = Path(cwd.strip()).expanduser()
        if not path.is_absolute() or not path.is_dir():
            raise ChatError(f"工作目录不存在：{cwd}")
        resolved = str(path.resolve())
        if session_id and self.cwd_fixed and resolved != str(Path(self.session_cwd(session_id)).resolve()):
            raise ChatError(f"{self.label} 的会话按工作目录存放，已有会话不能换目录，请新建会话")
        return resolved

    def start_run(self, prompt: str, session_id: str | None, permission_mode: str | None,
                  attachments: list[dict[str, Any]] | None = None, model: str = "", effort: str = "",
                  cwd: str = "", resource: str = "", embedded: bool = False) -> Run:
        self._prune()
        permission_mode = permission_mode or self.default_mode
        if permission_mode not in self.permission_modes:
            raise ChatError(f"不支持的权限模式：{permission_mode}")
        if not self.executable():
            raise ChatError(f"本机未找到 {self.label}")
        if not resource:  # 显式选了供应时，模型以那个供应在搭配表里的清单为准，不限于 AI 自带的模型列表
            self.check_model(model, effort)
        workdir = self.run_cwd(session_id, cwd)
        if session_id:
            for old in self.runs.values():  # 上一轮已出结果、只在等收尾消息：直接结束，不让用户等
                if old.session_id == session_id and old.settled and not old.done and old.task:
                    old.task.cancel()
            self.ensure_idle(session_id)
            sessions = getattr(self.node, "sessions", None)
            if sessions is not None and sessions.in_terminal(self.id, session_id):
                raise ChatError("这个会话正在终端里运行，请在那边发")
        run = self.run_class(self, prompt, session_id, permission_mode, self.check_attachments(attachments or []),
                             model, effort)
        run.cwd = workdir
        run.resource = resource
        run.embedded = embedded
        self.runs[run.id] = run
        if session_id:
            self.claim(session_id, embedded)  # 恢复已有会话：立即移入网页组
        store = getattr(self.node, "store", None)
        if store is not None:  # 宿主热重载前会查（busy_in），有在跑的就推迟，免得把这一轮杀掉
            try:
                store.add_chat_run(run.id, self.id, session_id, {
                    "permission_mode": run.permission_mode, "model": model, "effort": effort, "cwd": workdir, "resource": resource,
                    "resumes": resume_attempt(prompt)})
            except Exception:  # noqa: BLE001 - 记不下只影响推迟重载，不挡这一轮
                pass
        run.task = asyncio.create_task(run.run())
        return run

    async def steer_run(self, run_id: str, prompt: str, attachments: list[dict[str, Any]] | None = None) -> bool:
        return await self.get_run(run_id).steer(prompt, self.check_attachments(attachments or []))

    def get_run(self, run_id: str) -> Run:
        run = self.runs.get(run_id)
        if not run:
            raise LookupError("运行不存在或已过期")
        return run


def merge_thinking(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """历史条目收尾：连续的思考块（一次回复里分段的思考摘要）合成一块；
    思考用时从上一条可见消息算到思考结束，即这次请求从发出到思考完的时间。"""
    result: list[dict[str, Any]] = []
    previous: int | None = None
    for item in items:
        if item["kind"] != "thinking":
            result.append(item)
            previous = item.get("ts") or previous
            continue
        if result and result[-1]["kind"] == "thinking":
            last = result[-1]
            last["text"] = f"{last['text']}\n\n{item['text']}"
            if item.get("ts"):
                last["ts"] = item["ts"]
        else:
            last = dict(item)
            result.append(last)
        if previous and last.get("ts"):
            last["duration_ms"] = max(0, last["ts"] - previous)
    return result


def message_id(record_id: Any, index: int = 0) -> str:
    """消息 id：一条记录里第一块就是记录 id，同一条记录的其余块（如图文混发）加 #序号。"""
    if not isinstance(record_id, str) or not record_id:
        return ""
    return record_id if index == 0 else f"{record_id}#{index}"


def iso_ms(value: Any) -> int | None:
    """会话记录里的 ISO 时间（如 2026-10-22T02:33:43.767Z）转毫秒。"""
    if not isinstance(value, str) or not value:
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None
