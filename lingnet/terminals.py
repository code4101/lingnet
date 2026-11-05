"""本机活着的 CC 进程：发现、认领到终端组（适配器按平台自动选，见 terminal_backends/），读消息记录、屏幕，往终端里打字。

灵网不自己拉起 CC；网页上的新建、恢复都走本机对话（SDK），分组汇总见 sessions.py。
"""

from __future__ import annotations

import functools
import html
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

from lingnet.chat.base import iso_ms, merge_thinking, message_id
from lingnet.errors import LingnetError, NotDelivered, NotInTerminal, Uncertain
from lingnet.store import Store
from lingnet.terminal_backends import TerminalBackend, create_backend

CLAUDE_DIR = Path.home() / ".claude"
#: 历史一页至少这么多条，并退到那一轮你发的消息为止（一轮不拆开）；一轮特别长时最多凑到 4 倍就停
PAGE_ITEMS = 120
#: 往前读会话记录的块大小
CHUNK = 1 << 20
#: 终端画面只回最后这么多行
SCREEN_LINES = 80
#: 判断最近一轮是否报错时只读记录末尾这么多字节
TAIL_BYTES = 512 << 10


def api_error_stopped(path: Path) -> bool:
    """CC 会话记录的最近一轮是不是因 API 报错停下的：最后一条主线消息是 CC 合成的报错（isApiErrorMessage）。
    之后有人（续流的「继续」或手动）再发一条并正常跑完，才算恢复。Codex 的记录没有这类消息，恒为 False。"""
    try:
        stat = Path(path).stat()
    except OSError:
        return False
    return _api_error_tail(str(path), stat.st_size, stat.st_mtime_ns)


@functools.lru_cache(maxsize=256)
def _api_error_tail(path: str, size: int, _mtime: int) -> bool:
    try:
        with open(path, "rb") as file:
            file.seek(max(0, size - TAIL_BYTES))
            lines = file.read().splitlines()
    except OSError:
        return False
    for line in reversed(lines):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("type") not in ("user", "assistant"):
            continue
        if record.get("isSidechain") or record.get("isMeta"):
            continue
        return record["type"] == "assistant" and bool(record.get("isApiErrorMessage"))
    return False
#: 找接替会话时只读会话记录开头这么多（首条提问在里面）
HEAD_BYTES = 64 << 10
ESC = "\x1b"
KEYS = {
    "enter": "\r", "esc": ESC, "tab": "\t", "shift-tab": f"{ESC}[Z", "up": f"{ESC}[A", "down": f"{ESC}[B",
    "left": f"{ESC}[D", "right": f"{ESC}[C", "ctrl-c": "\x03", "backspace": "\x7f",
    **{str(n): str(n) for n in range(10)},
}

