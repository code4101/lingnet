"""灵网 HTTP 接口。

- 节点接口（其他设备调用）：凭本节点访问令牌，路径与字段同 device-agent v1，旧实现（CodeYun）可直接对接。
- 管理接口 /admin（本机的人使用）：由宿主的管理员鉴权，含节点配置、对端名录、向任意节点发消息、本机对话。
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import shutil
import time
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import APIRouter, Body, Depends, File, Header, HTTPException, Path as Path_, Query, Request, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from lingnet import btw
from lingnet.activity import KINDS
from lingnet.keywire import Sessions, seal
from lingnet.auth import bearer, client_key
from lingnet.chat import ChatBackend, ChatError
from lingnet.chat.base import save_upload
from lingnet.codesync import CodeSync, run_when_idle
from lingnet.combos import family_of
from lingnet.errors import Conflict, LingnetError, PeerError, Uncertain
from lingnet.messaging import CHUNK_SIZE, safe_name, unique_path
from lingnet.node import Node
from lingnet.roles import ROLES
from lingnet.runtime import RUNTIMES, RuntimeError_, create_runtime

SELF = "self"
#: 长等待上限：code4101 等网关约一分钟断开单个请求。
MAX_WAIT_SECONDS = 45

# 会话条目列表只给预览：公网带宽窄，长工具输出和内嵌图片占大头，展开或显示时再单独取。
_PREVIEW_CHARS = 500
_INLINE_IMAGE_MAX = 4096
_DATA_URI = re.compile(r"^data:([\w/+.-]+);base64,(.*)$", re.S)


def _lite_item(item: dict, index: int) -> dict:
    """工具结果超过 _PREVIEW_CHARS 字只留开头，标 truncated（全文字数）；内嵌大图去掉 src。都带 index 供单取。"""
    kind = item.get("kind")
    content = item.get("content")
    if kind == "tool_result" and isinstance(content, str) and len(content) > _PREVIEW_CHARS:
        return {**item, "content": content[:_PREVIEW_CHARS], "truncated": len(content), "index": index}
    src = item.get("src")
    if kind == "image" and isinstance(src, str) and len(src) > _INLINE_IMAGE_MAX and _DATA_URI.match(src[:200]):
        return {**item, "src": "", "index": index}
    return item


class Requester(BaseModel):
    kind: Literal["device", "user", "system"] = "device"
    id: str = ""
    display_name: str = ""
    #: 请求方自己这边的会话 id（如本机 Claude Code 会话），对方记下，双方各自都能定位到这件事。
    session: str = ""


class TurnRequest(BaseModel):
    requester: Requester = Field(default_factory=Requester)
    request_type: Literal["ask", "diagnose", "delegate", "repair"] = "ask"
    instruction: str
    context: dict[str, Any] = Field(default_factory=dict)
    runtime: Optional[str] = None
    model: Optional[str] = None
    #: 本会话正有一轮在跑时并入那一轮（执行中插话），而不是排队
    steer: bool = False


class SessionCreateRequest(TurnRequest):
    title: Optional[str] = None


class NodeUpdate(BaseModel):
    enabled: Optional[bool] = None
    display_name: Optional[str] = None
    public_url: Optional[str] = None
    role: Optional[str] = None
    role_notes: Optional[str] = None
    device_role: Optional[str] = None
    local_context: Optional[str] = None
    responsibilities: Optional[str] = None
    runtime: Optional[str] = None
    model: Optional[str] = None
    permission_mode: Optional[str] = None
    cwd: Optional[str] = None
    timeout_seconds: Optional[int] = None
    notify: Optional[bool] = None
    inbox_dir: Optional[str] = None
    share_files: Optional[bool] = None
    remote_control: Optional[bool] = None
    chat_retry_max: Optional[int] = None


class DeleteRequest(BaseModel):
    path: str


class ExecRequest(BaseModel):
    command: str
    cwd: str = ""
    timeout: float = 120
    #: 后台跑、立即返回 job_id，用 GET /exec/{job_id}?wait= 取结果
    background: bool = False


class PeerCreate(BaseModel):
    connection: str = ""
    url: str = ""
    token: str = ""
    name: str = ""
    notes: str = ""


class PeerUpdate(BaseModel):
    name: Optional[str] = None
    url: Optional[str] = None
    token: Optional[str] = None
    notes: Optional[str] = None


class ConfigImport(BaseModel):
    #: 对方“复制本机配置”得到的 JSON（对象或字符串），也接受 地址#令牌。
    config: Any


class Message(BaseModel):
    instruction: str = Field(min_length=1)
    request_type: Literal["ask", "diagnose", "delegate", "repair"] = "ask"
    title: Optional[str] = None
    runtime: Optional[str] = None
    model: Optional[str] = None


class OutboxAdd(BaseModel):
    #: 页面生成的编号：网络出错重发同一条不会重复入库
    id: Optional[str] = Field(default=None, min_length=8, max_length=64)
    #: terminal：往终端里的 CC 打字；chat：灵网开一轮本机对话
    channel: Literal["terminal", "chat"]
    text: str = Field(default="", max_length=200_000)
    #: 附件（上传目录里的文件）；终端里的图片带 tag（正文里的 [Image #n]）
    attachments: list[dict[str, Any]] = Field(default_factory=list, max_length=20)
    #: 本机对话这一轮的设置：permission_mode、model、effort、cwd、resource
    options: dict[str, str] = Field(default_factory=dict)
    #: 引导：不排队，立刻并入正在跑的这一轮（不能追加的 AI 先打断这一轮再发）
    steer: bool = False


class OutboxEdit(BaseModel):
    text: Optional[str] = Field(default=None, max_length=200_000)
    steer: Optional[bool] = None


class OutboxOrder(BaseModel):
    #: 这个会话里还没发出的几条的新顺序
    ids: list[str] = Field(max_length=500)


class QueuedComment(BaseModel):
    remark: str = Field(min_length=1, max_length=20_000)
    tag: str = ""


class QueuedCommentEdit(BaseModel):
    """改排队评论：正文改成空即删除"""
    remark: str = Field(default="", max_length=20_000)
    tag: str = ""


class OutboxPlan(BaseModel):
    #: 网页会话页面上当前所选的模型、供应、思考强度；终端会话不传，照会话记录里的模型
    model: str = ""
    resource: str = ""
    effort: str = ""


class OutboxAutoPlan(OutboxPlan):
    #: 开 / 关 AI 调度
    on: bool


class OutboxPause(BaseModel):
    paused: bool


class TerminalInput(BaseModel):
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    #: 按顺序粘贴：{"text": 文字} 或 {"path": 图片文件路径}（Claude Code 转成 [Image #N]）
    parts: list[dict[str, str]] = Field(default_factory=list)
    text: str = ""
    #: 粘贴后按回车发送；False 只放进输入框
    submit: bool = True


class SkillToggle(BaseModel):
    enabled: bool


class FavoriteTarget(BaseModel):
    ai: Literal["claude-code", "codex"]
    session_id: str = Field(min_length=1, max_length=80)
    message_id: str = Field(min_length=1, max_length=130)


class FeedbackSave(BaseModel):
    """一条消息的反馈；同一条消息可以有多条（每条评论一行）：不带 id 是新增，带 id 是改那一条。"""
    ai: Literal["claude-code", "codex"]
    session_id: str = Field(min_length=1, max_length=80)
    message_id: str = Field(min_length=1, max_length=130)
    rating: Literal["up", "down", ""] = ""
    categories: list[str] = Field(default_factory=list, max_length=20)
    comment: str = ""
    expected: str = ""
    #: 评论，不分好坏
    remark: str = Field(default="", max_length=20_000)
    #: 评论的分类标签，任意文字；不传沿用原来的，都没有就是「评论」
    tag: Optional[str] = Field(default=None, max_length=40)
    #: 派生出的规则 / 记忆 / skill 引用；不传表示不改。
    derived: Optional[list[str]] = None
    #: 要改的那条反馈；不传是新增一条
    id: Optional[str] = Field(default=None, max_length=80)


class CategoryCreate(BaseModel):
    label: str = Field(min_length=1, max_length=40)
    description: str = ""


class CategoryUpdate(BaseModel):
    label: Optional[str] = None
    description: Optional[str] = None
    archived: Optional[bool] = None


class MemoryFile(BaseModel):
    text: str
    mtime: Optional[float] = None


class SkillFile(BaseModel):
    name: str
    text: str
    #: 打开时的修改时间，期间被别处改过就拒绝覆盖
    mtime: Optional[float] = None


class TerminalKey(BaseModel):
    key: str


class SessionRename(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class BtwImage(BaseModel):
    media_type: str
    #: base64，不带 data: 前缀
    data: str = Field(max_length=15_000_000)


class BtwQuestion(BaseModel):
    question: str = Field(default="", max_length=20_000)
    #: 会话的工作目录（CC 按目录找会话）
    cwd: str = ""
    images: list[BtwImage] = Field(default_factory=list, max_length=10)


class FolderName(BaseModel):
    name: str


class SessionMove(BaseModel):
    folder: str = ""


class FolderSort(BaseModel):
    folder: str = Field(default="", max_length=64)
    sort: str = Field(max_length=16)


class WebOrder(BaseModel):
    ids: list[str] = Field(default_factory=list, max_length=1000)


class Attachment(BaseModel):
    path: str
    name: str = ""
    media_type: str = ""


class ChatRunRequest(BaseModel):
    prompt: str = Field(default="", max_length=200_000)
    session_id: Optional[str] = None
    permission_mode: Optional[str] = None
    model: str = Field(default="", max_length=100)
    effort: str = Field(default="", max_length=20)
    attachments: list[Attachment] = Field(default_factory=list, max_length=20)
    #: 工作目录，空为会话原来的目录或节点默认目录
    cwd: str = Field(default="", max_length=1000)
    #: 显式选的供应（AI 搭配的资源 id），空为按搭配表自动选
    resource: str = Field(default="", max_length=200)
    #: 嵌在宿主页面里的会话栏发的（如读论文的讨论）：会话不进网页组，留在历史
    embedded: bool = False


class ChatSteerRequest(BaseModel):
    prompt: str = Field(default="", max_length=200_000)
    attachments: list[Attachment] = Field(default_factory=list, max_length=20)


class IncomingText(BaseModel):
    id: str = ""
    sender: Requester = Field(default_factory=Requester)
    kind: Literal["text"] = "text"
    text: str


class IncomingFile(BaseModel):
    id: str = Field(min_length=8, max_length=64)
    sender: Requester = Field(default_factory=Requester)
    name: str
    size: int = Field(ge=0)
    sha256: str = ""
    text: str = ""


class PackRequest(BaseModel):
    path: str


class TextMessage(BaseModel):
    text: str = Field(min_length=1)


class FileMessage(BaseModel):
    #: 本机文件或目录的路径（发送），或对方设备上的路径（取回）。
    path: str = Field(min_length=1)
    text: str = ""


class PermissionAnswer(BaseModel):
    allow: bool
    message: str = ""
    interrupt: bool = False
    updated_input: Optional[dict[str, Any]] = None


_SECRET_DIRS = {".ssh", ".gnupg", ".aws", ".kube", ".docker", "Keychains", ".password-store"}
_SECRET_NAME = ("id_rsa", "id_ed25519", "id_ecdsa", ".env", ".netrc", ".pgpass", ".npmrc", ".pypirc", "credentials")
_SECRET_SUFFIX = (".pem", ".key", ".p12", ".pfx", ".keychain", ".keychain-db")


def _secret_path(path: Path) -> bool:
    """密钥、凭据类文件：不经页面外传。"""
    name = path.name.lower()
    return (any(part in _SECRET_DIRS for part in path.parts) or name.startswith(_SECRET_NAME)
            or name.endswith(_SECRET_SUFFIX))


class TagRename(BaseModel):
    old: str
    new: str


class ComboRoute(BaseModel):
    cells: dict[str, list[str]] = {}


class ComboDefault(BaseModel):
    model: str


class ComboTry(BaseModel):
    model: str
    harness: str = ""
    resource: str = ""


def _raise(exc: BaseException):
    raise exc


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc).strip("'\"")) from exc
    except (Uncertain, Conflict) as exc:  # Uncertain：页面据此让用户确认后换新编号重发
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    except (LingnetError, RuntimeError_) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    except PeerError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc


def peer_router(node: Node) -> APIRouter:
    def require_token(request: Request, authorization: str = Header(""), x_device_token: str = Header("")):
        source = client_key(request)
        node.limiter.check(source)
        if not (node.check_token(bearer(authorization)) or node.check_token(x_device_token.strip())):
            node.limiter.record(source)
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "灵网令牌无效",
                                headers={"WWW-Authenticate": "Bearer"})

    router = APIRouter(dependencies=[Depends(require_token)])

    @router.get("/manifest")
    def manifest():
        return node.manifest()

    @router.get("/config")
    def get_config():
        return node.public_config()

    @router.put("/config")
    def put_config():
        raise HTTPException(status.HTTP_403_FORBIDDEN, "请在本机的灵网配置页修改")

    @router.get("/resources")
    def list_resources():
        items = node.host.list_resources()
        if items is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "本机不提供资源")
        return {"items": items}

    @router.get("/resources/{resource_id}")
    def get_resource(resource_id: str):
        try:
            item = node.host.get_resource(resource_id)
        except LingnetError as exc:  # 宿主拒绝给 Key（如该资源已停用），带原因返回
            raise HTTPException(status.HTTP_403_FORBIDDEN, str(exc)) from exc
        if item is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"没有资源 {resource_id}")
        return item

    @router.post("/resources/order")
    def reorder_resources(body: dict[str, Any] = Body(...)):
        if not node.host.reorder_resources([str(x) for x in body.get("ids") or []]):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "本机不提供资源")
        return {"ok": True}

    @router.put("/resources/{resource_id}")
    def save_resource(resource_id: str, body: dict[str, Any] = Body(...)):
        try:
            item = node.host.save_resource("" if resource_id == "_new" else resource_id, body)
        except ValueError as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
        if item is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "本机不提供资源")
        return item

    @router.delete("/resources/{resource_id}")
    def delete_resource(resource_id: str):
        if not node.host.delete_resource(resource_id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"没有资源 {resource_id}")
        return {"ok": True}

    @router.get("/sessions")
    def list_sessions(limit: int = Query(30, ge=1, le=200)):
        return {"items": node.list_sessions(limit)}

    @router.post("/sessions")
    def create_session(payload: SessionCreateRequest):
        return _call(node.create_session, requester=payload.requester.model_dump(), request_type=payload.request_type,
                     instruction=payload.instruction, context=payload.context, title=payload.title,
                     runtime=payload.runtime, model=payload.model)

    @router.get("/sessions/{session_id}")
    def session_detail(session_id: str):
        return _call(node.session_detail, session_id)

    @router.post("/sessions/{session_id}/turns")
    def append_turn(session_id: str, payload: TurnRequest):
        return _call(node.append_turn, session_id, requester=payload.requester.model_dump(),
                     request_type=payload.request_type, instruction=payload.instruction, context=payload.context,
                     runtime=payload.runtime, model=payload.model, steer=payload.steer)

    @router.get("/turns/{turn_id}")
    async def get_turn(turn_id: str, wait: float = Query(0, ge=0, le=MAX_WAIT_SECONDS)):
        """wait>0 为长等待：轮次结束立即返回，否则最多挂 wait 秒（要短于网关超时），省掉请求方的高频轮询。"""
        deadline = time.monotonic() + wait
        while True:
            turn = _call(node.get_turn, turn_id)
            if turn["status"] not in ("pending", "running") or time.monotonic() >= deadline:
                return turn
            await asyncio.sleep(1)

    @router.post("/turns/{turn_id}/cancel")
    def cancel_turn(turn_id: str):
        return _call(node.cancel_turn, turn_id)

    # ---------- 消息与文件（对方发来、对方来取） ----------

    messenger = node.messenger

    @router.post("/messages")
    def receive_message(payload: IncomingText):
        return _call(messenger.receive_text, payload.model_dump())

    @router.post("/transfers")
    def begin_transfer(payload: IncomingFile):
        return _call(messenger.begin_receive, payload.model_dump())

    @router.put("/transfers/{message_id}/chunks/{offset}")
    async def transfer_chunk(message_id: str, offset: int, request: Request):
        data = await request.body()
        if len(data) > 2 * CHUNK_SIZE:
            raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "文件块过大")
        return await run_in_threadpool(_call, messenger.write_chunk, message_id, offset, data)

    @router.post("/transfers/{message_id}/complete")
    def complete_transfer(message_id: str):
        return _call(messenger.finish_receive, message_id)

    @router.delete("/transfers/{message_id}")
    def abort_transfer(message_id: str):
        return _call(messenger.abort_receive, message_id)

    @router.get("/files/stat")
    def file_stat(path: str, hash: bool = False):
        return _call(messenger.stat, path, hash)

    @router.get("/files/list")
    def file_list(path: str, limit: int = Query(1000, ge=1, le=5000)):
        return _call(messenger.list, path, limit)

    @router.post("/files/pack")
    def file_pack(payload: PackRequest):
        return _call(messenger.pack, payload.path)

    @router.get("/files/read")
    def file_read(path: str, offset: int = Query(ge=0), length: int = Query(gt=0)):
        return Response(_call(messenger.read, path, offset, length), media_type="application/octet-stream")

    # ---------- 远程操作（删除进回收站、恢复、运行命令） ----------

    @router.post("/files/delete")
    def file_delete(payload: DeleteRequest):
        return _call(node.control.delete, payload.path)

    @router.get("/trash")
    def trash():
        return {"items": node.control.trash()}

    @router.post("/trash/{record_id}/restore")
    def trash_restore(record_id: str):
        return _call(node.control.restore, record_id)

    @router.post("/exec")
    def run_command(payload: ExecRequest):
        if payload.background:
            return _call(node.control.start, payload.command, payload.cwd, payload.timeout)
        return _call(node.control.run, payload.command, payload.cwd, payload.timeout)

    @router.get("/exec/{job_id}")
    async def command_result(job_id: str, wait: float = Query(0, ge=0, le=MAX_WAIT_SECONDS)):
        deadline = time.monotonic() + wait
        while True:
            job = _call(node.control.job, job_id)
            if job["status"] != "running" or time.monotonic() >= deadline:
                return job
            await asyncio.sleep(0.5)

    @router.get("/speedtest")
    def speedtest_download(size: int = Query(default=0, ge=0, alias="bytes")):
        return Response(messenger.noise(size), media_type="application/octet-stream",
                        headers={"Cache-Control": "no-store", "Content-Encoding": "identity"})

    @router.post("/speedtest")
    async def speedtest_upload(request: Request):
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
        return {"bytes": size}

    return router


def admin_router(node: Node, chats: dict[str, ChatBackend], service: dict[str, Any] | None = None) -> APIRouter:
    """service：独立服务模式下的进程信息与控制（pid、启动时间、空闲后重启），嵌入模式为 None。"""
    async def start_outbox():
        """发件箱在事件循环里派发：独立服务启动时就开（server.py 的 lifespan），嵌入宿主时第一次管理请求带起来。"""
        node.outbox.start()

    router = APIRouter(dependencies=[Depends(node.host.admin_dependency()), Depends(start_outbox)])

    def node_view() -> dict[str, Any]:
        config = node.config()
        runtime = _call(create_runtime, config["runtime"], node.platform)
        return {"config": config, "endpoint": node.endpoint(config), "connection": node.connection_string(config),
                "service": service_view(), "display_name": node.display_name(config), "status": node.manifest()["status"],
                "platform": node.platform.describe(), "host": node.host.name, "runtime": runtime.describe(),
                "runtimes": [{"id": key, "label": cls.label} for key, cls in RUNTIMES.items()],
                "roles": [{"id": role.id, "label": role.label, "duty": role.duty} for role in ROLES.values()]}

    @router.get("/node")
    def get_node():
        return node_view()

    @router.put("/node")
    def update_node(payload: NodeUpdate):
        _call(node.save_config, payload.model_dump(exclude_none=True))
        return node_view()

    @router.post("/node/token")
    def regenerate_token():
        node.config_store.regenerate_token()
        return node_view()

    @router.get("/node/export")
    def export_config():
        """复制本机配置：给另一台设备导入的 JSON（本机身份、地址、令牌）。"""
        return _call(node.export_config)

    @router.post("/peers/import")
    def import_config(payload: ConfigImport):
        """导入配置：另一台设备“复制本机配置”得到的 JSON（也接受 地址#令牌），新增或更新对端。"""
        return _call(node.import_config, payload.config)

    # ---------- 服务进程 ----------

    def service_view() -> dict[str, Any] | None:
        if service is None:
            return None
        return {"mode": "service", "pid": service["pid"], "started_at": service["started_at"],
                "restart_pending": service["restart_pending"](), "running_turns": node.running_turns(),
                "running_chats": sum(1 for chat in chats.values() for run in chat.runs.values() if not run.done)}

    @router.post("/service/restart")
    def restart_service():
        """空闲后重启（等在跑的轮次与本机对话结束），由进程托管（launchd 等）拉起新进程、加载新代码。"""
        if service is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "嵌入模式随宿主重启")
        node.outbox.hold()
        service["request_restart"]()
        return service_view()

    # ---------- 代码同步：一键与 GitHub 一致且最新 ----------

    def code_updated() -> str:
        if service is not None:
            node.outbox.hold()
            service["request_restart"]()
            return "空闲后重启生效"
        # 嵌入模式：设备设置里配了「代码更新后执行」（如 mf 上重启 CodeYun 并发布公网前端）就空闲后执行。
        command = str(node.config_store.local_setting("after_code_update") or "").strip()
        if not command:
            return "宿主重启后生效"
        node.outbox.hold()
        run_when_idle(node.platform, command, lambda: bool(node.running_turns()) or any(
            not run.done for chat in chats.values() for run in chat.runs.values()))
        return "空闲后执行更新命令（重启宿主、发布）"

    code_sync = CodeSync(node.platform, lambda: node.display_name(), on_updated=code_updated,
                         channel=lambda: node.combos.session_channel("codesync"))

    @router.get("/code-sync")
    def code_sync_status(refresh: bool = False):
        return code_sync.status(refresh)

    @router.post("/code-sync")
    def code_sync_start():
        return code_sync.start()

    # ---------- 对端名录 ----------

    @router.get("/peers")
    def list_peers():
        return node.config_store.peers()

    @router.post("/peers")
    def add_peer(payload: PeerCreate):
        return _call(node.add_peer, **payload.model_dump())

    @router.put("/peers/{peer_id}")
    def update_peer(peer_id: str, payload: PeerUpdate):
        _call(node.config_store.update_peer, peer_id, payload.model_dump(exclude_none=True))
        return _call(node.check_peer, peer_id)

    @router.post("/peers/{peer_id}/check")
    def check_peer(peer_id: str):
        return _call(node.check_peer, peer_id)

    @router.delete("/peers/{peer_id}")
    def delete_peer(peer_id: str):
        _call(node.config_store.delete_peer, peer_id)
        return {"ok": True}

    # ---------- 协作：target 为 self（本节点）或对端 id ----------

    def client(target: str):
        return _call(node.peer_client, _call(node.config_store.peer, target))

    def human() -> dict[str, Any]:
        return node.requester("user", f"{node.host.name} 管理员")

    @router.get("/targets/{target}/sessions")
    def target_sessions(target: str, limit: int = Query(30, ge=1, le=200)):
        if target == SELF:
            return node.list_sessions(limit)
        return _call(client(target).list_sessions, limit)

    @router.get("/targets/{target}/sessions/{session_id}")
    def target_session(target: str, session_id: str):
        if target == SELF:
            return _call(node.session_detail, session_id)
        return _call(client(target).get_session, session_id)

    @router.get("/targets/{target}/turns/{turn_id}")
    def target_turn(target: str, turn_id: str):
        if target == SELF:
            return _call(node.get_turn, turn_id)
        return _call(client(target).get_turn, turn_id)

    @router.post("/targets/{target}/turns/{turn_id}/cancel")
    def target_cancel_turn(target: str, turn_id: str):
        if target == SELF:
            return _call(node.cancel_turn, turn_id)
        return _call(client(target).cancel_turn, turn_id)

    @router.post("/targets/{target}/sessions")
    def target_new_session(target: str, payload: Message):
        if target == SELF:
            session = _call(node.create_session, requester=human(), request_type=payload.request_type,
                            instruction=payload.instruction, context={}, title=payload.title,
                            runtime=payload.runtime, model=payload.model)
            return session["turns"][0]
        return _call(node.send_to_peer, target, instruction=payload.instruction, request_type=payload.request_type,
                     title=payload.title, requester=human(), runtime=payload.runtime, model=payload.model)

    @router.post("/targets/{target}/sessions/{session_id}/turns")
    def target_append(target: str, session_id: str, payload: Message):
        if target == SELF:
            return _call(node.append_turn, session_id, requester=human(), request_type=payload.request_type,
                         instruction=payload.instruction, context={}, runtime=payload.runtime, model=payload.model)
        return _call(node.send_to_peer, target, instruction=payload.instruction, request_type=payload.request_type,
                     session_id=session_id, requester=human(), runtime=payload.runtime, model=payload.model)

    # ---------- 消息与文件：key 为对端 id 或节点 id ----------

    messenger = node.messenger

    @router.get("/messages")
    def conversations():
        return messenger.conversations()

    @router.get("/messages/{key}")
    def conversation(key: str, limit: int = Query(100, ge=1, le=500), before: Optional[float] = None):
        return messenger.messages(key, limit, before)

    @router.post("/messages/{key}/read")
    def mark_read(key: str):
        messenger.mark_read(key)
        return {"ok": True}

    @router.post("/messages/{key}/text")
    def send_text(key: str, payload: TextMessage):
        return _call(messenger.send_text, key, payload.text)

    @router.post("/messages/{key}/file")
    def send_file(key: str, payload: FileMessage):
        return _call(messenger.send_file, key, payload.path, text=payload.text)

    @router.post("/messages/{key}/fetch")
    def fetch_file(key: str, payload: FileMessage):
        return _call(messenger.fetch_file, key, payload.path)

    @router.post("/messages/{key}/speedtest")
    def speedtest(key: str):
        return _call(messenger.speedtest, key)

    @router.post("/transfers/{message_id}/cancel")
    def cancel_transfer(message_id: str):
        return _call(messenger.cancel, message_id)

    @router.get("/transfers/{message_id}/download")
    def download(message_id: str):
        path = _call(messenger.local_file, message_id)
        return FileResponse(path, filename=path.name)

    @router.post("/transfers/{message_id}/reveal")
    def reveal(message_id: str):
        node.platform.reveal(_call(messenger.local_file, message_id))
        return {"ok": True}

    @router.post("/files/upload")
    def upload_file(file: UploadFile = File(...)):
        """页面选的文件先存到本机上传目录（不限大小，边收边写），再按路径发送。"""
        folder = node.dir / "uploads" / time.strftime("%Y-%m-%d")
        target = unique_path(folder, safe_name(file.filename or "file"))
        with open(target, "wb") as out:
            shutil.copyfileobj(file.file, out, 1024 * 1024)
        return {"path": str(target), "name": target.name, "size": target.stat().st_size}

    # ---------- 本机对话：ai 为 claude-code、codex 等，各自的会话互不混合 ----------

    def backend(ai: str) -> ChatBackend:
        if ai not in chats:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"本机没有这个 AI：{ai}")
        return chats[ai]

    def get_run(ai: str, run_id: str):
        try:
            return backend(ai).get_run(run_id)
        except LookupError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc

    # ---------- AI 搭配：harness × API 资源 × 模型 ----------

    combos = node.combos

    @router.get("/combos")
    def combos_view():
        return combos.view()

    @router.put("/combos/routes/{model:path}")
    def set_combo_route(model: str, payload: ComboRoute):
        return _call(combos.set_route, model, payload.cells)

    @router.put("/combos/defaults/{harness}")
    def set_combo_default(harness: str, payload: ComboDefault):
        _call(combos.set_default, harness, payload.model)
        return {"ok": True}

    @router.delete("/combos/routes/{model:path}")
    def delete_combo_route(model: str):
        combos.delete_route(model)
        return {"ok": True}

    keywire = Sessions()

    @router.put("/combos/channels/{rid}")
    def save_channel(rid: str, body: dict[str, Any] = Body(...)):
        """rid 为 _new 即新建；新 Key 放在 key_box 里（keywire 加密），不收明文。"""
        fields = {k: v for k, v in body.items() if k not in ("api_key", "key_box")}
        if body.get("key_box"):
            try:
                fields["api_key"] = keywire.open_box(body["key_box"])
            except (ValueError, KeyError) as exc:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
        item = _call(combos.save_channel, "" if rid == "_new" else rid, fields)
        if not item.get("models"):  # 没填模型就问供应自己的模型列表
            combos.sync_models(item.get("id") or "")
        return item

    @router.post("/combos/channels/{rid}/sync-models")
    async def sync_channel_models(rid: str):
        """问这个供应自己的模型列表接口，有变化就写回资源宿主。"""
        rows = await run_in_threadpool(combos.sync_models, rid)
        if not rows:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "这个供应在本机连不到或已停用，取不了模型列表")
        if rows[0].get("error"):
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, rows[0]["error"])
        return rows[0]

    @router.delete("/combos/channels/{rid}")
    def delete_channel(rid: str):
        _call(combos.delete_channel, rid)
        return {"ok": True}

    @router.post("/combos/channels/{rid}/key")
    def reveal_channel_key(rid: str, body: dict[str, Any] = Body(...)):
        """按页面给的一次性 RSA 公钥加密返回 Key 明文。"""
        try:
            return {"parts": seal(body["public_key"], _call(combos.channel_key, rid))}
        except (ValueError, KeyError) as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    @router.put("/combos/apps/{app_id}")
    def set_combo_app(app_id: str, body: dict[str, Any] = Body(...)):
        _call(combos.set_app, app_id, body)
        return {"ok": True}

    @router.put("/combos/families")
    def set_combo_families(body: dict[str, Any] = Body(...)):
        _call(combos.set_shown_families, list(body.get("families") or []))
        return {"ok": True}

    @router.put("/combos/channel-order")
    def reorder_channels(body: dict[str, Any] = Body(...)):
        _call(combos.reorder_channels, [str(x) for x in body.get("ids") or []])
        return {"ok": True}

    @router.put("/combos/layout/{name}")
    def set_combo_layout(name: str, body: dict[str, Any] = Body(...)):
        _call(combos.set_layout, name, list(body.get("order") or []))
        return {"ok": True}

    @router.post("/combos/keywire")
    def open_keywire(body: dict[str, Any] = Body(...)):
        try:
            return keywire.open(body["public_key"])
        except (ValueError, KeyError) as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    @router.post("/combos/try")
    async def try_combo(payload: ComboTry):
        return await run_in_threadpool(_call, combos.try_combo, payload.model, payload.harness, payload.resource)

    skills = node.skills

    @router.get("/skills")
    def list_skills():
        return skills.list()

    @router.put("/skills/{skill_id}/enabled")
    def toggle_skill(skill_id: str, payload: SkillToggle):
        return _call(skills.set_enabled, skill_id, payload.enabled)

    @router.get("/skills/{skill_id}/files")
    def skill_files(skill_id: str):
        return _call(skills.files, skill_id)

    @router.get("/skills/{skill_id}/file")
    def read_skill_file(skill_id: str, name: str = Query(...)):
        return _call(skills.read, skill_id, name)

    @router.put("/skills/{skill_id}/file")
    def write_skill_file(skill_id: str, payload: SkillFile):
        return _call(skills.write, skill_id, payload.name, payload.text, payload.mtime)

    memories = node.memories

    @router.get("/memories")
    def list_memories():
        return memories.list()

    @router.put("/memories/switches/{key}")
    def set_memory_switch(key: str, payload: SkillToggle):
        return _call(memories.set_switch, key, payload.enabled)

    @router.put("/memories/{item_id}/enabled")
    def toggle_memory(item_id: str, payload: SkillToggle):
        return _call(memories.set_enabled, item_id, payload.enabled)

    @router.get("/memories/{item_id}/file")
    def read_memory(item_id: str):
        return _call(memories.read, item_id)

    @router.put("/memories/{item_id}/file")
    def write_memory(item_id: str, payload: MemoryFile):
        return _call(memories.write, item_id, payload.text, payload.mtime)

    # ---------- 人工反馈：消息的点赞 / 点踩、问题类别、评论与期望做法（只在本机管理接口，不对其他设备开放） ----------

    feedback = node.feedback

    @router.get("/feedback/categories")
    def feedback_categories():
        return feedback.categories()

    @router.post("/feedback/categories")
    def add_feedback_category(payload: CategoryCreate):
        return _call(feedback.add_category, payload.label, payload.description)

    @router.put("/feedback/categories/{key}")
    def update_feedback_category(key: str, payload: CategoryUpdate):
        return _call(feedback.update_category, key, payload.label, payload.description, payload.archived)

    def feedback_filters(ai: str = "", session_id: str = "", category: str = "", rating: str = "", role: str = "",
                         q: str = "", tag: str = "") -> dict[str, str]:
        return {"ai": ai, "session_id": session_id, "category": category, "rating": rating, "role": role, "q": q,
                "tag": tag}

    @router.get("/feedback/tags")
    def feedback_tags():
        """用过的评论标签（按次数排），输入标签时给候选。"""
        return feedback.tags()

    @router.post("/feedback/tags/rename")
    def rename_feedback_tag(body: TagRename):
        """把所有评论里的一个标签改名（改成已有标签即合并）。"""
        return {"changed": feedback.rename_tag(body.old, body.new)}

    @router.get("/feedback")
    def list_feedback(filters: dict = Depends(feedback_filters), limit: int = Query(100, ge=1, le=500),
                      offset: int = Query(0, ge=0)):
        return feedback.query(**filters, limit=limit, offset=offset)

    @router.get("/feedback/export")
    def export_feedback(filters: dict = Depends(feedback_filters)):
        name = f"lingnet-feedback-{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
        return StreamingResponse(feedback.export(**filters), media_type="application/x-ndjson",
                                 headers={"Content-Disposition": f'attachment; filename="{name}"'})

    @router.post("/feedback")
    def save_feedback(payload: FeedbackSave):
        return {"item": _call(feedback.save, payload.ai, payload.session_id, payload.message_id, payload.rating,
                              payload.categories, payload.comment, payload.expected, payload.derived,
                              payload.remark, payload.tag, payload.id)}

    @router.get("/collection")
    def list_collection(kind: str = "", ai: str = "", role: str = "", tag: str = "", category: str = "", q: str = "",
                        limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0)):
        """「评论收藏」页签：评论与收藏一起按时间倒序检索。"""
        return feedback.collection(kind, ai, role, tag, category, q, limit, offset)

    @router.get("/collection/counts")
    def collection_counts():
        return feedback.counts()

    @router.get("/favorites")
    def list_starred(ai: str, session_id: str):
        """这个会话里收藏了的消息 id。"""
        return feedback.starred(ai, session_id)

    @router.post("/favorites")
    def star_message(payload: FavoriteTarget):
        return _call(feedback.star, payload.ai, payload.session_id, payload.message_id)

    @router.delete("/favorites")
    def unstar_message(ai: str, session_id: str, message_id: str):
        feedback.unstar(ai, session_id, message_id)
        return {"ok": True}

    @router.get("/feedback/{feedback_id}")
    def get_feedback(feedback_id: str):
        return _call(feedback.get, feedback_id)

    @router.delete("/feedback/{feedback_id}")
    def delete_feedback(feedback_id: str):
        _call(feedback.delete, feedback_id)
        return {"ok": True}

    # ---------- 会话：网页 / 终端 / 自动 / 历史 四组汇总 ----------

    sessions = node.sessions

    @router.get("/sessions")
    def list_sessions(spans: str = "turn"):
        """spans：生命周期统计口径，turn 回复、model 模型输出。"""
        return sessions.overview(spans if spans in KINDS else "turn")

    @router.get("/sessions/history")
    def session_history(offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=200), q: str = "",
                        ai: str = Query("", description="逗号分隔的 AI id，空为全部")):
        return sessions.history(offset, limit, q, [x for x in ai.split(",") if x])

    @router.post("/sessions/folders")
    def add_folder(payload: FolderName):
        return _call(sessions.add_folder, payload.name)

    @router.put("/sessions/folders/order")
    def order_folders(payload: WebOrder):
        sessions.order_folders(payload.ids)
        return {"ok": True}

    @router.put("/sessions/folder-sort")
    def sort_folder(payload: FolderSort):
        _call(sessions.sort_folder, payload.folder, payload.sort)
        return {"ok": True}

    @router.put("/sessions/folders/{folder}")
    def rename_folder(folder: str, payload: FolderName):
        return _call(sessions.rename_folder, folder, payload.name)

    @router.delete("/sessions/folders/{folder}")
    def remove_folder(folder: str):
        sessions.remove_folder(folder)
        return {"ok": True}

    @router.post("/sessions/{ai}/{session_id}/move")
    def move_session(ai: str, session_id: str, payload: SessionMove):
        _call(sessions.move, ai, session_id, payload.folder)
        return {"ok": True}

    @router.post("/sessions/{ai}/{session_id}/renew")
    async def renew_session(ai: str, session_id: str):
        """「换新」：新会话带上旧会话的背景接着做，名字、位置、设置不变。终端组在原 iTerm2 标签里 /clear 后接上；
        网页组开新会话，等它拿到 id 再返回，页面直接切过去。"""
        if sessions.in_terminal(ai, session_id):
            await run_in_threadpool(_call, sessions.renew_terminal, session_id)
            return {"terminal": True}
        chat = backend(ai)
        if not hasattr(chat, "renew"):
            raise HTTPException(status.HTTP_409_CONFLICT, f"{chat.label} 还不支持换新")
        try:
            run = chat.renew(session_id)
        except ChatError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        for _ in range(300):  # 新会话的 id 一般几秒内就有
            if run.session_id or run.done:
                break
            await asyncio.sleep(0.2)
        return {"run_id": run.id, "session_id": run.session_id}

    @router.put("/sessions/web-order")
    def order_web_sessions(payload: WebOrder):
        sessions.order_web(payload.ids)
        return {"ok": True}

    @router.post("/sessions/{ai}/{session_id}/close")
    def close_session(ai: str, session_id: str):
        _call(sessions.close, ai, session_id)
        return {"ok": True}

    @router.post("/sessions/{ai}/{session_id}/read")
    def read_session(ai: str, session_id: str):
        """页面上看过这个会话：之前跑完的回复不再标待阅读。"""
        sessions.store.mark_session_read(ai, session_id, int(time.time() * 1000))
        return {"ok": True}

    @router.post("/sessions/{ai}/{session_id}/rename")
    def rename_session(ai: str, session_id: str, payload: SessionRename):
        return _call(sessions.rename, ai, session_id, payload.name)

    @router.post("/sessions/{ai}/{session_id}/btw")
    def ask_btw(ai: str, session_id: str, payload: BtwQuestion):
        """旁问：带这个会话的上下文问一句题外话，不打断、不写进原会话（目前只支持 Claude Code）。"""
        if ai != "claude-code":
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "旁问目前只支持 Claude Code 会话")
        try:
            channel = node.combos.session_channel("session-cc")  # 跟会话 cc 同一渠道
            return btw.ask(node.platform, session_id, payload.cwd, payload.question,
                           model=(channel or {}).get("model", ""), settings=(channel or {}).get("settings", ""),
                           images=[image.model_dump() for image in payload.images])
        except btw.BtwError as exc:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc

    # ---------- CC 终端操作：终端组 / 自动组的会话 ----------

    terminals = node.terminals

    @router.get("/terminals/{session_id}/items")
    def terminal_items(session_id: str, after: Optional[int] = Query(None, ge=0), before: Optional[int] = Query(None, ge=0)):
        return _call(terminals.items, session_id, after, before)

    @router.get("/terminals/{session_id}/screen")
    def terminal_screen(session_id: str):
        return _call(terminals.screen, session_id)

    @router.post("/terminals/{session_id}/input")
    def terminal_input(session_id: str, payload: TerminalInput):
        _call(terminals.send, session_id, payload.parts or ([{"text": payload.text}] if payload.text else []), payload.submit, payload.request_id)
        return {"ok": True}

    @router.post("/terminals/{session_id}/key")
    def terminal_key(session_id: str, payload: TerminalKey):
        _call(terminals.key, session_id, payload.key)
        return {"ok": True}

    # ---------- 发件箱：所有会话（终端里的、网页上的，不分 AI）发消息都先入库，后台一条一条派发（见 outbox.py） ----------

    outbox = node.outbox

    @router.get("/outbox/{ai}/{session_id}")
    async def outbox_view(ai: str, session_id: str):
        view = await run_in_threadpool(outbox.view, ai, session_id)
        comments = node.feedback.queued_comments([item["id"] for item in view["items"]])
        items = [{**item, "comments": comments.get(item["id"], [])} for item in view["items"]]
        return {**view, "items": items, "plan": node.planner.view(ai, session_id),
                "autoplan": node.store.outbox_autoplan(ai, session_id) is not None}

    @router.post("/outbox/{ai}/{session_id}/{item_id}/comments")
    def outbox_comment(ai: str, session_id: str, item_id: str, payload: QueuedComment):
        """排队中的消息上写评论：先挂在这条上，发出去进了会话记录后自动存成那条提问的正式评论。"""
        row = next((r for r in node.store.list_outbox(ai, session_id) if r["id"] == item_id), None)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "这条已经不在队列里了")
        return _call(node.feedback.queue_comment, item_id, ai, session_id, row["text"], payload.remark, payload.tag)

    @router.put("/outbox/{ai}/{session_id}/{item_id}/comments/{comment_id}")
    def outbox_comment_update(ai: str, session_id: str, item_id: str, comment_id: str, payload: QueuedCommentEdit):
        _call(node.feedback.update_queued, comment_id, payload.remark, payload.tag)
        return {"ok": True}

    @router.delete("/outbox/{ai}/{session_id}/{item_id}/comments/{comment_id}")
    def outbox_comment_delete(ai: str, session_id: str, item_id: str, comment_id: str):
        node.feedback.delete_queued(comment_id)
        return {"ok": True}

    @router.post("/outbox/{ai}/{session_id}/plan")
    def outbox_plan(ai: str, session_id: str, payload: OutboxPlan):
        """AI 排程：另起一个同 harness、同模型的只读 AI 分析排队的消息，重排顺序、挑能并行的另开会话去做。"""
        return _call(node.planner.start, ai, session_id, payload.model, payload.resource, payload.effort)

    @router.put("/outbox/{ai}/{session_id}/autoplan")
    def outbox_autoplan(ai: str, session_id: str, payload: OutboxAutoPlan):
        """AI 调度：开着时队列每变一次就重新排程，下一条按最新规划发。"""
        node.planner.set_auto(ai, session_id, payload.on, payload.model, payload.resource, payload.effort)
        return {"autoplan": payload.on}

    @router.delete("/outbox/{ai}/{session_id}/plan")
    def outbox_plan_dismiss(ai: str, session_id: str):
        node.planner.dismiss(ai, session_id)
        return {"ok": True}

    @router.post("/outbox/{ai}/{session_id}")
    async def outbox_add(ai: str, session_id: str, payload: OutboxAdd):
        """入库后立刻派发一次：开起了新的一轮就把它带回去（run），页面直接接上；没开起来的留在队列里。"""
        try:
            item = await run_in_threadpool(outbox.add, ai, session_id, payload.channel, payload.text, payload.attachments,
                                           payload.options, payload.steer, payload.id)
        except ChatError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        except (LookupError, LingnetError) as exc:
            _call(_raise, exc)
        run = await outbox.dispatch(ai, session_id)
        return {"item": item, "run": run.summary() if run else None}

    @router.put("/outbox/{ai}/{session_id}/paused")
    async def outbox_pause(ai: str, session_id: str, payload: OutboxPause):
        await run_in_threadpool(outbox.pause, ai, session_id, payload.paused)
        run = None if payload.paused else await outbox.dispatch(ai, session_id)
        return {"paused": payload.paused, "run": run.summary() if run else None}

    @router.put("/outbox/{ai}/{session_id}/order")
    async def outbox_reorder(ai: str, session_id: str, payload: OutboxOrder):
        items = await run_in_threadpool(_call, outbox.reorder, ai, session_id, payload.ids)
        run = await outbox.dispatch(ai, session_id)
        return {"items": items, "run": run.summary() if run else None}

    @router.put("/outbox/{ai}/{session_id}/{item_id}")
    async def outbox_edit(ai: str, session_id: str, item_id: str, payload: OutboxEdit):
        item = await run_in_threadpool(_call, outbox.edit, ai, session_id, item_id, payload.text, payload.steer)
        run = await outbox.dispatch(ai, session_id)
        return {"item": item, "run": run.summary() if run else None}

    @router.post("/outbox/{ai}/{session_id}/{item_id}/resend")
    async def outbox_resend(ai: str, session_id: str, item_id: str):
        item = await run_in_threadpool(_call, outbox.resend, ai, session_id, item_id)
        run = await outbox.dispatch(ai, session_id)
        return {"item": item, "run": run.summary() if run else None}

    @router.delete("/outbox/{ai}/{session_id}/{item_id}")
    def outbox_remove(ai: str, session_id: str, item_id: str):
        _call(outbox.remove, ai, session_id, item_id)
        node.feedback.delete_queued(outbox_id=item_id)  # 消息删了，挂在上面的评论一起删
        return {"ok": True}

    @router.get("/chat")
    def chat_backends():
        return [chat.info() for chat in chats.values()]

    @router.post("/chat/uploads")
    async def chat_upload(files: list[UploadFile] = File(...)):
        """粘贴、拖入或选择的文件先存到本节点上传目录，发送时作为附件引用。"""
        directory = next(iter(chats.values())).uploads_dir()
        saved = []
        for upload in files:
            try:
                saved.append(save_upload(directory, upload.filename or "", upload.content_type or "", await upload.read()))
            except ChatError as exc:
                raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, str(exc)) from exc
        return saved

    @router.get("/chat/uploads/file")
    def chat_upload_file(path: str):
        """取回对话里发过的附件（页面预览、重新下载），只认本节点上传目录里的文件。"""
        root = next(iter(chats.values())).uploads_dir().resolve()
        target = Path(path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise HTTPException(status.HTTP_404_NOT_FOUND, "附件不存在或已清理")
        return FileResponse(target, filename=target.name.split("-", 1)[-1])

    @router.get("/chat/files")
    def chat_local_file(path: str):
        """AI 回复里引用的本机文件（如 ![](/abs/shot.png)），页面经灵网带登录取回显示，公网访问也不依赖 localhost。
        只给管理员（本机对话本来就能跑任意命令）；密钥、凭据类文件和节点自身数据目录（上传目录除外）不给。"""
        target = Path(path).expanduser()
        if not target.is_absolute():
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "只接受本机绝对路径")
        target = target.resolve()
        uploads = next(iter(chats.values())).uploads_dir().resolve()
        if (_secret_path(target) or (target.is_relative_to(node.dir.resolve()) and not target.is_relative_to(uploads))
                or not target.is_file()):
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"文件不存在或不可访问：{target.name}")
        return FileResponse(target, filename=target.name)

    @router.get("/chat/{ai}/sessions")
    def chat_sessions(ai: str, limit: int = Query(default=50, ge=1, le=200), offset: int = Query(default=0, ge=0)):
        # 多取一条判断是否还有下一页。
        page = backend(ai).sessions(limit + 1, offset)
        return {"items": page[:limit], "has_more": len(page) > limit}

    @router.get("/chat/{ai}/sessions/{session_id}/messages")
    def chat_messages(ai: str, session_id: str, limit: int = Query(default=200, ge=1, le=2000),
                      before: Optional[int] = Query(default=None, ge=0)):
        """从末尾往前分页：默认返回最近 limit 条；before 为上一页的 start，取它之前的 limit 条。"""
        try:
            items = backend(ai).session_items(session_id)
        except FileNotFoundError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "会话不存在") from exc
        end = len(items) if before is None else min(before, len(items))
        start = max(0, end - limit)
        # 不把工具结果和它的工具调用拆到两页。
        while start > 0 and items[start].get("kind") == "tool_result":
            start -= 1
        return {"items": [_lite_item(item, i) for i, item in enumerate(items[start:end], start)],
                "start": start, "total": len(items)}

    def _session_item(ai: str, session_id: str, index: int) -> dict:
        try:
            items = backend(ai).session_items(session_id)
        except FileNotFoundError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "会话不存在") from exc
        if index >= len(items):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "条目不存在")
        return items[index]

    @router.get("/chat/{ai}/sessions/{session_id}/items/{index}")
    def chat_item(ai: str, session_id: str, index: int = Path_(ge=0)):
        """单条完整条目：列表里截短的工具结果，展开时再取全文。"""
        return _session_item(ai, session_id, index)

    @router.get("/chat/{ai}/sessions/{session_id}/items/{index}/image")
    def chat_item_image(ai: str, session_id: str, index: int = Path_(ge=0)):
        """会话记录里内嵌的图片（data URI）解成原图字节，比 base64 小，浏览器可缓存。"""
        match = _DATA_URI.match(_session_item(ai, session_id, index).get("src") or "")
        if not match:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "不是内嵌图片")
        return Response(base64.b64decode(match.group(2)), media_type=match.group(1),
                        headers={"Cache-Control": "private, max-age=86400"})

    @router.get("/chat/{ai}/sessions/{session_id}/goal")
    def chat_goal(ai: str, session_id: str):
        return {"goal": backend(ai).goal(session_id)}

    @router.delete("/chat/{ai}/sessions/{session_id}")
    def chat_delete(ai: str, session_id: str):
        try:
            backend(ai).remove_session(session_id)
        except ChatError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        except FileNotFoundError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "会话不存在") from exc
        # 记录删了，网页组里的那一行也一起去掉（否则留一行只剩 id 的空会话）
        node.store.remove_web_session(ai, session_id)
        sessions.invalidate()
        return {"ok": True}

    @router.get("/chat/{ai}/runs")
    def chat_runs(ai: str):
        return [run.summary() for run in backend(ai).runs.values() if run.busy]

    @router.get("/chat/{ai}/channels")
    async def chat_channels(ai: str):
        """会话输入框可选的「供应 → 家族 → 模型」，取自 AI 搭配表。"""
        chat = backend(ai)
        rows = await run_in_threadpool(node.combos.session_options, ai)
        # 自带账号能用的就是这个 AI 自己的模型清单（「默认」由页面加），不是搭配表里所有同名前缀的模型
        own = [m["id"] for m in await run_in_threadpool(chat.models)]
        families: dict[str, list[str]] = {}
        for model in own:
            families.setdefault(family_of(model), []).append(model)
        for row in rows:
            if row["account"]:
                row["families"] = [{"family": f, "models": ms} for f, ms in families.items()]
        # 没显式选供应时各模型会走哪个供应，按钮上照样显示「供应 · 模型」
        app = {"claude-code": "session-cc", "codex": "session-cx"}.get(ai, "")
        models = sorted({"", *own, *(m for r in rows for f in r["families"] for m in f["models"])})
        auto = await run_in_threadpool(node.combos.auto_resources, app, models) if app else {}
        return {"channels": rows, "auto": auto}

    @router.post("/chat/{ai}/runs")
    async def chat_start(ai: str, payload: ChatRunRequest):
        try:
            if not payload.prompt.strip() and not payload.attachments:
                raise ChatError("消息不能为空")
            if node.outbox.holding():
                raise ChatError("灵网正在更新，重启后（几分钟内）再发")
            run = backend(ai).start_run(payload.prompt, payload.session_id, payload.permission_mode,
                                        [a.model_dump() for a in payload.attachments], payload.model, payload.effort,
                                        payload.cwd, payload.resource, payload.embedded)
        except ChatError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        return run.summary()

    @router.get("/chat/{ai}/runs/{run_id}/events")
    async def chat_events(ai: str, run_id: str, request: Request, after: int = Query(default=0, ge=0)):
        run = get_run(ai, run_id)

        async def stream():
            cursor = after
            while not await request.is_disconnected():
                await run.wait(cursor, timeout=15)
                if len(run.events) <= cursor:
                    if run.done:
                        return
                    yield ": ping\n\n"
                    continue
                for event in run.events[cursor:]:
                    yield f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"
                cursor = len(run.events)
                if run.done:
                    return

        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    @router.post("/chat/{ai}/runs/{run_id}/messages")
    async def chat_steer(ai: str, run_id: str, payload: ChatSteerRequest):
        """运行中追加消息：ok=false 表示这一轮不支持追加或已在收尾，页面等它结束后作为新一轮发出。"""
        if not payload.prompt.strip() and not payload.attachments:
            raise HTTPException(status.HTTP_409_CONFLICT, "消息不能为空")
        get_run(ai, run_id)
        try:
            ok = await backend(ai).steer_run(run_id, payload.prompt, [a.model_dump() for a in payload.attachments])
        except ChatError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        return {"ok": ok}

    @router.post("/chat/{ai}/runs/{run_id}/interrupt")
    async def chat_interrupt(ai: str, run_id: str):
        """手动停止：这个会话排着的消息暂停，点「继续」才往下发。"""
        run = get_run(ai, run_id)
        if run.session_id:
            await run_in_threadpool(outbox.pause, ai, run.session_id, True)
        await run.interrupt()
        return {"ok": True}

    @router.post("/chat/{ai}/runs/{run_id}/permissions/{request_id}")
    def chat_permission(ai: str, run_id: str, request_id: str, payload: PermissionAnswer):
        try:
            get_run(ai, run_id).answer(request_id, payload.model_dump())
        except LookupError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
        return {"ok": True}

    return router
