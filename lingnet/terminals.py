"""CC 终端公共服务：发现会话、历史、显示名、图片与消息记录。

版本选择使用 terminal_mode：local（默认普通版）或 iterm2（macOS 专用联动版）。
操作系统只决定普通版的底层传输，不决定产品版本；适配器位于 terminal_backends/。
两块分开：版本只负责认领、操作已在跑的 CC；灵网自己拉起的 CC（新建会话、给已结束会话发消息时的后台恢复）
一律由普通版在后台无界面终端里跑，iTerm2 版不为它们开标签。
"""

from __future__ import annotations

import html
import hashlib
import json
import os
import re
import sys
import time
import threading
import uuid
import logging
from pathlib import Path
from typing import Any, Callable

from lingnet.chat.base import iso_ms, merge_thinking, message_id
from lingnet.errors import LingnetError, NotDelivered, Uncertain
from lingnet.store import Store
from lingnet.terminal_backends import create_backend, TerminalBackend

CLAUDE_DIR = Path.home() / ".claude"
#: 历史一页至少这么多条，并退到那一轮你发的消息为止（一轮不拆开）；一轮特别长时最多凑到 4 倍就停
PAGE_ITEMS = 120
#: 往前读会话记录的块大小
CHUNK = 1 << 20
#: 终端画面只回最后这么多行
SCREEN_LINES = 80
NEW_WAIT = 40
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
    from lingnet.chat.claude_code import _dict_block_item, _visible

    if record.get("type") not in ("user", "assistant") or record.get("isSidechain") or record.get("isMeta"):
        return []
    content = (record.get("message") or {}).get("content")
    ts = iso_ms(record.get("timestamp"))
    items = []
    for index, block in enumerate(content if isinstance(content, list) else [content]):
        item = _dict_block_item(record["type"], block)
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


class NotRunning(LookupError):
    """会话没有在跑的 CC 进程（已结束）；发消息时据此后台恢复。"""


def paste(text: str) -> str:
    return f"{ESC}[200~{text}{ESC}[201~"


def path_text(path: str, platform: str | None = None) -> str:
    """粘贴的图片路径：有空格时按各平台终端拖入文件的写法转义，Claude Code 才认得出是一个文件。"""
    if " " not in path:
        return path
    return f'"{path}"' if (platform or sys.platform) == "win32" else path.replace(" ", "\\ ")


