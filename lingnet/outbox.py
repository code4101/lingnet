"""终端组发件箱：网页发给终端里 CC 的消息先落进灵网库，由后台一条一条派发。

- 排队的消息一次只发一条：CC 空闲才发，发出后在会话记录里对上、CC 又回到空闲，才发下一条，每条各成一轮。
- 「引导」：这一条不等，立刻输入进去，由 CC 插进正在跑的这一轮。
- CC 在等确认（选项框）时一律不发，免得文字落进选项框。
- 灵网重启、页面刷新都不丢；CC 进程退出时已发未确认的退回排队，会话回到终端（--resume）后重发；
  同一进程里 /clear 换了会话 id，按 pid 跟到新会话。
- 输入过程中出错、不知道进没进终端的标「不确定」，不自动重发，由人看过终端后决定。
"""

from __future__ import annotations

import logging
import re
import threading
import time
from typing import Any

from lingnet.errors import LingnetError, NotDelivered, Uncertain
from lingnet.store import Store
from lingnet.terminals import Terminals

log = logging.getLogger(__name__)

#: 后台检查间隔（有新消息会立刻唤醒）
TICK = 1.0
#: 投递失败（肯定没进终端）后隔这么久自动重试
RETRY_AFTER = 5.0
#: 发出后 CC 状态一直没变、会话记录也没出现：判为不确定，不再挡后面的消息
CONFIRM_TIMEOUT = 60.0
#: 发出后会话记录里没对上，但 CC 已经跑完一轮回到空闲：这么久后也算送达（如 CC 把它当命令执行了）
SETTLE_AFTER = 15.0
EDITABLE = ("pending", "failed", "uncertain")
_IMAGE_TAG = re.compile(r"\[Image #\d+\]")


def to_parts(text: str, pictures: list[dict[str, Any]]) -> list[dict[str, str]]:
    """正文按 [Image #n] 拆成依次粘贴的段：文字，以及标签对应的图片路径（CC 会换成自己的图片标签）。"""
    by_tag = {picture["tag"]: picture["path"] for picture in pictures if picture.get("tag") and picture.get("path")}
    parts: list[dict[str, str]] = []
    for piece in re.split(r"(\[Image #\d+\])", text):
        if piece in by_tag:
            parts.append({"path": by_tag[piece]})
        elif piece:
            parts.append({"text": piece})
    return parts


def plain(text: str) -> str:
    return re.sub(r"\s+", "", _IMAGE_TAG.sub("", text))


