"""「会话」汇总：本机 Claude Code / Codex 会话分四组，同一会话同一时刻只在一组里（互斥）。

- terminal 终端：本机人工开的交互式 CC（只有 Mac 有：iTerm2 标签；其他系统手动开的 CC 归入自动组），自动与本机对齐；
- web 网页：网页上新建、或在历史里追问过的会话（SDK 驱动），灵网登记，用户显式关闭才移入历史；
- auto 自动：其余还活着的 CC 进程（SDK、委托、程序拉起的），进程退出即落入历史；
- history 历史：本机全部会话（所有项目目录）去掉上面三组的。

优先级：终端 > 网页 > 自动 > 历史。显示名可在任何组改，按 AI + 会话 id 存在灵网库里。
"""

from __future__ import annotations

import logging
import threading
import time
from typing import TYPE_CHECKING, Any

from lingnet.errors import Conflict, LingnetError
from lingnet.store import Store
from lingnet.terminals import Terminals, api_error_stopped
from lingnet.activity import Activity
from lingnet.token_rate import TokenRates, running_subagents

if TYPE_CHECKING:
    from lingnet.chat import ChatBackend

#: 全部历史会话的扫描结果缓存这么久（秒）；上千个会话扫一次要零点几秒
INDEX_TTL = 30
#: 终端组只有 Claude Code
TERMINAL_AI = "claude-code"
GROUPS = ("web", "terminal", "auto", "history")

log = logging.getLogger(__name__)


def check_name(name: str) -> str:
    name = name.strip()
    if not name or len(name) > 200 or any(ord(c) < 32 for c in name):
        raise LingnetError("名称须为 1–200 个字符，不能含换行或控制字符")
    return name