class Terminals:
    def __init__(self, claude_dir: Path = CLAUDE_DIR, platform: str | None = None, store: Store | None = None,
                 mode: str | None = None, config: Callable[[], dict[str, Any]] | None = None):
        self.claude_dir = claude_dir
        self.platform = platform or sys.platform
        self.store = store
        self._paths: dict[str, Path] = {}
        self.mode = mode
        self.config = config or (lambda: {})
        self._backends: dict[str, TerminalBackend] = {}
        self._backend_lock = threading.Lock()
        self._history_cache: tuple[float, list[Any]] = (0.0, [])
        self._history_lock = threading.Lock()
        self._resume_lock = threading.Lock()

    def _get(self, kind: str) -> TerminalBackend:
        with self._backend_lock:
            if kind not in self._backends:
                self._backends[kind] = create_backend(kind, self.platform)
            return self._backends[kind]

    @property
    def backend(self) -> TerminalBackend:
        """所选版本：决定怎么认领、操作已在跑的 CC。"""
        return self._get(self.mode or self.config().get('terminal_mode', 'local'))

    @property
    def launcher(self) -> TerminalBackend:
        """灵网自己拉起 CC 用的普通版（后台无界面终端），与所选版本无关。"""
        return self._get('local')

    def describe(self) -> dict[str, Any]:
        return {**self.backend.describe(), 'modes': [self.backend.kind]}

    def available(self) -> bool:
        return self.backend.describe()['available']

    # ---------- 会话 ----------

    def list(self, include_closed: bool = False) -> list[dict[str, Any]]:
        """版本适配器决定排序和可操作性；公共层保留显示名和历史入口。"""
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
                "started_at": data.get("startedAt") or 0, "version": data.get("version") or "",
                "entrypoint": data.get("entrypoint") or "", "iterm": "", "control": "", "background": False,
            })
        backend = self.backend
        for item in items:
            item['backend'] = backend.kind
        items = backend.decorate(items)
        if backend.kind != 'local':
            # 灵网在后台拉起的 CC 不在所选版本的终端里，由普通版的 PTY 操作。
            owned = self.launcher.owned()
            for item in items:
                if item['pid'] in owned:
                    item.update(backend='local', control='pty', background=False, iterm='')
        return self._with_history(items, include_closed)

    def _with_history(self, items: list[dict[str, Any]], include_closed: bool) -> list[dict[str, Any]]:
        deleted = self.store.deleted_terminal_ids() if self.store else set()
        items = [item for item in items if item['session_id'] not in deleted]
        manual_ids = self.store.manual_terminal_ids() if self.store else set()
        for item in items:
            # 来源独立于进程状态：直接交互 CLI / iTerm2 标签属于人工任务，SDK 委托属于自动任务。
            item['manual'] = item['session_id'] in manual_ids or item['entrypoint'] == 'cli' or (
                item['control'] == 'iterm' and item['entrypoint'] != 'sdk-cli')
        if self.store:
            self.store.remember_terminals(items)
        if include_closed and self.store:
            known = {item['session_id'] for item in items}
            saved = {item['session_id']: item for item in self.store.terminal_sessions()}
            for sid, item in saved.items():
                # 旧目录只保存过人工交互终端和人工命名历史；兼容尚未登记来源的旧入口。
                item['manual'] = sid in manual_ids or bool(item.get('manual', item.get('entrypoint', '') != 'sdk-cli'))
            # 旧版本没有登记历史入口：通过 SDK 找回人工命名的会话，不混入自动化任务。
            from claude_agent_sdk import list_sessions
            with self._history_lock:
                stamp, infos = self._history_cache
                if time.monotonic() - stamp > 30:
                    try:
                        infos = list_sessions(limit=100)
                    except Exception:
                        # SDK 扫描只是补全信息，失败不能让已保存的人工会话列表消失。
                        logging.getLogger(__name__).warning('CC 历史扫描失败，沿用灵网保存的会话目录')
                    self._history_cache = (time.monotonic(), infos)
            for info in infos:
                if info.session_id in deleted or info.session_id in known or not (info.custom_title or info.session_id in saved):
                    continue
                saved[info.session_id] = {
                    **saved.get(info.session_id, {}), 'session_id': info.session_id,
                    'name': info.custom_title or saved[info.session_id]['name'], 'cwd': info.cwd or '',
                    'updated_at': info.last_modified,
                    'started_at': saved.get(info.session_id, {}).get('started_at') or info.created_at or info.last_modified,
                    'manual': saved.get(info.session_id, {}).get('manual', True),
                }
            closed = []
            for sid, item in saved.items():
                if sid in known:
                    continue
                closed.append({**item, 'pid': -int(hashlib.sha256(sid.encode()).hexdigest()[:12], 16),
                               'status': 'closed', 'control': '', 'background': False, 'history': True,
                               'iterm': '', 'waiting_for': '', 'version': '',
                               'entrypoint': item.get('entrypoint', ''), 'backend': self.backend.kind})
            self.store.remember_terminals(closed)
            items += sorted(closed, key=lambda item: item['updated_at'], reverse=True)
        return self._display_names(items)

    def delete(self, session_id: str) -> None:
        """显式删除灵网列表入口；不终止 CC，不删除其历史文件。重复删除幂等。"""
        if self.store is None:
            raise LingnetError('会话目录存储未配置')
        if session_id in self.store.deleted_terminal_ids():
            return
        if not any(item['session_id'] == session_id for item in self.list(include_closed=True)):
            raise LookupError('找不到这个终端会话')
        self.store.delete_terminal_entry(session_id)

    def _display_names(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        names = self.store.terminal_names() if self.store else {}
        for item in items:
            item['name'] = names.get(item['session_id'], item['name'])
        if self.store:
            manual = self.store.manual_terminal_ids()
            for item in items:
                item['manual'] = item['session_id'] in manual
        if self.backend.kind == 'local':
            # 运行结束也不改变人工任务所在分组和相对顺序。
            items.sort(key=lambda item: (not item.get('manual', False), item['started_at']))
        return items

    def rename(self, session_id: str, name: str) -> dict[str, str]:
        """设置灵网显示名，按 CC 会话 id 持久保存，优先于终端自动标题；不向 CC 发送命令。"""
        name = name.strip()
        if not name or len(name) > 200 or any(ord(c) < 32 for c in name):
            raise LingnetError('名称须为 1–200 个字符，不能含换行或控制字符')
        if not any(item['session_id'] == session_id for item in self.list(include_closed=True)):
            raise LookupError('找不到这个终端会话')
        if self.store is None:
            raise LingnetError('终端名称存储未配置')
        self.store.rename_terminal(session_id, name)
        return {'session_id': session_id, 'name': name}

    def find(self, session_id: str) -> dict[str, Any]:
        for item in self.list():
            if item["session_id"] == session_id:
                return item
        raise NotRunning("这个会话不在运行（可能已退出或换了会话）")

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

    def create(self, parts: list[dict[str, str]], request_id: str | None = None) -> dict[str, Any]:
        """在节点工作目录的后台终端里启动 CC（不论所选版本），再发第一个问题。"""
        if request_id:
            return self._submit_once(request_id, ['create', parts], lambda: self.create(parts))
        if not self.launcher.describe()['available']:
            raise LingnetError("找不到本地 claude 命令，无法新建会话")
        folder = Path(self.config().get('cwd') or Path.home()).expanduser()
        if not folder.is_dir():
            raise LingnetError(f'工作目录不存在：{folder}')
        session_id = str(uuid.uuid4())
        if self.store:
            stamp = int(time.time() * 1000)
            self.store.remember_manual_terminal({
                'session_id': session_id, 'name': '新会话', 'cwd': str(folder),
                'backend': 'local', 'started_at': stamp, 'updated_at': stamp,
            })
        # 先保存独立会话身份，再启动 CC；启动超时、进程退出均不撤销入口。
        found = self._launch(str(folder), session_id, resume=False)
        if found is None:
            raise LingnetError('已在后台启动 CC，但它没有按时登记，请检查 CC 启动状态')
        if parts:
            self._run(found, "type", self._pasted(parts), True)
        return found

    def _launch(self, cwd: str, session_id: str, resume: bool) -> dict[str, Any] | None:
        """后台终端里启动 CC，等它登记后返回会话；超时返回 None。"""
        token = self.launcher.open(cwd, session_id=session_id, resume=resume)
        deadline = time.monotonic() + NEW_WAIT
        while time.monotonic() < deadline:
            time.sleep(1)
            found = next((item for item in self.list() if self.launcher.matches(item, token)), None)
            if found:
                time.sleep(1.5)  # 等 CC 画完输入框再粘贴
                return found
        return None

    def _resume(self, session_id: str) -> dict[str, Any]:
        """已结束的会话收到新消息：在原工作目录后台恢复（claude --resume），不经过 iTerm2。"""
        with self._resume_lock:
            try:
                return self.find(session_id)  # 并发的另一个请求已经恢复好了
            except NotRunning:
                pass
            self.transcript(session_id)  # 没有记录就没法恢复
            saved = next((item for item in self.list(include_closed=True) if item['session_id'] == session_id), None)
            if saved is None:
                raise LookupError('找不到这个终端会话')
            folder = Path(saved.get('cwd') or self.config().get('cwd') or Path.home()).expanduser()
            if self.store and saved.get('name') and saved['name'] != '新会话' and session_id not in self.store.terminal_names():
                # 恢复后 CC 会重新登记标题；列表里看到的名字保持不变。
                self.store.rename_terminal(session_id, saved['name'])
            if not folder.is_dir():
                raise NotDelivered(f'会话的工作目录已不存在：{folder}')
            found = self._launch(str(folder), session_id, resume=True)
            if found is None:
                raise NotDelivered('后台恢复会话超时，CC 没有按时启动，消息没有发出')
            return found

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
        return self._run(self.find(session_id), action, parts or [], submit)

    def _run(self, item: dict[str, Any], action: str, parts: list[str], submit: bool) -> str:
        return self._get(item['backend']).control(item, action, parts, submit)

    def screen(self, session_id: str) -> dict[str, Any]:
        lines = self._control(session_id, "screen").splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return {"text": "\n".join(lines[-SCREEN_LINES:])}

    def send(self, session_id: str, parts: list[dict[str, str]], submit: bool = True, request_id: str | None = None) -> None:
        """parts 按顺序：{"text": …} 括号粘贴文字，{"path": …} 粘贴图片文件路径（Claude Code 转成 [Image #N]）；submit 最后回车。
        会话已结束时先在后台恢复再发。"""
        if request_id:
            return self._submit_once(request_id, ['send', session_id, parts, submit],
                                     lambda: self.send(session_id, parts, submit))
        pasted = self._pasted(parts)
        if not pasted and not submit:
            return
        try:
            self._control(session_id, "type", pasted, submit)
        except NotRunning:
            self._resume(session_id)
            self._control(session_id, "type", pasted, submit)

    def _pasted(self, parts: list[dict[str, str]]) -> list[str]:
        return [paste(path_text(part["path"], self.platform)) if part.get("path") else paste(part.get("text") or "")
                for part in parts if part.get("path") or part.get("text")]

    def key(self, session_id: str, key: str) -> None:
        if key not in KEYS:
            raise LingnetError(f"不支持的按键：{key}")
        self._control(session_id, "type", [KEYS[key]])