class Outbox:
    def __init__(self, store: Store, terminals: Terminals):
        self.store = store
        self.terminals = terminals
        self._wake = threading.Event()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        #: 会话 → 最近一次派发排队消息的时间；CC 状态在这之后更新成空闲，才算这一条处理完
        self._last_sent: dict[str, float] = {}

    # ---------- 页面操作 ----------

    def list(self, session_id: str) -> list[dict[str, Any]]:
        return [self._public(row) for row in self.store.list_outbox(session_id)]

    def add(self, session_id: str, text: str, pictures: list[dict[str, Any]], steer: bool = False,
            client_id: str | None = None) -> dict[str, Any]:
        text = text.strip()
        if not text:
            raise LingnetError("消息是空的")
        if client_id and (row := self.store.get_outbox(client_id)):
            return self._public(row)  # 页面重发同一条：不重复入库
        pid = next((item["pid"] for item in self.terminals.list() if item["session_id"] == session_id), 0)
        fields: dict[str, Any] = {"session_id": session_id, "pid": pid, "text": text, "pictures": pictures, "steer": int(steer)}
        if client_id:
            fields["id"] = client_id
        row = self.store.add_outbox(**fields)
        self._wake.set()
        return self._public(row)

    def edit(self, session_id: str, item_id: str, text: str | None = None, steer: bool | None = None) -> dict[str, Any]:
        with self._lock:
            row = self._row(session_id, item_id)
            if row["state"] not in EDITABLE:
                raise LingnetError("这条已经发出去了，不能再改")
            fields: dict[str, Any] = {}
            if text is not None and text.strip() and text.strip() != row["text"]:
                # 改了正文就是另一条提交，换新的请求编号；去掉正文里已删掉的图片
                fields |= {"text": text.strip(), "request_id": _new_id(), "state": "pending", "error": "",
                           "pictures": [p for p in row["pictures"] if p.get("tag") in text]}
            if steer is not None:
                fields["steer"] = int(steer)
                if row["state"] == "failed":
                    fields |= {"state": "pending", "error": ""}
            if fields:
                self.store.update_outbox(item_id, **fields)
        self._wake.set()
        return self._public(self._row(session_id, item_id))

    def resend(self, session_id: str, item_id: str) -> dict[str, Any]:
        """「不确定」的那条：人看过终端确定没发出去，换新编号重新排队。"""
        with self._lock:
            row = self._row(session_id, item_id)
            if row["state"] not in ("uncertain", "failed"):
                raise LingnetError("这条不需要重发")
            self.store.update_outbox(item_id, state="pending", request_id=_new_id(), error="")
        self._wake.set()
        return self._public(self._row(session_id, item_id))

    def remove(self, session_id: str, item_id: str) -> None:
        with self._lock:
            self._row(session_id, item_id)
            self.store.remove_outbox(item_id)

    def _row(self, session_id: str, item_id: str) -> dict[str, Any]:
        row = self.store.get_outbox(item_id)
        if row is None or row["session_id"] != session_id:
            raise LookupError("这条消息不存在")
        return row

    @staticmethod
    def _public(row: dict[str, Any]) -> dict[str, Any]:
        keys = ("id", "session_id", "text", "pictures", "steer", "state", "error", "created_at", "sent_at")
        return {key: row[key] for key in keys}

    # ---------- 后台派发 ----------

    def start(self) -> None:
        """宿主启动时调用：上次输入到一半的标不确定，然后后台循环派发。"""
        for row in self.store.list_outbox():
            if row["state"] == "sending":
                self.store.update_outbox(row["id"], state="uncertain", error="灵网重启时这条正在输入，不确定进没进终端")
        if self._thread is None:
            self._thread = threading.Thread(target=self._loop, name="lingnet-outbox", daemon=True)
            self._thread.start()

    def _loop(self) -> None:
        while True:
            self._wake.wait(TICK)
            self._wake.clear()
            try:
                self.tick()
            except Exception:  # noqa: BLE001  一次出错不能让发件箱停摆
                log.exception("发件箱派发出错")

    def tick(self) -> None:
        rows = self.store.list_outbox()
        if not rows:
            return
        live = {item["session_id"]: item for item in self.terminals.list()}
        by_pid = {item["pid"]: item for item in live.values()}
        sessions: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            sid = row["session_id"]
            # 同一进程里 /clear 换了会话 id：跟到新会话
            if sid not in live and (moved := by_pid.get(row["pid"])) and moved["session_id"] != sid:
                self.store.move_outbox(sid, moved["session_id"])
                row["session_id"] = sid = moved["session_id"]
            sessions.setdefault(sid, []).append(row)
        for sid, items in sessions.items():
            with self._lock:
                self._session(sid, items, live.get(sid))

    def _session(self, sid: str, rows: list[dict[str, Any]], item: dict[str, Any] | None) -> None:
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
        waiting = [row for row in rows if row["state"] in ("pending", "failed")
                   and (row["state"] == "pending" or now - row["updated_at"] > RETRY_AFTER)]
        # 引导的先发，不管 CC 忙不忙
        for row in [row for row in waiting if row["steer"]]:
            self._deliver(sid, row)
        last = self._last_sent.get(sid, 0)
        # 刚发的那条 CC 还没把状态改成忙：等它跑完再发下一条（状态一直不变的斜杠命令等一会儿也放行）
        if blocking or status != "idle" or (status_at < last and now - last < SETTLE_AFTER):
            return
        queued = next((row for row in waiting if not row["steer"]), None)
        if queued and self._deliver(sid, queued):
            self._last_sent[sid] = time.time()

    def _confirmed(self, sid: str, row: dict[str, Any]) -> bool:
        """发出之后的会话记录里出现了这条用户消息（运行中插进来的记成 queued_command，也算）。"""
        try:
            found = self.terminals.items(sid, after=row["record_offset"])["items"]
        except (LookupError, OSError):
            return False
        head = plain(row["text"])[:40]
        return any(entry.get("kind") == "user" and head in plain(entry.get("text") or "") for entry in found)

    def _deliver(self, sid: str, row: dict[str, Any]) -> bool:
        try:
            offset = self.terminals.transcript(sid).stat().st_size
        except (LookupError, OSError):
            offset = 0
        self.store.update_outbox(row["id"], state="sending", record_offset=offset, error="")
        try:
            self.terminals.send(sid, to_parts(row["text"], row["pictures"]), True, row["request_id"])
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


def _new_id() -> str:
    import uuid
    return uuid.uuid4().hex
