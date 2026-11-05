"""发件箱：灵网统一的消息排队与派发，不分 AI（Claude Code、Codex……）、不分会话在终端里还是网页上。

页面上回车后消息先落进灵网库，由后台一条一条派发：
- 排队的一次只发一条：会话空闲才发，每条各成一轮，这一轮跑完再发下一条。
- 「引导」：这一条不等。能执行中追加的（Claude Code、Codex app-server 的 turn/steer）立刻并入正在跑的这一轮；不能的先打断这一轮，
  停下后第一个发它（不暂停队列）。
- 一轮因 API 报错停下时不算跑完：队列原样等着，续流的「继续」（或手动发的）正常跑完一轮才往下发。
- 队列跟着会话走，不跟页面条目：/clear 换 id 按进程跟；续流接替、换新按新会话首条提问里的交接文件跟到新会话，
  新会话先跑完接替的这一轮，空闲了再接着发。
- 手动停止过的会话队列暂停，点「继续」才往下发；发送失败的也暂停在原位，改完或点重发再继续。
- 灵网重启、页面刷新都不丢；派发只看库里的记录，页面只是显示和编辑它。

送达方式（channel）：
- terminal：往终端里的 CC 打字。会话记录里对上了才算送达；CC 进程退出时已发未确认的退回排队，
  会话回到终端（--resume）后重发；同一进程里 /clear 换了会话 id，按 pid 跟到新会话；CC 在等确认（选项框）时不发。
- chat：灵网自己开一轮本机对话（start_run），开起来即送达，页面接上这一轮的事件流。
输入过程中出错、不知道进没进终端的标「不确定」，不自动重发，由人看过终端后决定。
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
import uuid
from typing import Any

from lingnet.errors import LingnetError, NotDelivered, Uncertain
from lingnet.store import Store
from lingnet.terminals import Terminals

log = logging.getLogger(__name__)

CHANNELS = ("terminal", "chat")
#: 后台检查间隔（有新消息、会话停下会立刻唤醒）
TICK = 1.0
#: 每这么多次循环绑一次排队评论（约 10 秒）
BIND_EVERY = 10
#: 终端投递失败（肯定没进终端）后隔这么久自动重试
RETRY_AFTER = 5.0
#: 发出后 CC 状态一直没变、会话记录也没出现：判为不确定，不再挡后面的消息
CONFIRM_TIMEOUT = 60.0
#: 发出后会话记录里没对上，但 CC 已经跑完一轮回到空闲：这么久后也算送达（如被当成命令执行了）
SETTLE_AFTER = 15.0
EDITABLE = ("pending", "failed", "uncertain")
OPTION_KEYS = ("permission_mode", "model", "effort", "cwd", "resource", "embedded")
_IMAGE_TAG = re.compile(r"\[Image #\d+\]")


def to_parts(text: str, attachments: list[dict[str, Any]]) -> list[dict[str, str]]:
    """终端里依次粘贴的段：正文按 [Image #n] 拆开，标签处粘贴对应图片的路径（CC 会换成自己的图片标签）。"""
    by_tag = {item["tag"]: item["path"] for item in attachments if item.get("tag") and item.get("path")}
    parts: list[dict[str, str]] = []
    for piece in re.split(r"(\[Image #\d+\])", text):
        if piece in by_tag:
            parts.append({"path": by_tag[piece]})
        elif piece:
            parts.append({"text": piece})
    return parts


def plain(text: str) -> str:
    return re.sub(r"\s+", "", _IMAGE_TAG.sub("", text))


def _new_id() -> str:
    return uuid.uuid4().hex


#: 请求重启后最多压住多久（mf 的更新命令要先构建、发布前端再重启宿主）
HOLD_FOR_RESTART = 20 * 60


class Outbox:
    def __init__(self, store: Store, terminals: Terminals, chats: dict[str, Any] | None = None):
        self.store = store
        self.terminals = terminals
        #: 本机对话后端（ai → ChatBackend），节点建好对话后端后再填进来
        self.chats: dict[str, Any] = chats if chats is not None else {}
        self._lock = threading.RLock()
        #: 更新等着重启时先不开新的本机对话轮次（重启会把它杀掉，CC 下次只补一句 No response requested.），到点自动放开
        self.hold_until = 0.0
        self._loop: asyncio.AbstractEventLoop | None = None
        #: 宿主挂的定期任务（节点挂上排队评论的绑定），约每 BIND_EVERY 秒在线程里调一次
        self.after_tick: Any = None
        #: AI 调度（节点挂上 planner.auto_gate）：(ai, 会话, 各条) → True 表示排程还没出结果，下一条先别发
        self.gate: Any = None
        self._ticks = 0
        self._wake: asyncio.Event | None = None
        self._task: asyncio.Task | None = None
        #: 后台循环和页面触发的即时派发不能同时跑（否则同一条可能开两轮）
        self._dispatching: asyncio.Lock | None = None
        #: 终端会话 → 最近一次派发排队消息的时间；CC 状态在这之后更新成空闲，才算这一条处理完
        self._last_sent: dict[str, float] = {}
        #: 为了「引导」而打断的那一轮（Codex）：它停下不算手动停止，不暂停队列
        self.forced_runs: set[str] = set()
        #: 本机对话：已开起一轮、还没确认 AI 收到的那条（条目 id → 那一轮）。收到才删，没收到就结束的退回队列
        self.inflight: dict[str, Any] = {}
        #: 已因红灯结束暂停过队列的轮次（每轮只暂停一次，人点「继续」后不再反复暂停）
        self.red_runs: set[str] = set()

    # ---------- 页面操作 ----------

    def view(self, ai: str, session_id: str) -> dict[str, Any]:
        """failed_turn：这一轮因 API 报错停下（终端会话看会话记录，网页会话看红灯），排队的要等续流接着跑完才发。"""
        rows = self.store.list_outbox(ai, session_id)
        pending = [row for row in rows if row["state"] == "pending"]
        chat = self.chats.get(ai)
        failed = (any(row["channel"] == "terminal" for row in pending) and self.terminals.turn_failed(session_id)) \
            or (any(row["channel"] == "chat" for row in pending) and chat is not None and any(
                run.light == "red" and not run.done and (run.session_id == session_id or getattr(run, "replaces", None) == session_id)
                for run in chat.runs.values()))
        return {"items": [self._public(row) for row in rows],
                "paused": self.store.outbox_paused(ai, session_id), "failed_turn": failed, "holding": self.holding()}

    def add(self, ai: str, session_id: str, channel: str, text: str, attachments: list[dict[str, Any]],
            options: dict[str, Any] | None = None, steer: bool = False, client_id: str | None = None) -> dict[str, Any]:
        text = text.strip()
        if channel not in CHANNELS:
            raise LingnetError(f"未知的送达方式：{channel}")
        if not text and not attachments:
            raise LingnetError("消息是空的")
        if client_id and (row := self.store.get_outbox(client_id)):
            return self._public(row)  # 页面重发同一条：不重复入库
        if channel == "chat":
            if ai not in self.chats:
                raise LingnetError(f"本机没有 {ai}")
            attachments = self.chats[ai].check_attachments(attachments)
        pid = 0
        if channel == "terminal":
            pid = next((item["pid"] for item in self.terminals.list() if item["session_id"] == session_id), 0)
        fields: dict[str, Any] = {"ai": ai, "session_id": session_id, "channel": channel, "pid": pid, "text": text,
                                  "attachments": attachments, "steer": steer,
                                  "options": {k: v for k, v in (options or {}).items() if k in OPTION_KEYS and v}}
        if client_id:
            fields["id"] = client_id
        row = self.store.add_outbox(**fields)
        self.wake()
        return self._public(row)

    def edit(self, ai: str, session_id: str, item_id: str, text: str | None = None, steer: bool | None = None) -> dict[str, Any]:
        with self._lock:
            row = self._row(ai, session_id, item_id)
            if row["state"] not in EDITABLE:
                raise LingnetError("这条已经发出去了，不能再改")
            fields: dict[str, Any] = {}
            if text is not None and text.strip() and text.strip() != row["text"]:
                # 改了正文就是另一条提交，换新的请求编号；终端里正文已删掉的图片标签不再粘贴
                keep = [a for a in row["attachments"] if row["channel"] != "terminal" or a.get("tag") in text]
                fields |= {"text": text.strip(), "attachments": keep, "request_id": _new_id(), "state": "pending", "error": ""}
            if steer is not None:
                fields["steer"] = steer
                if row["state"] == "failed":
                    fields |= {"state": "pending", "error": ""}
            if fields:
                self.store.update_outbox(item_id, **fields)
            if steer:
                self.store.pause_outbox(ai, session_id, False)
        self.wake()
        return self._public(self._row(ai, session_id, item_id))

    def resend(self, ai: str, session_id: str, item_id: str) -> dict[str, Any]:
        """未能发送 / 不确定的那条：重新排队（不确定的要人先确认没发出去），换新编号。"""
        with self._lock:
            row = self._row(ai, session_id, item_id)
            if row["state"] not in ("uncertain", "failed"):
                raise LingnetError("这条不需要重发")
            self.store.update_outbox(item_id, state="pending", request_id=_new_id(), error="")
            self.store.pause_outbox(ai, session_id, False)
        self.wake()
        return self._public(self._row(ai, session_id, item_id))

    def reorder(self, ai: str, session_id: str, item_ids: list[str]) -> list[dict[str, Any]]:
        """拖动调整顺序：item_ids 是这个会话里还没发出的几条（排队、未能发送、不确定）的新顺序。"""
        with self._lock:
            movable = {row["id"] for row in self.store.list_outbox(ai, session_id) if row["state"] in EDITABLE}
            if len(set(item_ids)) != len(item_ids) or not set(item_ids) <= movable:
                raise LingnetError("队列已经变了（有的已发出或删掉），请再拖一次")
            self.store.reorder_outbox(item_ids)
        self.wake()
        return self.view(ai, session_id)["items"]

    def remove(self, ai: str, session_id: str, item_id: str) -> None:
        with self._lock:
            self._row(ai, session_id, item_id)
            self.store.remove_outbox(item_id)

    def pause(self, ai: str, session_id: str, paused: bool) -> None:
        """手动停止时暂停（有排队的才暂停）；「继续」时恢复。"""
        if paused and not any(row["state"] in EDITABLE for row in self.store.list_outbox(ai, session_id)):
            return
        self.store.pause_outbox(ai, session_id, paused)
        self.wake()

    def _row(self, ai: str, session_id: str, item_id: str) -> dict[str, Any]:
        row = self.store.get_outbox(item_id)
        if row is None or row["ai"] != ai or row["session_id"] != session_id:
            raise LookupError("这条消息不存在")
        return row

    @staticmethod
    def _public(row: dict[str, Any]) -> dict[str, Any]:
        keys = ("id", "ai", "session_id", "channel", "text", "attachments", "steer", "state", "error", "created_at", "updated_at", "sent_at")
        return {key: row[key] for key in keys}

    # ---------- 后台派发 ----------

    def wake(self) -> None:
        if self._loop and self._wake:
            self._loop.call_soon_threadsafe(self._wake.set)

    def start(self) -> None:
        """在宿主的事件循环里调用（应用启动时）：上次输入到一半的标不确定，然后开始派发。"""
        if self._task is not None:
            return
        for row in self.store.list_outbox():
            if row["state"] == "sending":
                self.store.update_outbox(row["id"], state="uncertain", error="灵网重启时这条正在输入，不确定进没进终端")
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._dispatching = asyncio.Lock()
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            self._task = None

    async def _run(self) -> None:
        assert self._wake is not None
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), TICK)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()
            self._ticks += 1
            if self.after_tick and self._ticks % BIND_EVERY == 0:
                try:  # 排队消息上的评论：发出去后绑到会话记录里那条提问上（读会话记录，放到线程里）
                    await asyncio.to_thread(self.after_tick)
                except Exception:  # noqa: BLE001
                    log.exception("绑定排队评论出错")
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001  一次出错不能让发件箱停摆
                log.exception("发件箱派发出错")

    async def dispatch(self, ai: str, session_id: str) -> Any:
        """页面刚加了一条：立刻派发这个会话（不等下一次循环）；开起了新的一轮本机对话就返回它，页面直接接上。"""
        async with self._guard():
            # 拿到锁再读队列：等锁时后台循环可能刚把这条引导发出去，用等锁前读的旧状态会再发一遍
            rows = self.store.list_outbox(ai, session_id)
            if not rows:
                return None
            if rows[0]["channel"] == "terminal":
                await asyncio.to_thread(self._terminal_tick, {("terminal", ai, session_id): rows})
                return None
            return await self._chat_session(ai, session_id, rows)

    def _guard(self) -> asyncio.Lock:
        if self._dispatching is None:
            self._dispatching = asyncio.Lock()
        return self._dispatching

    async def tick(self) -> None:
        async with self._guard():
            await self._tick()

    async def _tick(self) -> None:
        rows = self.store.list_outbox()
        groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
        for row in rows:
            groups.setdefault((row["channel"], row["ai"], row["session_id"]), []).append(row)
        terminal = {key: items for key, items in groups.items() if key[0] == "terminal"}
        if terminal:
            await asyncio.to_thread(self._terminal_tick, terminal)
        for (channel, ai, sid), items in groups.items():
            if channel == "chat":
                await self._chat_session(ai, sid, items)

    # ---------- 终端 ----------

    def _terminal_tick(self, groups: dict[tuple[str, str, str], list[dict[str, Any]]]) -> None:
        live = {item["session_id"]: item for item in self.terminals.list()}
        by_pid = {item["pid"]: item for item in live.values()}
        for (_, ai, sid), rows in groups.items():
            # 同一进程里 /clear 换了会话 id：跟到新会话；续流钩子接替是退出旧进程、新开一个，按交接文件跟过去。
            # 跟过去后照新会话的状态派发：它先跑完接替的这一轮，空闲了才接着发排队的。
            pid = next((row["pid"] for row in rows if row["pid"]), 0)
            moved = by_pid.get(pid) if sid not in live else None
            if sid not in live and not (moved and moved["session_id"] != sid):
                moved = self.terminals.successor(sid, list(live.values()))
            if moved and moved["session_id"] != sid:
                self.store.move_outbox(ai, sid, moved["session_id"], moved["pid"])
                sid = moved["session_id"]
                rows = self.store.list_outbox(ai, sid)
            with self._lock:
                self._terminal_session(ai, sid, rows, live.get(sid))

    def _terminal_session(self, ai: str, sid: str, rows: list[dict[str, Any]], item: dict[str, Any] | None) -> None:
        now = time.time()
        status = (item or {}).get("status") or ""
        status_at = float((item or {}).get("updated_at") or 0) / 1000
        blocking = False
        for row in rows:
            if row["state"] != "sent":
                continue
            if item is None:
                # CC 进程不在了，这条还没进会话记录：退回排队，会话回到终端后重发
                self.store.update_outbox(row["id"], state="pending", request_id=_new_id(), error="")
            elif self._confirmed(sid, row):
                self.store.remove_outbox(row["id"])
            elif row["text"].startswith("/") or (status == "idle" and status_at > row["sent_at"] and now - row["sent_at"] > SETTLE_AFTER):
                self.store.remove_outbox(row["id"])  # 斜杠命令不进会话记录；CC 已处理完一轮
            elif now - row["sent_at"] > CONFIRM_TIMEOUT and status_at <= row["sent_at"]:
                self.store.update_outbox(row["id"], state="uncertain", error="发出后 CC 没有反应，会话记录里也没有这条")
            elif not row["steer"]:
                blocking = True
        if item is None or not item.get("control") or status == "waiting":
            return
        held = bool(self.gate and self.gate(ai, sid, self.store.list_outbox(ai, sid)))
        ready = [row for row in rows if row["state"] == "pending"
                 or (row["state"] == "failed" and now - row["updated_at"] > RETRY_AFTER)]
        # 引导的先发，不管 CC 忙不忙
        for row in [row for row in ready if row["steer"]]:
            self._deliver_terminal(sid, row)
        if blocking or status != "idle" or self.store.outbox_paused(ai, sid):
            return
        # 这一轮因 API 报错停下（CC 也显示空闲）：等续流「继续」或手动接着跑完，正常结束了才往下发
        if self.terminals.turn_failed(sid):
            return
        # 刚发的那条 CC 还没把状态改成忙：等它跑完再发下一条（状态一直不变的斜杠命令等一会儿也放行）
        last = self._last_sent.get(sid, 0)
        if status_at < last and now - last < SETTLE_AFTER:
            return
        queued = next((row for row in ready if not row["steer"]), None)
        if queued and not held and self._deliver_terminal(sid, queued):
            self._last_sent[sid] = time.time()

    def _confirmed(self, sid: str, row: dict[str, Any]) -> bool:
        """发出之后的会话记录里出现了这条用户消息（运行中插进来的记成 queued_command，也算）。"""
        try:
            found = self.terminals.items(sid, after=row["record_offset"])["items"]
        except (LookupError, OSError):
            return False
        head = plain(row["text"])[:40]
        return any(entry.get("kind") == "user" and head in plain(entry.get("text") or "") for entry in found)

    def _deliver_terminal(self, sid: str, row: dict[str, Any]) -> bool:
        try:
            offset = self.terminals.transcript(sid).stat().st_size
        except (LookupError, OSError):
            offset = 0
        self.store.update_outbox(row["id"], state="sending", record_offset=offset, error="")
        try:
            self.terminals.send(sid, to_parts(row["text"], row["attachments"]), True, row["request_id"])
        except Uncertain as exc:
            self.store.update_outbox(row["id"], state="uncertain", error=str(exc))
            return False
        except (NotDelivered, LookupError) as exc:
            self.store.update_outbox(row["id"], state="failed", error=str(exc))
            return False
        except Exception as exc:  # noqa: BLE001  输入到一半出错：不知道进没进终端
            self.store.update_outbox(row["id"], state="uncertain", error=str(exc) or type(exc).__name__)
            return False
        self.store.update_outbox(row["id"], state="sent", sent_at=time.time())
        return True

    # ---------- 本机对话 ----------

    def hold(self, seconds: float = HOLD_FOR_RESTART) -> None:
        """灵网要重启：排队的本机对话消息先留在队列里，重启后再发；重启没发生时到点自动放开。"""
        self.hold_until = time.time() + seconds

    def holding(self) -> bool:
        return time.time() < self.hold_until

    async def _chat_session(self, ai: str, sid: str, rows: list[dict[str, Any]]) -> Any:
        """返回这次开起的一轮（没开新的一轮为 None）。"""
        chat = self.chats.get(ai)
        if chat is None:
            return None
        if self._settle_sent(rows):
            rows = self.store.list_outbox(ai, sid)
        # 正在接替这个会话的一轮（新会话还没拿到 id）也算占着它：排队的等接替跑完、转到新会话再发
        mine = [run for run in chat.runs.values() if run.session_id == sid or getattr(run, "replaces", None) == sid]
        runs = [run for run in mine if not run.done]
        # 信号灯：只有这个会话所有没结束的轮次都是绿灯（正常出了结果）才往下发；黄灯在跑、红灯报错停着等续流
        busy = next((run for run in runs if run.light != "green"), None)
        # 红灯结束（续流、接替都没成）：队列暂停在原位，等人看过后点「继续」
        for run in mine:
            if run.done and run.light == "red" and run.id not in self.red_runs:
                self.red_runs.add(run.id)
                self.pause(ai, sid, True)
        if not busy and self.holding():
            return None
        pending = sorted([row for row in rows if row["state"] == "pending"], key=lambda row: not row["steer"])
        held = bool(self.gate and self.gate(ai, sid, rows))
        if busy:
            for row in [row for row in pending if row["steer"]]:
                if busy.steerable:
                    await self._steer(chat, busy, row)
                elif busy.id not in self.forced_runs:
                    # 不能执行中追加的 AI：打断这一轮，停下后第一个发这条，不暂停队列
                    self.forced_runs.add(busy.id)
                    busy.steered_off = True
                    await busy.interrupt()
            return None
        if not pending or self.store.outbox_paused(ai, sid) or any(row["state"] == "failed" for row in rows):
            return None
        row = pending[0]
        if held and not row["steer"]:
            return None
        options = row["options"]
        self.store.update_outbox(row["id"], state="sending")
        try:
            run = chat.start_run(row["text"], sid, options.get("permission_mode"), row["attachments"],
                                 options.get("model", ""), options.get("effort", ""), options.get("cwd", ""),
                                 options.get("resource", ""), bool(options.get("embedded")))
        except Exception as exc:  # noqa: BLE001  没开起来：留在原位标未能发送，队列停在这里
            self.store.update_outbox(row["id"], state="failed", error=str(exc) or type(exc).__name__)
            return None
        # 这一轮由发件箱开起：先告诉页面发的是哪条（页面据此显示这条消息，再接上事件流）
        run.emit({"type": "queued_prompt", "text": row["text"], "attachments": row["attachments"], "outbox_id": row["id"]})
        # 先不删：等这一轮确认 AI 收到了（_settle_sent），开头就报错结束的退回队列，消息不会凭空消失
        self.store.update_outbox(row["id"], state="sent", sent_at=time.time())
        self.inflight[row["id"]] = run
        if run.delivered:
            self._settle_sent([{**row, "state": "sent"}])
        return run

    def _settle_sent(self, rows: list[dict[str, Any]]) -> bool:
        """已开起一轮的那条：AI 收到了就删；没收到这一轮就结束了，退回原位标「未能发送」带上原因，队列停在这里。"""
        changed = False
        for row in rows:
            if row["state"] != "sent" or row["channel"] != "chat":
                continue
            run = self.inflight.get(row["id"])
            if run is None:  # 灵网重启前开起的：不知道 AI 收到没有
                self.store.update_outbox(row["id"], state="failed",
                                         error="灵网重启时这条正在发，没确认 AI 收到：会话里没有这条就点重试")
            elif run.delivered:
                self.store.remove_outbox(row["id"])
            elif run.done:
                self.store.update_outbox(row["id"], state="failed", error=run.last_error or "AI 没收到这条，这一轮就结束了")
            else:
                continue
            self.inflight.pop(row["id"], None)
            changed = True
        return changed

    async def _steer(self, chat: Any, run: Any, row: dict[str, Any]) -> None:
        self.store.update_outbox(row["id"], state="sending")
        try:
            merged = await chat.steer_run(run.id, row["text"], row["attachments"])
        except Exception as exc:  # noqa: BLE001
            self.store.update_outbox(row["id"], state="failed", error=str(exc) or type(exc).__name__)
            return
        if not merged:
            # 这一轮正在收尾：不再引导，排到下一轮第一个
            self.store.update_outbox(row["id"], state="pending", steer=False, error="")
            return
        run.emit({"type": "steered", "text": row["text"], "attachments": row["attachments"], "outbox_id": row["id"]})
        self.store.remove_outbox(row["id"])
