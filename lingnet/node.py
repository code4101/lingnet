"""灵网节点：本机 AI 主体在网络里的化身。接待其他设备、执行轮次、联系对端都经过它。"""

from __future__ import annotations

import hmac
import logging
import json
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from lingnet.auth import FailureLimiter
from lingnet.combos import for_node
from lingnet.control import Control
from lingnet.config import ConfigStore, normalize_url, parse_connection
from lingnet.errors import LingnetError
from lingnet.host import Host
from lingnet.feedback import Feedback
from lingnet.memories import Memories
from lingnet.messaging import Messenger
from lingnet.peers import PeerClient, check_peer
from lingnet.platform import Cancelled, Platform, current_platform
from lingnet.roles import ROLES, get_role
from lingnet.runtime import RUNTIMES, RunRequest, Runtime, create_runtime
from lingnet.runtime.base import Steering
from lingnet.skills import Skills
from lingnet.store import Store, owner_alive
from lingnet.sessions import Sessions
from lingnet.terminals import Terminals
from lingnet.outbox import Outbox

log = logging.getLogger(__name__)

PROTOCOL_VERSION = "v1"
LINGNET_VERSION = "0.1"
REQUEST_TYPES = ("ask", "diagnose", "delegate", "repair")
REPORT_LIST_FIELDS = ("findings", "actions_taken", "not_verified", "suggested_next_steps")
#: 调用链上限：A→B→C→D 之后不再提供联系其他设备的工具，并拒绝更深的请求，防止互相回调成环。
MAX_HOPS = 3
TRACE_KEY = "_lingnet"
CANCELLED = "已被请求方取消"
# 请求方给的幂等键：同一 request_id 只建一轮，网络断开后重发不会重复执行
REQUEST_ID_KEY = "request_id"
# 灵网重启时进行中的轮次自动续跑的次数（记在 context 里），超过才落成失败
RESUMES_KEY = "_lingnet_resumes"
MAX_RESUMES = 3
#: AI 会话每步平均背的上下文超过这么多 token，下一轮就换新会话接续（附最近几轮摘录和旧会话 id）。
#: 不换的话同一话题连着聊几十轮，每一步都背几十万上下文，费用大头都在这里。
ROTATE_CONTEXT = 200_000
HANDOFF_TURNS = 3
HANDOFF_CHARS = 1500
INTERRUPTED = "灵网服务重启，本轮执行中断，请重新发送（同一会话可接续上下文）"
#: native_reply：回复是对方 AI 的原话（不再要求 JSON 报告）；long_poll：GET /turns/{id}?wait= 结束即返回。
#: exec_jobs：POST /exec background=true 后台跑命令，GET /exec/{job_id}?wait= 取结果。
#: steer：追加轮次带 steer=true 时，并入本会话正在执行的一轮（执行中插话）。
CAPABILITIES = ("turns", "cancel", "messages", "files", "speedtest", "runtime_selection", "native_reply", "long_poll",
                "exec_jobs", "steer")
REQUEST_LABELS = {"diagnose": "排查", "delegate": "委托修改", "repair": "修复"}


def _session_cwds() -> list[str]:
    """本机运行过的 Claude Code 会话所在目录，直接读它的登记文件（不问终端，技能、记忆页用来找项目）。"""
    cwds = []
    for file in (Path.home() / ".claude" / "sessions").glob("*.json"):
        try:
            cwd = json.loads(file.read_text("utf-8")).get("cwd")
        except (OSError, ValueError, AttributeError):
            continue
        if cwd and cwd not in cwds:
            cwds.append(cwd)
    return cwds


def new_trace(origin: str) -> dict[str, Any]:
    return {"trace_id": uuid.uuid4().hex, "hops": 0, "origin": origin}