class Sessions:
    def __init__(self, terminals: Terminals, chats: dict[str, ChatBackend], store: Store):
        self.terminals = terminals
        self.chats = chats
        self.store = store
        self._index: tuple[float, list[dict[str, Any]], dict[tuple[str, str], dict[str, Any]]] = (0.0, [], {})
        self._index_lock = threading.Lock()
        self.rates = TokenRates()
        self.activity = Activity()

    # ---------- 历史索引 ----------

    def _entries(self) -> tuple[list[dict[str, Any]], dict[tuple[str, str], dict[str, Any]]]:
        """全部 AI 的会话合并按 updated_at 倒序，带缓存；返回（列表, (ai, id) → 条目）。"""
        with self._index_lock:
            stamp, entries, by_key = self._index
            if time.monotonic() - stamp < INDEX_TTL:
                return entries, by_key
            entries = []
            for ai, chat in self.chats.items():
                try:
                    found = chat.index()
                except Exception:  # noqa: BLE001 - 一个 AI 扫描失败不影响其他 AI 的历史
                    log.warning("%s 会话扫描失败", ai, exc_info=True)
                    continue
                entries.extend({**entry, "ai": ai} for entry in found)
            entries.sort(key=lambda entry: entry.get("updated_at") or 0, reverse=True)
            by_key = {(entry["ai"], entry["id"]): entry for entry in entries}
            self._index = (time.monotonic(), entries, by_key)
            return entries, by_key

    def invalidate(self) -> None:
        with self._index_lock:
            self._index = (0.0, [], {})

    def _fill(self, entry: dict[str, Any]) -> dict[str, Any]:
        chat = self.chats.get(entry["ai"])
        return chat.fill(entry) if chat else entry

    def _check_ai(self, ai: str) -> None:
        if ai not in self.chats:
            raise LookupError(f"本机没有这个 AI：{ai}")

    # ---------- 分组 ----------

    def _live(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """活着的 CC 进程分成（在终端里的, 其他的），同一会话 id 只留一个（在终端里的优先）。"""
        terminal, others, seen = [], [], set()
        for item in self.terminals.list():  # 在终端里的排在前面
            sid = item["session_id"]
            if not sid or sid in seen:
                continue
            seen.add(sid)
            (terminal if item["control"] else others).append(item)
        return terminal, others

    def in_terminal(self, ai: str, session_id: str) -> bool:
        """会话正在终端组里（活着的 iTerm2 标签）。"""
        return ai == TERMINAL_AI and any(item["session_id"] == session_id for item in self._live()[0])

    def add_web(self, ai: str, session_id: str, embedded: bool = False, folder: str = "") -> None:
        """登记进网页组（folder 为分组 id）；嵌在别的页面里发起的会话（embedded）只记下来，不进网页组，留在历史。"""
        if embedded:
            self.store.mark_embedded(ai, session_id)
        elif not self.store.is_embedded(ai, session_id):
            self.store.add_web_session(ai, session_id, folder)

    def web_folder(self, ai: str, session_id: str) -> str | None:
        """会话在网页组的哪个分组（默认网页组为空）；不在网页组为 None。"""
        return next((row["folder"] or "" for row in self.store.web_sessions()
                     if row["ai"] == ai and row["session_id"] == session_id), None)

    def overview(self, span_kind: str = "turn") -> dict[str, Any]:
        names = self.store.session_names()
        terminal, others = self._live()
        terminal_ids = {item["session_id"] for item in terminal}
        entries, by_key = self._entries()

        def live_item(item: dict[str, Any], group: str) -> dict[str, Any]:
            key = (TERMINAL_AI, item["session_id"])
            known = by_key.get(key) or {}
            return {"ai": TERMINAL_AI, "id": item["session_id"], "group": group,
                    # 终端组以 iTerm2 标签标题为准，灵网存的重命名不覆盖它
                    "name": (item["name"] if group == "terminal" else names.get(key) or item["name"])
                            or known.get("name") or item["session_id"],
                    "cwd": item["cwd"] or known.get("cwd") or "", "updated_at": item["updated_at"] or 0,
                    "created_at": known.get("created_at") or 0,
                    "status": item["status"] or "idle", "run_id": None, "pid": item["pid"],
                    "control": group == "terminal" and bool(item["control"]), **self._live_rate(key)}

        web, web_keys = [], set()
        for row in self.store.web_sessions():
            ai, sid = row["ai"], row["session_id"]
            if (ai == TERMINAL_AI and sid in terminal_ids) or ai not in self.chats:
                continue
            web_keys.add((ai, sid))
            web.append({**self._web_item(ai, sid, row["created_at"], by_key, names), "folder": row["folder"]})
        auto = [live_item(item, "auto") for item in others if (TERMINAL_AI, item["session_id"]) not in web_keys]
        auto.sort(key=lambda item: item["updated_at"], reverse=True)
        # 历史条目数按 AI 分开：直接数缓存的索引，去掉三个活组，不用打开历史
        active = web_keys | {(TERMINAL_AI, item["session_id"]) for item in terminal + others}
        counts = dict.fromkeys(self.chats, 0)
        for entry in entries:
            if (entry["ai"], entry["id"]) not in active:
                counts[entry["ai"]] += 1
        terminal_items = [live_item(item, "terminal") for item in terminal]
        self.rates.forget({(item["ai"], item["id"]) for item in [*web, *auto, *terminal_items]})
        # 每组下面的时间轴：各会话在工作的时段
        # unseen：停下后最后一次回复在你上次看过它之后才结束，会话栏标蓝点「待阅读」
        paths = set()
        reads = self.store.session_reads()
        now = int(time.time() * 1000)
        for item in [*web, *terminal_items, *auto]:
            path = self._transcript(item["ai"], item["id"])
            # 接替、换新的前几个会话也算进来：逻辑上是同一个会话
            item["spans"], chain = self.activity.chain_spans(path, span_kind) if path else ([], [])
            paths.update(chain)
            # 它接替的前几个会话（近的在前）：页面据此跟到新会话，没发出的草稿一起带过去
            item["replaces"] = [p.stem for p in chain[1:]]
            # 模型最后一次输出的时间（回复口径正在跑的那段按记录时间兜底，停下后写的元数据也会把它往后推）
            said = self.activity.spans(path, "model") if path else []
            read_at = reads.get((item["ai"], item["id"]))
            if read_at is None:  # 第一次见到：以现在为起点
                self.store.mark_session_read(item["ai"], item["id"], now, only_new=True)
                read_at = now
            item["unseen"] = bool(said) and item["status"] in ("idle", "closed") and said[-1][1] > read_at
            # failed：停下时最近一轮因 API 报错中断，会话栏标红点
            item["failed"] = bool(path) and item["status"] in ("idle", "closed") and api_error_stopped(path)
            if path:
                paths.add(path)
        self.activity.forget(paths)
        return {"terminal_label": self.terminals.label, "web": web, "folders": self.store.web_folders(), "folder_sorts": self.store.web_folder_sorts(),
                "terminal": terminal_items, "auto": auto,
                "history_counts": counts}

    def _transcript(self, ai: str, session_id: str) -> Any:
        """会话记录文件：CC 在 projects/*/<id>.jsonl，Codex 是 rollout 文件；找不到为 None。"""
        try:
            if ai == TERMINAL_AI:
                return self.terminals.transcript(session_id)
            files = getattr(self.chats.get(ai), "_files", None)
            return files().get(session_id) if files else None
        except LookupError:
            return None

    def _live_rate(self, key: tuple[str, str], run: Any = None) -> dict[str, Any]:
        """agents：主代理加正在运行的子代理个数；tokens_per_sec：这些代理最近一分钟的平均每秒输出 tokens。
        网页组的主代理用 run 报的实时累计数，其余从会话记录的新增部分累加。"""
        ai, sid = key
        if run is None and ai != TERMINAL_AI:
            return {"agents": 1, "tokens_per_sec": 0.0}
        try:
            transcript = self.terminals.transcript(sid) if ai == TERMINAL_AI else None
        except LookupError:
            transcript = None
        if run is not None:
            main = self.rates.from_total(key, run.output_tokens) if run.output_tokens is not None else 0.0
        else:
            main = self.rates.from_transcript(key, transcript) if transcript else 0.0
        subs = [self.rates.from_transcript((ai, f"{sid}/{agent}"), path)
                for agent, path in (running_subagents(transcript) if transcript else [])]
        agents = 1 + len(subs)
        return {"agents": agents, "tokens_per_sec": round((main + sum(subs)) / agents, 1)}

    def _web_item(self, ai: str, sid: str, created_at: float, by_key: dict[tuple[str, str], dict[str, Any]],
                  names: dict[tuple[str, str], str]) -> dict[str, Any]:
        chat = self.chats[ai]
        entry = by_key.get((ai, sid))
        if entry is None:
            # 缓存之后才新建的会话：单独查一次，查不到（记录还没落盘）就先用登记时间和本轮提问
            try:
                entry = chat.lookup(sid)
            except Exception:  # noqa: BLE001
                entry = None
        # lookup 查到的条目不带 ai（索引里的由 _entries 补上）
        entry = self._fill({**entry, "ai": ai}) if entry else {}
        runs = [run for run in chat.runs.values() if run.session_id == sid]
        active = next((run for run in runs if run.busy), None)
        latest = max((run.events[-1]["ts"] for run in runs if run.events), default=0)
        prompt = next((run.prompt for run in runs if run.prompt), "")
        return {"ai": ai, "id": sid, "group": "web",
                "name": names.get((ai, sid)) or entry.get("name") or prompt[:80] or sid,
                "cwd": entry.get("cwd") or "",
                "updated_at": max(entry.get("updated_at") or 0, latest, int(created_at * 1000)),
                "created_at": entry.get("created_at") or int(created_at * 1000),
                "status": "busy" if active else "idle", "run_id": active.id if active else None,
                "pid": None, "control": False, **self._live_rate((ai, sid), active)}

    def _active_keys(self) -> set[tuple[str, str]]:
        terminal, others = self._live()
        keys = {(TERMINAL_AI, item["session_id"]) for item in terminal + others}
        keys |= {(row["ai"], row["session_id"]) for row in self.store.web_sessions()}
        return keys

    def history(self, offset: int = 0, limit: int = 30, q: str = "", ais: list[str] | None = None) -> dict[str, Any]:
        """历史组：按 updated_at 倒序分页；q 按名称 / 工作目录 / id 子串过滤（不区分大小写）；
        ais 只列这些 AI 的会话（页面上 CC / CX 开关），空表示全部。"""
        entries, _ = self._entries()
        active = self._active_keys()
        names = self.store.session_names()
        entries = [entry for entry in entries if (entry["ai"], entry["id"]) not in active]
        if ais:
            entries = [entry for entry in entries if entry["ai"] in ais]
        needle = q.strip().lower()
        if needle:
            def hit(entry: dict[str, Any]) -> bool:
                self._fill(entry)
                name = names.get((entry["ai"], entry["id"])) or entry.get("name") or ""
                return any(needle in str(text).lower() for text in (name, entry.get("cwd") or "", entry["id"]))
            entries = [entry for entry in entries if hit(entry)]
        page = entries[offset:offset + limit]
        items = []
        for entry in page:
            self._fill(entry)
            items.append({"ai": entry["ai"], "id": entry["id"], "group": "history",
                          "name": names.get((entry["ai"], entry["id"])) or entry.get("name") or entry["id"],
                          "cwd": entry.get("cwd") or "", "updated_at": entry.get("updated_at") or 0,
                          "created_at": entry.get("created_at") or 0,
                          "status": "closed", "run_id": None, "pid": None, "control": False})
        return {"items": items, "has_more": len(entries) > offset + limit}

    # ---------- 操作 ----------

    def close(self, ai: str, session_id: str) -> None:
        """网页会话移入历史；正在运行时不能关。不在网页组里的视为已关闭。"""
        self._check_ai(ai)
        if session_id in self.chats[ai].active_runs():
            raise Conflict("会话正在运行，请等这一轮结束或先停止再关闭")
        self.store.remove_web_session(ai, session_id)
        # 刚关的会话要以最新的修改时间出现在历史里
        self.invalidate()

    def rename(self, ai: str, session_id: str, name: str) -> dict[str, str]:
        self._check_ai(ai)
        name = check_name(name)
        if self.in_terminal(ai, session_id):
            raise Conflict("终端组会话的名字以 iTerm2 标签为准，请在 iTerm2 里改")
        if not session_id or len(session_id) > 200:
            raise LingnetError("会话 id 无效")
        self.store.rename_session(ai, session_id, name)
        return {"name": name}

    def succeed(self, ai: str, old: str, new: str) -> None:
        """新会话接替旧会话：顶替网页组里的位置，沿用旧会话的名字，排队的消息也转过去。"""
        self.store.move_outbox(ai, old, new)
        name = self.store.session_names().get((ai, old))
        if not name:
            try:
                name = (self.chats[ai].lookup(old) or {}).get("name") or ""
            except Exception:  # noqa: BLE001
                name = ""
        if self.store.is_embedded(ai, old):  # 嵌入会话的接替者也是嵌入会话
            self.store.mark_embedded(ai, new)
        else:
            self.store.replace_web_session(ai, old, new)
        if name:
            self.store.rename_session(ai, new, name)
        self.invalidate()

    # ---------- 换新 ----------

    def renew_terminal(self, session_id: str) -> None:
        """终端组「换新」：写交接文件，在同一个 iTerm2 标签里 /clear 后发接替提示词；模型、权限等设置本来就在那个进程里，标签名不变。"""
        from .chat import handoff
        item = next((x for x in self._live()[0] if x["session_id"] == session_id), None)
        if item is None:
            raise Conflict("会话不在终端里")
        if item.get("status") not in ("idle", "", None):
            raise Conflict("会话还在跑，等这一轮结束再换新")
        chat = self.chats[TERMINAL_AI]
        transcript = chat.transcript(session_id)
        cwd = handoff.settings(transcript).get("cwd") or item.get("cwd") or ""
        prompt = handoff.write(session_id, transcript, cwd, 0, transcript.parents[2])
        self.terminals.renew(session_id, prompt)
        self.invalidate()

    # ---------- 网页组的自定义分组 ----------

    def _check_folder(self, folder: str) -> None:
        if folder and folder not in {row["id"] for row in self.store.web_folders()}:
            raise LingnetError("分组不存在")

    def add_folder(self, name: str) -> dict[str, str]:
        name = check_name(name)
        return {"id": self.store.add_web_folder(name), "name": name}

    def rename_folder(self, folder: str, name: str) -> dict[str, str]:
        name = check_name(name)
        if not self.store.rename_web_folder(folder, name):
            raise LingnetError("分组不存在")
        return {"id": folder, "name": name}

    def remove_folder(self, folder: str) -> None:
        self.store.remove_web_folder(folder)

    def sort_folder(self, folder: str, sort: str) -> None:
        """分组的排序方式：created 按创建顺序（可拖动），updated 按更新时间倒序。"""
        if sort not in ("created", "updated"):
            raise LingnetError("排序方式只能是 created 或 updated")
        self._check_folder(folder)
        self.store.set_web_folder_sort(folder, sort)

    def order_folders(self, ids: list[str]) -> None:
        self.store.order_web_folders(ids)

    def move(self, ai: str, session_id: str, folder: str) -> None:
        """挪到网页组的某个分组（空为默认「网页」组）。终端组、自动组的会话挪进来就成了网页会话。"""
        self._check_ai(ai)
        self._check_folder(folder)
        if self.in_terminal(ai, session_id):
            raise Conflict("终端组会话在 iTerm2 里，不能挪进网页分组")
        self.store.move_web_session(ai, session_id, folder)

    def order_web(self, ids: list[str]) -> None:
        self.store.order_web_sessions(ids)