def _alive(pid: int) -> bool:
    """进程是否还在。Windows 上不能用 os.kill(pid, 0)——那是直接结束进程，要用 OpenProcess 查退出码。"""
    if sys.platform == "win32":
        import ctypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(k32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259  # STILL_ACTIVE
        finally:
            k32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


TASK_STATUS = {"completed": "完成", "failed": "失败", "killed": "已停止"}


def _notice(text: str) -> dict[str, Any] | None:
    """Claude Code 注入的后台任务通知（<task-notification>）压成一行，不当成你发的消息。"""
    if not text.lstrip().startswith("<task-notification>"):
        return None
    tag = lambda name: (re.search(rf"<{name}>(.*?)</{name}>", text, re.S) or [None, ""])[1].strip()
    status, summary = tag("status"), " ".join(html.unescape(tag("summary")).split())
    summary = summary if len(summary) <= 160 else summary[:159] + "…"
    return {"kind": "result", "text": f"后台任务{TASK_STATUS.get(status, status)}：{summary}", "error": status == "failed"}


def _record_items(record: dict[str, Any], notices: bool = True) -> list[dict[str, Any]]:
    """会话记录的一行 → 消息条目（与本机对话同一结构）；子 agent、系统注入、元信息不显示。
    notices：把后台任务通知等转成一行说明（终端里这样显示；本机对话照原样显示为用户消息）。"""
    from lingnet.chat.claude_code import _dict_block_item, _visible, queued_blocks

    # 运行中插进来的用户消息记成 queued_command 附加记录，按用户消息显示
    queued = queued_blocks(record)
    if not queued and (record.get("type") not in ("user", "assistant") or record.get("isSidechain") or record.get("isMeta")):
        return []
    kind = "user" if queued else record["type"]
    content = queued or (record.get("message") or {}).get("content")
    ts = iso_ms(record.get("timestamp"))
    items = []
    for index, block in enumerate(content if isinstance(content, list) else [content]):
        item = _dict_block_item(kind, block)
        if notices and item and item["kind"] == "user":
            item = _notice(item["text"]) or item
        if item and _visible(item):
            if ts:
                item["ts"] = ts
            if item["kind"] in ("user", "text") and (mid := message_id(record.get("uuid"), index)):
                item["mid"] = mid
            items.append(item)
    return items


def _line_end(path: Path, size: int) -> int:
    """文件里最后一个完整行的结尾（最后一行可能还没写完）。"""
    pos = size
    with path.open("rb") as file:
        while pos > 0:
            step = min(CHUNK, pos)
            pos -= step
            file.seek(pos)
            cut = file.read(step).rfind(b"\n")
            if cut >= 0:
                return pos + cut + 1
    return 0


def _page(path: Path, end: int) -> tuple[int, list[dict[str, Any]]]:
    """从 end 往前按整行读，凑够 PAGE_ITEMS 条并退到一轮的开头（你发的消息），返回（起点偏移, 条目）。"""
    lines: list[tuple[int, list[dict[str, Any]]]] = []  # (行起点, 这一行的条目)，从旧到新
    pos, rest = end, b""
    with path.open("rb") as file:
        while pos > 0:
            step = min(CHUNK, pos)
            pos -= step
            file.seek(pos)
            rest = file.read(step) + rest
            cut = rest.find(b"\n") + 1 if pos > 0 else 0  # 块头可能是半行，留给下一块
            if pos > 0 and not cut:
                continue
            chunk, offset = [], pos + cut
            for raw in rest[cut:].splitlines(keepends=True):
                try:
                    record = json.loads(raw)
                except ValueError:
                    record = None
                chunk.append((offset, _record_items(record) if isinstance(record, dict) else []))
                offset += len(raw)
            rest = rest[:cut]
            lines = chunk + lines
            count = 0
            for index in range(len(lines) - 1, -1, -1):
                found = lines[index][1]
                count += len(found)
                if count >= PAGE_ITEMS * 4 or count >= PAGE_ITEMS and found and found[0]["kind"] == "user":
                    lines = lines[index:]
                    return lines[0][0], merge_thinking([item for _, found in lines for item in found])
    return 0, merge_thinking([item for _, found in lines for item in found])


def paste(text: str) -> str:
    return f"{ESC}[200~{text}{ESC}[201~"


def path_text(path: str, platform: str | None = None) -> str:
    """粘贴的图片路径：有空格时按各平台终端拖入文件的写法转义，Claude Code 才认得出是一个文件。"""
    if " " not in path:
        return path
    return f'"{path}"' if (platform or sys.platform) == "win32" else path.replace(" ", "\\ ")


class Terminals:
    def __init__(self, claude_dir: Path = CLAUDE_DIR, platform: str | None = None, store: Store | None = None):
        self.claude_dir = claude_dir
        self.platform = platform or sys.platform
        self.store = store
        self._paths: dict[str, Path] = {}
        #: 会话 → 首条提问（不会再变，读一次就记住）
        self._first: dict[str, str] = {}
        #: 终端组适配器，本平台没有终端组时为 None
        self.backend: TerminalBackend | None = create_backend(self.platform)

    @property
    def label(self) -> str:
        """页面上终端组的名字；空串表示本机没有终端组。"""
        return self.backend.label if self.backend else ""

    # ---------- 会话 ----------

    def list(self) -> list[dict[str, Any]]:
        """本机所有活着的交互式 CC 进程；在终端里的 control 非空，按终端里的顺序排在前面。"""
        items = []
        for file in (self.claude_dir / "sessions").glob("*.json") if (self.claude_dir / "sessions").is_dir() else []:
            try:
                data = json.loads(file.read_text("utf-8"))
                pid = int(data["pid"])
            except (OSError, ValueError, KeyError, TypeError):
                continue
            if data.get("kind") != "interactive" or not _alive(pid):
                continue
            items.append({
                "pid": pid, "session_id": data.get("sessionId") or "", "name": data.get("name") or "",
                "cwd": data.get("cwd") or "", "status": data.get("status") or "", "waiting_for": data.get("waitingFor") or "",
                "updated_at": data.get("statusUpdatedAt") or data.get("updatedAt") or data.get("startedAt") or 0,
                "started_at": data.get("startedAt") or 0, "entrypoint": data.get("entrypoint") or "",
                "iterm": "", "control": "",
            })
        if self.backend is None:
            return items
        items = self.backend.decorate(items)
        # 在终端里的排前面（保持适配器给的顺序），其余在后
        return sorted(items, key=lambda item: not item["control"])

    def find(self, session_id: str) -> dict[str, Any]:
        """会话所在的终端；不在终端里（已结束或是程序拉起的）时抛 NotInTerminal。"""
        for item in self.list():
            if item["session_id"] == session_id and item["control"]:
                return item
        raise NotInTerminal("这个会话不在终端里")

    def transcript(self, session_id: str) -> Path:
        path = self._paths.get(session_id)
        if path is None or not path.is_file():
            if not session_id or "/" in session_id or ".." in session_id:
                raise LookupError("会话 id 无效")
            path = next(iter((self.claude_dir / "projects").glob(f"*/{session_id}.jsonl")), None)
            if path is None:
                raise LookupError("还没有这个会话的记录")
            self._paths[session_id] = path
        return path

    def first_prompt(self, session_id: str) -> str:
        """会话的首条提问原文（JSON 文本）；还没有时返回空串（下次再读）。"""
        if session_id in self._first:
            return self._first[session_id]
        try:
            with self.transcript(session_id).open("rb") as file:
                head = file.read(HEAD_BYTES)
        except (LookupError, OSError):
            return ""
        for line in head.splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and record.get("type") == "user" and not record.get("isMeta") \
                    and not record.get("isSidechain"):
                text = json.dumps((record.get("message") or {}).get("content"), ensure_ascii=False)
                self._first[session_id] = text
                return text
        return ""

    def successor(self, session_id: str, live: list[dict[str, Any]]) -> dict[str, Any] | None:
        """接替这个会话的活会话：首条提问引用了它的交接文件 handoff/<id>.md（续流钩子接替、灵网换新都这么写）。"""
        marker = f"handoff/{session_id}.md"
        return next((item for item in live if item["session_id"] and item["session_id"] != session_id
                     and marker in self.first_prompt(item["session_id"])), None)

    def turn_failed(self, session_id: str) -> bool:
        """最近一轮是不是因 API 报错停下的（见 api_error_stopped）。"""
        try:
            return api_error_stopped(self.transcript(session_id))
        except LookupError:
            return False

    def _submit_once(self, request_id: str, payload: Any, operation: Callable[[], Any]) -> Any:
        if self.store is None:
            raise LingnetError('提交去重需要配置持久存储')
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        try:
            claim = self.store.claim_terminal_request(request_id, fingerprint)
        except ValueError as exc:
            raise LingnetError(str(exc)) from exc
        if claim['status'] == 'done':
            return claim['result']
        if claim['status'] != 'new':
            raise Uncertain('上次发送中途出错，不确定有没有进终端；先看一眼终端，确定没发出去再重发')
        try:
            result = operation()
        except (NotDelivered, LookupError):
            # 还没往终端输入就失败了：作废这次认领，同一编号可以直接重试
            self.store.finish_terminal_request(request_id, 'failed')
            raise
        except BaseException:
            self.store.finish_terminal_request(request_id, 'uncertain')
            raise
        self.store.finish_terminal_request(request_id, 'done', result)
        return result

    # ---------- 内容 ----------

    def items(self, session_id: str, after: int | None = None, before: int | None = None) -> dict[str, Any]:
        """after：只读这个字节偏移之后新写入的完整行，offset 是下次接着读的位置。
        都不传：最近一页；before：这个偏移之前的一页（往上翻时惰性加载）。start 是这页的起点，为 0 表示到头了。"""
        path = self.transcript(session_id)
        size = path.stat().st_size
        if after is None:
            end = _line_end(path, size) if before is None else min(before, size)
            start, items = _page(path, end)
            return {"items": items, "offset": end, "start": start, "size": size}
        start = 0 if after > size else after
        with path.open("rb") as file:
            file.seek(start)
            data = file.read(size - start)
        end = data.rfind(b"\n") + 1  # 最后一行可能还没写完，留到下次
        items: list[dict[str, Any]] = []
        for line in data[:end].splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict):
                items.extend(_record_items(record))
        return {"items": items, "offset": start + end, "size": size}

    # ---------- 终端 ----------

    def _control(self, session_id: str, action: str, parts: list[str] | None = None, submit: bool = False) -> str:
        item = self.find(session_id)
        assert self.backend is not None  # find 只返回在终端里的会话
        return self.backend.control(item, action, parts or [], submit)

    def screen(self, session_id: str) -> dict[str, Any]:
        lines = self._control(session_id, "screen").splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return {"text": "\n".join(lines[-SCREEN_LINES:])}

    def send(self, session_id: str, parts: list[dict[str, str]], submit: bool = True, request_id: str | None = None) -> None:
        """parts 按顺序：{"text": …} 括号粘贴文字，{"path": …} 粘贴图片文件路径（Claude Code 转成 [Image #N]）；submit 最后回车。
        会话不在终端里时抛 NotInTerminal（不自动恢复，网页上发消息走本机对话）。"""
        if request_id:
            return self._submit_once(request_id, ['send', session_id, parts, submit],
                                     lambda: self.send(session_id, parts, submit))
        pasted = self._pasted(parts)
        if not pasted and not submit:
            return
        self._control(session_id, "type", pasted, submit)

    def renew(self, session_id: str, prompt: str, wait: float = 2.0) -> None:
        """「换新」：同一个 iTerm2 标签里先 /clear 开新会话，再粘贴接替提示词。/clear 后会话 id 就变了，
        两步都按同一个终端标签发，不再按 id 找。"""
        item = self.find(session_id)
        assert self.backend is not None
        self.backend.control(item, "type", ["/clear"], True)
        time.sleep(wait)
        self.backend.control(item, "type", [paste(prompt)], True)

    def _pasted(self, parts: list[dict[str, str]]) -> list[str]:
        return [paste(path_text(part["path"], self.platform)) if part.get("path") else paste(part.get("text") or "")
                for part in parts if part.get("path") or part.get("text")]

    def key(self, session_id: str, key: str) -> None:
        if key not in KEYS:
            raise LingnetError(f"不支持的按键：{key}")
        self._control(session_id, "type", [KEYS[key]])