class Node:
    def __init__(self, host: Host, platform: Platform | None = None):
        self.host = host
        self.platform = platform or current_platform()
        self.dir = Path(host.lingnet_dir())
        self.dir.mkdir(parents=True, exist_ok=True)
        self.config_store = ConfigStore(self.dir, host.node_defaults(), node_id=host.node_id())
        self.store = Store(self.dir / "lingnet.db")
        self._session_locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()
        #: 未结束轮次的取消信号；排队等会话锁的轮次也能取消。
        self._cancels: dict[str, threading.Event] = {}
        #: 执行中插话：会话 → (正在跑的轮次, 插话通道)；正在跑的轮次 → 并入它的轮次
        self._steering: dict[str, tuple[str, Steering]] = {}
        self._merged: dict[str, list[str]] = {}
        self._steer_lock = threading.Lock()
        #: 节点接口的认证失败限流（暴力猜令牌）。
        self.limiter = FailureLimiter()
        self.messenger = Messenger(self.store, self.config_store, self.dir, identity=self.requester,
                                   notify=self._notify_message)
        self.control = Control(self.config_store, self.platform, self.dir)
        self.terminals = Terminals(store=self.store)
        self.outbox = Outbox(self.store, self.terminals)
        # 本机对话（Claude Code、Codex……）与「会话」分组汇总
        from lingnet.chat import create_chats
        self.chats = create_chats(self)
        self.outbox.chats = self.chats
        self.sessions = Sessions(self.terminals, self.chats, self.store)
        projects = lambda: [self.config()["cwd"], *_session_cwds()]
        self.skills = Skills(projects=projects)
        self.combos = for_node(self.dir, self.platform, host, self.config_store)
        from lingnet.planner import Planner
        self.planner = Planner(self)  # AI 排程：分析排队的消息，重排顺序、挑能并行的另开会话
        self.combos.app_harness["peer"] = lambda: self.config()["runtime"]
        self.combos.app_defaults["peer"] = lambda: self.config()["model"] or (
            self.chats[self.config()["runtime"]].default_model() if self.config()["runtime"] in self.chats else "")
        self.combos.app_defaults |= {app: self.chats[chat].default_model
                                     for app, chat in (("session-cc", "claude-code"), ("session-cx", "codex"), ("codesync", "claude-code")) if chat in self.chats}
        self.memories = Memories(projects=projects)
        self.feedback = Feedback(self.dir / "feedback.db", claude_dir=self.terminals.claude_dir)
        self.outbox.after_tick = self._bind_queued_comments
        self.outbox.gate = self.planner.auto_gate

    # ---------- 配置与身份 ----------

    def config(self) -> dict[str, Any]:
        return self.config_store.node()

    def runtime(self, config: dict[str, Any] | None = None) -> Runtime:
        return create_runtime((config or self.config())["runtime"], self.platform)

    def _validate(self, key: str, value: Any) -> Any:
        if key == "runtime" and value not in RUNTIMES:
            raise LingnetError(f"未知运行时：{value}")
        if key == "role" and value not in ROLES:
            raise LingnetError(f"未知角色：{value}")
        if key == "permission_mode" and value not in self.runtime().permission_modes:
            raise LingnetError(f"不支持的权限模式：{value}")
        if key == "cwd" and not Path(str(value)).expanduser().is_dir():
            raise LingnetError(f"工作目录不存在：{value}")
        if key == "inbox_dir":
            try:
                Path(str(value)).expanduser().mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise LingnetError(f"收件目录不可用：{exc}") from exc
        if key == "public_url":
            return normalize_url(value) if str(value).strip() else ""
        if key == "chat_retry_max":
            return max(0, min(int(value), 20))
        if key == "timeout_seconds":  # 连续无输出多久判卡死，不是总时长
            return max(60, min(int(value), 7200))
        return value

    def save_config(self, changes: dict[str, Any]) -> dict[str, Any]:
        return self.config_store.save_node(changes, validate=self._validate)

    def check_token(self, token: str | None) -> bool:
        if not token:
            return False
        return hmac.compare_digest(token.encode(), self.config()["token"].encode()) or bool(self.host.verify_peer_token(token))

    def endpoint(self, config: dict[str, Any] | None = None, prefix: str = "/api/lingnet") -> str:
        public_url = (config or self.config())["public_url"]
        return f"{public_url}{prefix}" if public_url else ""

    def connection_string(self, config: dict[str, Any] | None = None) -> str:
        config = config or self.config()
        endpoint = self.endpoint(config)
        return f"{endpoint}#{config['token']}" if endpoint else ""

    def display_name(self, config: dict[str, Any] | None = None) -> str:
        config = config or self.config()
        return config["display_name"] or f"{self.host.name}@{self.platform.describe()['hostname']}"

    def public_config(self, config: dict[str, Any] | None = None) -> dict[str, Any]:
        """对其他设备公开的配置（device-agent v1 的 GET /config 字段）。"""
        config = config or self.config()
        return {"enabled": config["enabled"], "display_name": self.display_name(config),
                "device_role": config["device_role"], "local_context": config["local_context"],
                "responsibilities": config["responsibilities"], "default_provider": config["runtime"],
                "default_model": config["model"]}

    def manifest(self) -> dict[str, Any]:
        config = self.config()
        runtime = self.runtime(config).describe()
        status = "disabled" if not config["enabled"] else "available" if runtime["available"] else "degraded"
        platform = self.platform.describe()
        return {
            "device_id": config["node_id"],
            "hostname": platform["hostname"],
            **self.public_config(config),
            "configured_provider": config["runtime"],
            "configured_model": config["model"],
            "status": status,
            "ai_provider": {"id": runtime["id"], "available": runtime["available"]},
            "agent": {"name": "LingNet", "module": "lingnet", "version": PROTOCOL_VERSION, "implementation": "lingnet"},
            #: 对端据此判断能用哪些功能（旧版本没有这个字段）。
            "capabilities": list(CAPABILITIES),
            "runtimes": [create_runtime(key, self.platform).describe() for key in RUNTIMES],
            "lingnet": {"version": LINGNET_VERSION, "node_id": config["node_id"], "host": self.host.name,
                        "role": config["role"], "platform": platform, "max_hops": MAX_HOPS},
        }

    # ---------- 对端 ----------

    def peer_client(self, peer: dict[str, Any], timeout: float = 30) -> PeerClient:
        return PeerClient(peer["url"], peer["token"], timeout=timeout)

    def export_config(self) -> dict[str, Any]:
        """复制本机配置：本机身份、地址与令牌打成 JSON，对方“导入配置”后即可联系本机。"""
        config = self.config()
        if not config["public_url"]:
            raise LingnetError("先在“地址”里填写本机的对外地址，对方才能连上")
        return {"lingnet": 1, "node_id": config["node_id"], "name": self.display_name(config), "host": self.host.name,
                "url": self.endpoint(config), "token": config["token"]}

    def import_config(self, data: Any) -> dict[str, Any]:
        """导入对方的配置 JSON（也接受连接串 地址#令牌），新增或更新对端并检查连通。"""
        config = data
        if isinstance(config, str):
            try:
                config = json.loads(config.strip())
            except json.JSONDecodeError:
                url, token = parse_connection(data)
                config = {"url": url, "token": token}
        if not isinstance(config, dict) or not config.get("url") or not config.get("token"):
            raise LingnetError("不是灵网配置：需要包含 url 与 token 的 JSON，或 地址#令牌")
        if config.get("node_id") and config["node_id"] == self.config()["node_id"]:
            raise LingnetError("这是本机自己的配置，请到另一台设备上导入")
        peer = self.config_store.upsert_peer(url=str(config["url"]), token=str(config["token"]),
                                             name=str(config.get("name") or ""), node_id=str(config.get("node_id") or ""))
        return self.check_peer(peer["id"])

    def add_peer(self, *, connection: str = "", url: str = "", token: str = "", name: str = "",
                 notes: str = "") -> dict[str, Any]:
        if connection.strip():
            url, token = parse_connection(connection)
        peer = self.config_store.add_peer(url=url, token=token, name=name, notes=notes)
        return self.check_peer(peer["id"])

    def check_peer(self, peer_id: str) -> dict[str, Any]:
        return check_peer(self.config_store, peer_id)

    def new_trace(self) -> dict[str, Any]:
        """本机发起的新调用链（人在本机对话或配置页里发起）。"""
        return new_trace(self.config()["node_id"])

    def requester(self, kind: str = "device", display_name: str = "") -> dict[str, Any]:
        config = self.config()
        return {"kind": kind, "id": config["node_id"], "display_name": display_name or self.display_name(config)}

    def send_to_peer(self, peer_key: str, *, instruction: str, request_type: str = "ask",
                     session_id: str | None = None, title: str | None = None, requester: dict[str, Any] | None = None,
                     trace: dict[str, Any] | None = None, runtime: str | None = None,
                     model: str | None = None) -> dict[str, Any]:
        peer = self.config_store.peer(peer_key)
        trace = trace or self.new_trace()
        body = {"requester": requester or self.requester(), "request_type": request_type, "instruction": instruction,
                "context": {TRACE_KEY: {**trace, "hops": int(trace.get("hops") or 0) + 1}}}
        if title and not session_id:
            body["title"] = title
        body.update({k: v for k, v in {"runtime": runtime, "model": model}.items() if v is not None})
        return self.peer_client(peer).send(body, session_id)

    # ---------- 接待：会话与轮次 ----------

    def _ensure_enabled(self) -> None:
        if not self.config()["enabled"]:
            raise LingnetError("本节点未开启接待")

    @staticmethod
    def _normalize_requester(value: Any) -> dict[str, Any]:
        raw = value if isinstance(value, dict) else {}
        kind = raw.get("kind") if raw.get("kind") in ("device", "user", "system") else "device"
        return {"kind": kind, "id": str(raw.get("id") or ""), "display_name": str(raw.get("display_name") or ""),
                "session": str(raw.get("session") or "")}

    @staticmethod
    def _check_trace(context: dict[str, Any]) -> None:
        trace = context.get(TRACE_KEY)
        if isinstance(trace, dict) and int(trace.get("hops") or 0) > MAX_HOPS:
            raise LingnetError(f"调用链超过 {MAX_HOPS} 跳，已拒绝（trace {trace.get('trace_id')}）")

    def create_session(self, *, requester: Any, request_type: str, instruction: str,
                       context: dict[str, Any] | None = None, title: str | None = None,
                       runtime: str | None = None, model: str | None = None) -> dict[str, Any]:
        self._ensure_enabled()
        if existing := self._existing_turn(context):
            return self.serialize_session(self.store.get_session(existing["session_id"]), [existing])
        requester = self._normalize_requester(requester)
        self._check_trace(context or {})
        selection = self.resolve_execution(runtime, model)
        first_line = instruction.strip().splitlines()[0] if instruction.strip() else "灵网请求"
        session = self.store.create_session(peer_node_id=requester["id"], peer_name=requester["display_name"],
                                            requester_kind=requester["kind"], peer_ref=requester["session"],
                                            title=(title or "").strip() or first_line[:60])
        turn = self._create_turn(session, requester, request_type, instruction, context, **selection)
        return self.serialize_session(self.store.get_session(session["id"]), [turn])

    def append_turn(self, session_id: str, *, requester: Any, request_type: str, instruction: str,
                    context: dict[str, Any] | None = None, runtime: str | None = None,
                    model: str | None = None, steer: bool = False) -> dict[str, Any]:
        """steer：本会话正有一轮在跑（且运行时支持）时，把这条直接并入那一轮，不排队。"""
        self._ensure_enabled()
        session = self.store.get_session(session_id)
        if session is None:
            raise LookupError("会话不存在")
        if existing := self._existing_turn(context):
            return self.serialize_turn(existing)
        self._check_trace(context or {})
        requester = self._normalize_requester(requester)
        if requester["session"] and requester["session"] != session.get("peer_ref"):
            self.store.update_session(session_id, peer_ref=requester["session"])
        if steer and (merged := self._steer(session, requester, request_type, instruction, context)):
            return self.serialize_turn(merged)
        return self.serialize_turn(self._create_turn(session, requester, request_type, instruction, context,
                                                     **self.resolve_execution(runtime, model)))

    def _steer(self, session: dict[str, Any], requester: dict[str, Any], request_type: str, instruction: str,
               context: dict[str, Any] | None) -> dict[str, Any] | None:
        """写进正在跑的那一轮的输入；这条轮次记录随那一轮一起结束、拿同一份回复。没有在跑的就返回 None。"""
        if not instruction.strip():
            raise LingnetError("instruction 不能为空")
        who = requester.get("display_name") or requester.get("id") or "其他设备"
        label = REQUEST_LABELS.get(request_type)
        text = f"{who}{'（' + label + '）' if label else ''}补充（并入正在做的这一轮）：\n\n{instruction}"
        with self._steer_lock:
            running = self._steering.get(session["id"])
            if running is None or not running[1].offer(text):
                return None
            main = self.store.get_turn(running[0])
            turn = self.store.create_turn(session_id=session["id"], requester=requester, instruction=instruction,
                                          request_type=request_type if request_type in REQUEST_TYPES else "ask",
                                          context={**(context or {}), "merged_into": running[0]},
                                          runtime=main["runtime"], model=main["model"])
            now = time.time()
            self.store.update_turn(turn["id"], status="running", stage="running", started_at=now, heartbeat_at=now,
                                   stage_label="已并入正在执行的一轮")
            self._merged.setdefault(running[0], []).append(turn["id"])
            # 锁内读：出锁后那一轮可能马上结束、把这条一并结掉，返回的应是「已并入」时的状态
            return self.store.get_turn(turn["id"])

    def _existing_turn(self, context: dict[str, Any] | None) -> dict[str, Any] | None:
        request_id = (context or {}).get(REQUEST_ID_KEY)
        return self.store.turn_by_request_id(str(request_id)) if request_id else None

    def resolve_execution(self, runtime: str | None = None, model: str | None = None) -> dict[str, str]:
        """A request overrides node defaults without changing configuration or permissions.

        A model default belongs to its runtime. Selecting another runtime without
        a model uses that runtime's own default, never the other provider's model.
        Persist this choice before queueing so later default changes cannot reroute it.
        """
        config = self.config()
        selected = config["runtime"] if runtime is None else runtime
        self._validate("runtime", selected)
        engine = create_runtime(selected, self.platform)
        if config["permission_mode"] not in engine.permission_modes:
            raise LingnetError(f"运行时 {selected} 不支持节点权限模式 {config['permission_mode']}")
        return {"runtime": selected, "model": model if model is not None else
                (config["model"] if selected == config["runtime"] else "")}

    def _create_turn(self, session: dict[str, Any], requester: dict[str, Any], request_type: str, instruction: str,
                     context: dict[str, Any] | None, *, runtime: str, model: str) -> dict[str, Any]:
        if not instruction.strip():
            raise LingnetError("instruction 不能为空")
        turn = self.store.create_turn(session_id=session["id"], requester=requester, instruction=instruction,
                                      request_type=request_type if request_type in REQUEST_TYPES else "ask",
                                      context=context or {}, runtime=runtime, model=model)
        self.store.update_session(session["id"], status="pending", last_turn_id=turn["id"])
        self._cancels[turn["id"]] = threading.Event()
        self.start_turn(turn["id"])
        return self.store.get_turn(turn["id"])

    def start_turn(self, turn_id: str) -> None:
        threading.Thread(target=self.run_turn, args=(turn_id,), name=f"lingnet-{turn_id[:8]}", daemon=True).start()

    def cancel_turn(self, turn_id: str) -> dict[str, Any]:
        """强制打断一轮：结束运行中的 AI 进程树，排队中的直接作废；已结束的原样返回。"""
        turn = self.store.get_turn(turn_id)
        if turn is None:
            raise LookupError("轮次不存在")
        if turn["status"] in ("pending", "running"):
            cancel = self._cancels.get(turn_id)
            if cancel is None:  # 没有执行线程认领（异常残留），直接落成取消
                self._finish(turn, failed=True, report=failed_report(CANCELLED), stage_label="已取消")
            else:
                self.store.mark_turn_stopping(turn_id)
                cancel.set()
        return self.get_turn(turn_id)

    def list_sessions(self, limit: int = 30) -> list[dict[str, Any]]:
        return [self.serialize_session(item) for item in self.store.list_sessions(limit)]

    def session_detail(self, session_id: str) -> dict[str, Any]:
        session = self.store.get_session(session_id)
        if session is None:
            raise LookupError("会话不存在")
        return self.serialize_session(session, self.store.list_turns(session_id))

    def get_turn(self, turn_id: str) -> dict[str, Any]:
        turn = self.store.get_turn(turn_id)
        if turn is None:
            raise LookupError("轮次不存在")
        return self.serialize_turn(turn)

    def serialize_session(self, item: dict[str, Any], turns: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        payload = {"id": item["id"], "local_device_id": self.config()["node_id"], "peer_device_id": item["peer_node_id"],
                   "peer_name": item["peer_name"], "peer_ref": item.get("peer_ref") or "",
                   "requester_kind": item["requester_kind"], "title": item["title"],
                   "status": item["status"], "last_turn_id": item["last_turn_id"],
                   "created_at": item["created_at"], "updated_at": item["updated_at"]}
        if turns is not None:
            payload["turns"] = [self.serialize_turn(turn) for turn in turns]
        return payload

    @staticmethod
    def serialize_turn(turn: dict[str, Any]) -> dict[str, Any]:
        keys = ("id", "session_id", "requester", "request_type", "instruction", "context", "status", "stage",
                "stage_label", "heartbeat_at", "result_report", "error_message", "created_at", "started_at",
                "finished_at", "updated_at", "runtime", "model")
        return {"role": "requester", "queue_task_id": None, **{key: turn[key] for key in keys}}

    def reconcile(self) -> int:
        """轮次和传输都在进程内线程执行，灵网重启后未完成的不会自己继续：启动时把轮次重新排队续跑
        （提示词里说明被中断过，先查已做的再接着做），续跑超过 MAX_RESUMES 次或本节点已关闭接待才落成失败；传输标记失败。

        只收尾执行者已不在的轮次：同一数据目录可能还有活着的灵网（例如脚本或测试导入了宿主应用），
        它手里的轮次不能抢；认领是原子的，多个进程同时启动也只有一个续跑。"""
        self._resume_chats(self.store.clear_dead_chat_runs())
        turns = [turn for turn in self.store.unfinished_turns() if self._orphaned(turn)]
        enabled = self.config()["enabled"]
        for turn in sorted(turns, key=lambda t: t["created_at"]):
            resumes = int(turn["context"].get(RESUMES_KEY) or 0)
            if not enabled or resumes >= MAX_RESUMES:
                if self.store.claim_turn(turn["id"], turn["owner"]):
                    self._finish(turn, failed=True, report=failed_report(INTERRUPTED))
                continue
            if not self.store.claim_turn(turn["id"], turn["owner"], status="pending", stage="pending", started_at=None,
                                         stage_label=f"灵网重启后自动续跑（第 {resumes + 1} 次）",
                                         context={**turn["context"], RESUMES_KEY: resumes + 1}):
                continue
            self.store.update_session(turn["session_id"], status="pending")
            self._cancels[turn["id"]] = threading.Event()
            self.start_turn(turn["id"])
        return len(turns) + self.messenger.reconcile()

    def _bind_queued_comments(self) -> None:
        """排队消息上写的评论：消息发出、进了会话记录后，正式存成那条提问的评论。"""
        self.feedback.bind_queued({row["id"]: row for row in self.store.list_outbox()})

    def _resume_chats(self, interrupted: list[dict[str, Any]]) -> None:
        """本机对话（网页会话的 CC / Codex）被重启打断的轮次：给那个会话排一条续跑消息，由发件箱照原设置开一轮。
        会话里已有排队的消息就不加（它们会接着推进）；同一会话连续续跑 CHAT_RESUME_MAX 次还被打断就不再续。"""
        from lingnet.chat.base import CHAT_RESUME_MAX, resume_prompt
        done: set[tuple[str, str]] = set()
        for run in sorted(interrupted, key=lambda r: r["started_at"], reverse=True):
            key = (run["ai"], run["session_id"])
            if not run["session_id"] or key in done or run["ai"] not in self.chats:
                continue
            done.add(key)
            options = {k: v for k, v in run["options"].items() if k in ("permission_mode", "model", "effort", "cwd", "resource") and v}
            attempt = int(run["options"].get("resumes") or 0) + 1
            if attempt > CHAT_RESUME_MAX or any(row["state"] == "pending" for row in self.store.list_outbox(*key)):
                continue
            try:
                self.outbox.add(run["ai"], run["session_id"], "chat", resume_prompt(run["started_at"], attempt), [], options)
            except Exception:  # noqa: BLE001 - 续不了只是少一次自动续跑，不挡启动
                log.exception("排重启续跑消息失败")

    def _orphaned(self, turn: dict[str, Any]) -> bool:
        """执行者已不在：别的进程已退出，或就是本实例但没有线程在跑它。"""
        owner = turn.get("owner") or ""
        if owner == self.store.owner:
            return turn["id"] not in self._cancels
        return not owner_alive(owner)

    def running_turns(self) -> int:
        return len(self.store.unfinished_turns())

    # ---------- 执行 ----------

    def _session_lock(self, session_id: str) -> threading.Lock:
        with self._locks_guard:
            return self._session_locks.setdefault(session_id, threading.Lock())

    def _finish(self, turn: dict[str, Any], *, failed: bool, report: dict[str, Any], stage_label: str = "") -> None:
        now = time.time()
        status = "failed" if failed else "completed"
        self.store.update_turn(turn["id"], status=status, stage=status, result_report=report,
                               stage_label=stage_label or ("执行失败" if failed else "已完成"),
                               error_message=report["summary"] if failed else None,
                               heartbeat_at=now, finished_at=now)
        self.store.update_session(turn["session_id"], status=status, last_turn_id=turn["id"])

    def run_turn(self, turn_id: str) -> dict[str, Any]:
        turn = self.store.get_turn(turn_id)
        if turn is None:
            raise LookupError("轮次不存在")
        # 同一会话的轮次串行，保证运行时会话按顺序接续。
        cancel = self._cancels.setdefault(turn_id, threading.Event())
        with self._session_lock(turn["session_id"]):
            session = self.store.get_session(turn["session_id"])
            try:
                if cancel.is_set():
                    raise Cancelled(CANCELLED)
                config = self.config()
                if not config["enabled"]:
                    raise LingnetError("本节点未开启接待")
                # Legacy queued records have no selection; only those resolve at execution.
                selection = ({"runtime": turn["runtime"], "model": turn["model"]}
                             if turn.get("runtime") else self.resolve_execution())
                runtime = create_runtime(selection["runtime"], self.platform)
                if config["permission_mode"] not in runtime.permission_modes:
                    raise LingnetError(f"运行时 {runtime.id} 不支持节点权限模式 {config['permission_mode']}")
                threads = session.get("runtime_threads") or {}
                resume = threads.get(runtime.id)
                handoff = ""
                if resume and (size := self._context_size(session["id"], turn_id)) > ROTATE_CONTEXT:
                    handoff = self._handoff(session["id"], turn_id, resume, size)
                    resume = None
                steering = Steering() if runtime.steerable else None
                if steering:
                    with self._steer_lock:
                        self._steering[session["id"]] = (turn_id, steering)
                now = time.time()
                self.store.update_turn(turn_id, status="running", stage="calling_ai", started_at=now, heartbeat_at=now,
                                       stage_label=f"{runtime.label} 处理中")
                trace = turn["context"].get(TRACE_KEY)
                # 渠道按 AI 搭配「应用」里的「别的设备的请求」；请求没指定模型就用那里的模型
                channel = self.combos.session_channel("peer", selection["model"], runtime.id)
                result = runtime.run(RunRequest(
                    prompt=self.build_prompt(session, turn, resumed=bool(resume), handoff=handoff),
                    system_prompt=self.build_system_prompt(config),
                    cwd=Path(config["cwd"]).expanduser(),
                    idle_timeout=float(config["timeout_seconds"]),
                    resume=resume,
                    permission_mode=config["permission_mode"],
                    model=(channel or {}).get("model") or selection["model"],
                    channel=channel,
                    mcp_servers=self.mcp_servers(trace if isinstance(trace, dict) else self.new_trace()),
                    cancel=cancel,
                    progress=self._progress_reporter(turn_id, runtime.label),
                    steering=steering,
                ))
                if result.thread_id:
                    threads[runtime.id] = result.thread_id
                    self.store.update_session(session["id"], runtime_thread_id=result.thread_id,
                                              runtime_threads=threads)
                self._finish(turn, failed=False, report=reply_report(result.text, result.usage))
            except Cancelled:
                self._finish(turn, failed=True, report=failed_report(CANCELLED), stage_label="已取消")
            except Exception as exc:  # noqa: BLE001  任何失败都要落成可查询的失败报告
                # 卡住、超时时带上最后在做的一步，请求方才知道卡在哪
                doing = (self.store.get_turn(turn_id) or {}).get("stage_label") or ""
                doing = doing if " · " in doing else ""
                self._finish(turn, failed=True, report=failed_report(f"{exc}（最后在做：{doing}）" if doing else str(exc)))
            finally:
                self._cancels.pop(turn_id, None)
                self._settle_merged(session["id"], turn_id)
        finished = self.get_turn(turn_id)
        self._notify(finished)
        return finished

    def _context_size(self, session_id: str, turn_id: str) -> float:
        """会话上一轮每一步平均背的上下文（token），取自运行时报告的用量；没有用量记 0。"""
        for turn in reversed(self.store.list_turns(session_id)):
            usage = (turn.get("result_report") or {}).get("usage") if turn["id"] != turn_id else None
            if usage:
                total = sum(usage.get(key) or 0 for key in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
                return total / max(1, usage.get("num_turns") or 1)
        return 0

    def _handoff(self, session_id: str, turn_id: str, old_thread: str, size: float) -> str:
        """上下文太长换新 AI 会话时的交接：最近几轮的原话和回复摘录，更早的细节去旧会话记录里查。"""
        done = [t for t in self.store.list_turns(session_id) if t["id"] != turn_id and t["status"] == "completed"]
        cut = lambda text, n: text if len(text) <= n else text[:n] + "…"
        parts = [f"【请求】{cut(t['instruction'], HANDOFF_CHARS)}\n【回复】{cut((t.get('result_report') or {}).get('final_message') or '', HANDOFF_CHARS)}"
                 for t in done[-HANDOFF_TURNS:]]
        return (f"（这个会话之前的上下文已经很长（每步约 {size / 10000:.0f} 万 token），这一轮换了新的 AI 会话接着做。"
                f"下面是最近几轮的摘录；更早的细节需要时去查旧会话的记录（运行时会话 id：{old_thread}），不要从头重做。）\n\n"
                + "\n\n".join(parts))

    def _settle_merged(self, session_id: str, turn_id: str) -> None:
        """这一轮结束：关掉插话通道，并入它的轮次照它的结果一起结束。"""
        with self._steer_lock:
            if self._steering.get(session_id, ("",))[0] == turn_id:
                self._steering.pop(session_id)[1].close()
            merged = self._merged.pop(turn_id, [])
        main = self.store.get_turn(turn_id)
        for merged_id in merged:
            self.store.update_turn(merged_id, status=main["status"], stage=main["status"], result_report=main["result_report"],
                                   error_message=main["error_message"], stage_label=f"随并入的一轮{main['stage_label']}",
                                   heartbeat_at=main["finished_at"], finished_at=main["finished_at"])

    def _progress_reporter(self, turn_id: str, label: str):
        """AI 每做一步就刷新心跳和“正在做什么”；同一句话 10 秒内不重复写库。"""
        last = {"text": "", "at": 0.0}

        def report(text: str) -> None:
            now = time.time()
            if text == last["text"] and now - last["at"] < 10:
                return
            last.update(text=text, at=now)
            self.store.update_turn(turn_id, heartbeat_at=now, stage_label=f"{label} · {text}"[:200])

        return report

    def _notify(self, turn: dict[str, Any]) -> None:
        requester = turn["requester"] or {}
        if requester.get("kind") != "device" or not self.config()["notify"]:
            return
        report = turn["result_report"] or {}
        self.platform.notify(f"灵网 · {requester.get('display_name') or requester.get('id') or '其他设备'}",
                             report.get("summary") or turn["instruction"][:100])

    def _notify_message(self, title: str, body: str) -> None:
        if self.config()["notify"]:
            self.platform.notify(title, body)

    def mcp_servers(self, trace: dict[str, Any]) -> dict[str, Any]:
        """给运行时的灵网工具（联系其他设备）；调用链到上限后不再提供。"""
        if int(trace.get("hops") or 0) >= MAX_HOPS:
            return {}
        return {"lingnet": {"command": sys.executable, "args": ["-m", "lingnet.mcp", "--data-dir", str(self.dir)],
                            "env": {"LINGNET_TRACE": json.dumps(trace)}}}

    def build_system_prompt(self, config: dict[str, Any]) -> str:
        role = get_role(config["role"])
        platform = self.platform.describe()
        return "\n".join([
            role.duty,
            "你所在的「灵网」是用户本人各台设备上的 AI 主体组成的协作网络：人与主体、主体与主体、设备与设备之间直接协同。",
            f"- 本节点：{self.display_name(config)}（{config['node_id']}），角色：{role.label}，宿主：{self.host.name}",
            f"- 平台：{platform['os']} {platform['release']} {platform['arch']}，主机名 {platform['hostname']}",
            f"- 设备职责：{config['device_role'] or '未配置'}",
            f"- 本机上下文：{config['local_context'] or '未配置'}",
            f"- 负责事项：{config['responsibilities'] or '未配置'}",
            *([f"- 补充说明：{config['role_notes']}"] if config["role_notes"] else []),
            "",
            "约定：",
            "1. 收到的消息是其他设备的主体（或人）原话；同一会话的后续消息接着本会话上下文发来，不用重新摸底已经做过的事。",
            "2. 基于本机真实状态处理，不要假装执行过未执行的检查；没核实的、被权限拒绝的，在回复里如实说明。",
            "3. 需要其他设备的信息或协助时，用 lingnet 工具（list_peers / ask_peer / get_turn / cancel_turn）直接联系对方，不要让请求方转述；"
            "不要把请求原样转回来源设备。文件要在设备间搬运时用 send_file / fetch_file，不要把文件内容塞进消息。",
            "4. 不原文返回密钥、令牌、密码、Cookie，必要时脱敏。",
            "Windows 后台命令必须隐藏窗口：Python subprocess 使用 CREATE_NO_WINDOW，PowerShell Start-Process 使用 -WindowStyle Hidden。"
            "不要用 Win32_Process.Create/WMI 启动后台脚本（默认会弹出控制台）；已有任务无需为隐藏窗口而重跑。",
            "5. 最后一条回复会原样交给对方：直接写结论、依据和对方要的东西，不套固定格式；对方指定了格式就照对方的。",
        ])

    @staticmethod
    def build_prompt(session: dict[str, Any], turn: dict[str, Any], *, resumed: bool, handoff: str = "") -> str:
        """对方的原话直接作为用户消息；只在首轮加一行来源，续跑时说明被打断过。"""
        context = {k: v for k, v in (turn["context"] or {}).items() if k not in (TRACE_KEY, RESUMES_KEY, REQUEST_ID_KEY)}
        requester = turn["requester"] or {}
        who = requester.get("display_name") or requester.get("id") or "其他设备"
        label = REQUEST_LABELS.get(turn["request_type"])
        lead = f"{who}{'（' + label + '）' if label else ''}："
        if not resumed:
            lead = f"灵网会话 {session['id']}，来自 {lead}"
        if (turn["context"] or {}).get(RESUMES_KEY):
            lead = ("（这一轮执行到一半时灵网服务重启被中断，现在自动续跑：先检查上次已经做过的改动、产物和登记，"
                    f"已完成的不要重复做，接着把剩下的做完。）\n{lead}")
        if handoff:
            lead = f"{handoff}\n\n——— 本轮 ———\n{lead}"
        extra = f"\n\n附带上下文：{json.dumps(context, ensure_ascii=False)}" if context else ""
        return f"{lead}\n\n{turn['instruction']}{extra}"


def failed_report(message: str) -> dict[str, Any]:
    return {"status": "failed", "summary": message, **{key: [] for key in REPORT_LIST_FIELDS},
            "final_message": f"执行失败：{message}"}


def reply_report(text: str, usage: dict[str, Any] | None = None) -> dict[str, Any]:
    """对方 AI 的最后一条回复原样作为 final_message；summary 取首行给列表和通知用。
    对方按旧约定回了结构化报告（含 final_message/summary 的 JSON 对象）时照旧解析。"""
    text = text.strip()
    legacy = _json_object(text)
    if isinstance(legacy, dict) and ("final_message" in legacy or "summary" in legacy):
        report = parse_report(text)
    else:
        if isinstance(legacy, dict) and text.startswith("```"):  # 要求 JSON 的请求方直接 json.loads，去掉代码块
            text = json.dumps(legacy, ensure_ascii=False)
        report = {"status": "completed", "summary": first_line(text), "final_message": text}
    if usage:
        report["usage"] = usage
    return report


def first_line(text: str, limit: int = 120) -> str:
    for line in text.splitlines():
        line = line.strip().lstrip("#>*-• ").strip()
        if line:
            return line if len(line) <= limit else line[:limit - 1] + "…"
    return "（没有回复文字）"


def _json_object(text: str) -> Any:
    fenced = re.fullmatch(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    try:
        return json.loads(fenced.group(1) if fenced else text) if text.startswith(("{", "```")) else None
    except json.JSONDecodeError:
        return None


def as_text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def parse_report(content: str) -> dict[str, Any]:
    text = content.strip()
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    candidate = fenced.group(1) if fenced else text[text.find("{"):text.rfind("}") + 1] if "{" in text else text
    try:
        payload = json.loads(candidate)
    except json.JSONDecodeError:
        payload = None
    if not isinstance(payload, dict):
        return {"status": "partial", "summary": text[:200] or "返回了非 JSON 文本",
                **{key: [] for key in REPORT_LIST_FIELDS}, "not_verified": ["模型返回内容不是 JSON 对象"],
                "final_message": text}
    report = {
        "status": str(payload.get("status") or "completed"),
        "summary": str(payload.get("summary") or payload.get("final_message") or "").strip(),
        "final_message": as_text(payload.get("final_message") or payload.get("summary") or ""),
    }
    for key in REPORT_LIST_FIELDS:
        report[key] = payload.get(key) if isinstance(payload.get(key), list) else []
    return report
