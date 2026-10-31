"""终端镜像：把本机正在运行的 Claude Code 交互会话原样搬到网页上，看和操作都与终端对等。

- 有哪些会话：Claude Code 自己在 ~/.claude/sessions/<pid>.json 登记（会话 id、名字、状态 busy/idle/waiting），只取进程还活着的；
  顺序与终端一致：macOS 按 iTerm2 的窗口、标签顺序，Windows 按开启先后。
- 对话内容：会话记录 jsonl，按字节偏移增量读，和本机对话共用同一种消息条目；
- 读画面、输入、按键：
  - macOS：按进程环境里的 ITERM_SESSION_ID 找到 iTerm2 会话，用 AppleScript 读画面、写入。后台服务第一次这样做时
    macOS 会弹窗请求“自动化 → iTerm”权限，允许一次即可。
  - Windows：附着到 claude 进程的控制台（winconsole.py），读屏幕缓冲区、写入按键事件；程序拉起的（sdk-cli）会话没有控制台，只能查看。
- 文字按括号粘贴写入（多行不会提前回车）；图片先传到本机，再单独粘贴文件路径，Claude Code 会把它转成 [Image #N]，与在终端里粘贴图片一样。
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from lingnet.chat.base import iso_ms, merge_thinking
from lingnet.errors import LingnetError

CLAUDE_DIR = Path.home() / ".claude"
#: 历史一页至少这么多条，并退到那一轮你发的消息为止（一轮不拆开）；一轮特别长时最多凑到 4 倍就停
PAGE_ITEMS = 120
#: 往前读会话记录的块大小
CHUNK = 1 << 20
#: 终端画面只回最后这么多行
SCREEN_LINES = 80
ESC = "\x1b"
KEYS = {
    "enter": "\r", "esc": ESC, "tab": "\t", "shift-tab": f"{ESC}[Z", "up": f"{ESC}[A", "down": f"{ESC}[B",
    "left": f"{ESC}[D", "right": f"{ESC}[C", "ctrl-c": "\x03", "backspace": "\x7f",
    **{str(n): str(n) for n in range(10)},
}

# 按 iTerm2 会话 id 找到会话后执行动作；参数走 argv，文字里有引号、换行都不用转义。
# argv：会话 id、screen|type、是否回车（1/0）、要依次粘贴的若干段（段间稍停，等 Claude Code 把图片路径转成标签）。
SCRIPT = """
on run argv
  set target to item 1 of argv
  with timeout of 8 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if unique id of s is target then
              if item 2 of argv is "screen" then return contents of s
              repeat with i from 4 to count of argv
                tell s to write text (item i of argv) newline no
                delay 0.4
              end repeat
              if item 3 of argv is "1" then tell s to write text (ASCII character 13) newline no
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "missing"
end run
"""
# iTerm2 里所有会话按窗口、标签、分屏的顺序，带标签标题（与 iTerm2 侧栏显示的一致）。
# 分隔符先取出来：在 tell iTerm2 里 tab 指的是标签页，不是制表符。
ORDER_SCRIPT = """
set out to ""
set sep to ASCII character 9
with timeout of 5 seconds
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          set out to out & (unique id of s) & sep & (name of s) & linefeed
        end repeat
      end repeat
    end repeat
  end tell
end timeout
return out
"""
# 新建会话：在最前面的 iTerm2 窗口里按默认配置开新标签（配置里自己会启动 claude），不把 iTerm2 切到前台。
NEW_SCRIPT = """
with timeout of 8 seconds
  tell application "iTerm2"
    if (count of windows) is 0 then
      return unique id of current session of (create window with default profile)
    end if
    tell current window to return unique id of current session of (create tab with default profile)
  end tell
end timeout
"""
#: 新会话等 Claude Code 启动登记的最长时间（秒）
NEW_WAIT = 40
#: 新建结束（成功或失败）后结果保留这么久（秒），供页面取走
CREATING_KEEP = 120

def _tab_title(name: str) -> str:
    """iTerm2 标签标题「✳ hf 采集 (claude)」去掉前面的状态符号和末尾的「(claude)」。"""
    name = re.sub(r"\s*\(claude\)\s*$", "", name.strip())
    return re.sub(r"^[^\w\s]+\s+", "", name).strip()


ORDER_TTL = 5.0
#: 还没起名的新标签标题，用 Claude Code 自己登记的名字
GENERIC_TITLES = {"", "Chat", "Claude Code"}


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


def _iterm_sessions(pids: list[int]) -> dict[int, str]:
    """各 claude 进程环境里的 ITERM_SESSION_ID（w0t3p0:UUID）取 UUID；不在 iTerm2 里跑的没有。一次 ps 查完。"""
    if not pids:
        return {}
    try:
        out = subprocess.run(["ps", "-E", "-o", "pid=,command=", "-p", ",".join(map(str, pids))], capture_output=True,
                             timeout=5).stdout.decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired):
        return {}
    found = {}
    for line in out.splitlines():
        head, _, rest = line.strip().partition(" ")
        for part in rest.split():
            if part.startswith("ITERM_SESSION_ID=") and head.isdigit():
                found[int(head)] = part.split("=", 1)[1].split(":", 1)[-1]
    return found


TASK_STATUS = {"completed": "完成", "failed": "失败", "killed": "已停止"}


def _notice(text: str) -> dict[str, Any] | None:
    """Claude Code 注入的后台任务通知（<task-notification>）压成一行，不当成你发的消息。"""
    if not text.lstrip().startswith("<task-notification>"):
        return None
    tag = lambda name: (re.search(rf"<{name}>(.*?)</{name}>", text, re.S) or [None, ""])[1].strip()
    status, summary = tag("status"), " ".join(html.unescape(tag("summary")).split())
    summary = summary if len(summary) <= 160 else summary[:159] + "…"
    return {"kind": "result", "text": f"后台任务{TASK_STATUS.get(status, status)}：{summary}", "error": status == "failed"}


def _record_items(record: dict[str, Any]) -> list[dict[str, Any]]:
    """会话记录的一行 → 消息条目（与本机对话同一结构）；子 agent、系统注入、元信息不显示。"""
    from lingnet.chat.claude_code import _dict_block_item, _visible

    if record.get("type") not in ("user", "assistant") or record.get("isSidechain") or record.get("isMeta"):
        return []
    content = (record.get("message") or {}).get("content")
    ts = iso_ms(record.get("timestamp"))
    items = []
    for block in content if isinstance(content, list) else [content]:
        item = _dict_block_item(record["type"], block)
        if item and item["kind"] == "user":
            item = _notice(item["text"]) or item
        if item and _visible(item):
            if ts:
                item["ts"] = ts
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


def path_text(path: str) -> str:
    """粘贴的图片路径：有空格时按各平台终端拖入文件的写法转义，Claude Code 才认得出是一个文件。"""
    if " " not in path:
        return path
    return f'"{path}"' if sys.platform == "win32" else path.replace(" ", "\\ ")


class Terminals:
    def __init__(self, claude_dir: Path = CLAUDE_DIR, platform: str | None = None):
        self.claude_dir = claude_dir
        self.platform = platform or sys.platform
        self._paths: dict[str, Path] = {}
        self._order: tuple[float, list[tuple[str, str]]] = (0.0, [])
        #: 后台正在新建的会话：token → {pid, session_id, error, done}
        self._creating: dict[str, dict[str, Any]] = {}

    def available(self) -> bool:
        return self.platform in ("darwin", "win32") and (self.claude_dir / "sessions").is_dir()

    # ---------- 会话 ----------

    def list(self) -> list[dict[str, Any]]:
        """control：iterm / console 可操作，空为只能查看。background：不在终端里（程序拉起的、标签已关掉的），排在最后。
        名字优先用终端标签标题，与 iTerm2 侧栏一致。"""
        items = []
        for file in (self.claude_dir / "sessions").glob("*.json") if self.available() else []:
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
        if self.platform == "darwin":
            iterm = _iterm_sessions([item["pid"] for item in items])
            tabs = self._iterm_order()
            order = {uuid: index for index, (uuid, _) in enumerate(tabs)}
            titles = dict(tabs)
            for item in items:
                uuid = iterm.get(item["pid"], "")
                # 标签已关掉的、程序拉起的（sdk-cli，会从父进程继承 ITERM_SESSION_ID），都不算在终端里
                live = uuid in order and item["entrypoint"] in ("cli", "")
                item.update(iterm=uuid if live else "", control="iterm" if live else "", background=not live)
                title = _tab_title(titles.get(uuid, ""))
                item["name"] = title if title not in GENERIC_TITLES else item["name"] or title
            return sorted(items, key=lambda item: (order.get(item["iterm"], len(order)), item["started_at"]))
        for item in items:
            item["control"] = "console" if item["entrypoint"] == "cli" else ""
            item["background"] = not item["control"]
        return sorted(items, key=lambda item: (item["background"], item["started_at"]))

    def _iterm_order(self) -> list[tuple[str, str]]:
        """iTerm2 各会话（id, 标签标题），按窗口、标签顺序；短暂缓存，读不到时沿用上次的。"""
        cached_at, order = self._order
        if time.monotonic() - cached_at < ORDER_TTL:
            return order
        try:
            proc = subprocess.run(["osascript", "-"], input=ORDER_SCRIPT, capture_output=True, text=True, timeout=10)
            if proc.returncode == 0:
                order = [(line.split("\t", 1) + [""])[:2] for line in proc.stdout.splitlines() if line.strip()]
                order = [(uuid.strip(), title) for uuid, title in order]
        except (OSError, subprocess.TimeoutExpired):
            pass
        self._order = (time.monotonic(), order)
        return order

    def find(self, session_id: str) -> dict[str, Any]:
        for item in self.list():
            if item["session_id"] == session_id:
                return item
        raise LookupError("这个会话不在运行（可能已退出或换了会话）")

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

    def create(self, parts: list[dict[str, str]]) -> dict[str, Any]:
        """新开一个 Claude Code 会话并把第一个问题发进去：macOS 是 iTerm2 按默认配置开的新标签，
        Windows 是在最近交互会话的目录开新控制台窗口。开标签、等启动登记、发问题都在后台做，这里立刻返回
        {token}；进度在 creating() 里查，成功后带上会话的 pid / session_id，失败带 error。"""
        if self.platform == "win32":
            if not shutil.which("claude"):
                raise LingnetError("这台机器上找不到 claude 命令")
        elif self.platform != "darwin":
            raise LingnetError("只有 macOS 和 Windows 上能新建终端会话")
        self._prune_creating()
        token = uuid.uuid4().hex[:12]
        entry = {"token": token, "started_at": int(time.time() * 1000), "pid": None, "session_id": "", "error": "",
                 "done": False}
        self._creating[token] = entry
        threading.Thread(target=self._create, args=(entry, parts), daemon=True, name="lingnet-new-terminal").start()
        return {"token": token}

    def creating(self) -> list[dict[str, Any]]:
        self._prune_creating()
        return [dict(entry) for entry in self._creating.values()]

    def _prune_creating(self) -> None:
        cutoff = time.time() * 1000 - CREATING_KEEP * 1000
        for token in [t for t, e in self._creating.items() if e["done"] and e["started_at"] < cutoff]:
            self._creating.pop(token, None)

    def _create(self, entry: dict[str, Any], parts: list[dict[str, str]]) -> None:
        try:
            found = self._open_and_send(parts)
            entry.update(pid=found["pid"], session_id=found["session_id"])
        except Exception as exc:  # noqa: BLE001 - 后台线程的错误交给页面显示
            entry["error"] = str(exc) or type(exc).__name__
        finally:
            entry["done"] = True

    def _open_and_send(self, parts: list[dict[str, str]]) -> dict[str, Any]:
        known = {item["pid"] for item in self.list()}
        if self.platform == "darwin":
            uuid_ = self._osascript(NEW_SCRIPT, [])
            match = lambda item: item["iterm"] == uuid_
        else:
            exe = shutil.which("claude")
            if not exe:
                raise LingnetError("这台机器上找不到 claude 命令")
            # 和 iTerm2 沿用当前标签目录一样：在最近开的交互会话的目录里开（已信任过，不会卡在“信任此目录”上）
            recent = max((item for item in self.list() if item["control"]), key=lambda item: item["started_at"], default=None)
            folder = Path(recent["cwd"]) if recent and Path(recent["cwd"]).is_dir() else Path.home()
            subprocess.Popen([exe], cwd=folder, creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
            match = lambda item: item["pid"] not in known and item["control"] == "console"
        deadline = time.monotonic() + NEW_WAIT
        while time.monotonic() < deadline:
            time.sleep(1)
            self._order = (0.0, self._order[1])  # 新标签要马上出现在顺序里
            found = next((item for item in self.list() if match(item)), None)
            if found:
                time.sleep(1.5)  # 登记后界面还要一会儿才能接收输入
                if parts:
                    self.send(found["session_id"], parts)
                return found
        raise LingnetError("新会话开好了，但 Claude Code 没有按时启动；请到终端里看一下")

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
        if item["control"] == "iterm":
            return self._iterm(item["iterm"], action, parts or [], submit)
        if item["control"] == "console":
            from lingnet import winconsole
            return winconsole.call(item["pid"], action, parts or [], submit)
        raise LingnetError("这个会话不是在终端里开的（如程序调用的），只能查看不能操作")

    def _iterm(self, target: str, action: str, parts: list[str], submit: bool) -> str:
        result = self._osascript(SCRIPT, [target, action, "1" if submit else "0", *parts])
        if result == "missing":
            raise LingnetError("iTerm2 里找不到这个会话的窗口")
        return result

    @staticmethod
    def _osascript(script: str, argv: list[str]) -> str:
        try:
            proc = subprocess.run(["osascript", "-", *argv], input=script, capture_output=True, text=True,
                                  timeout=15 + len(argv))
        except subprocess.TimeoutExpired as exc:
            raise LingnetError("iTerm2 没有响应：可能有系统弹窗在等确认（自动化 → iTerm），请到 Mac 上处理") from exc
        if proc.returncode != 0:
            detail = proc.stderr.strip()
            if "-1743" in detail or "not allowed" in detail.lower() or "不允许" in detail:
                raise LingnetError("没有控制 iTerm2 的权限：系统设置 → 隐私与安全性 → 自动化 里允许灵网服务控制 iTerm")
            if "-1712" in detail:
                raise LingnetError("iTerm2 没有响应：可能有系统弹窗在等确认，请到 Mac 上处理")
            raise LingnetError(f"操作 iTerm2 失败：{detail[-300:]}")
        return proc.stdout.rstrip("\n")

    def screen(self, session_id: str) -> dict[str, Any]:
        lines = self._control(session_id, "screen").splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return {"text": "\n".join(lines[-SCREEN_LINES:])}

    def send(self, session_id: str, parts: list[dict[str, str]], submit: bool = True) -> None:
        """parts 按顺序：{"text": …} 括号粘贴文字，{"path": …} 粘贴图片文件路径（Claude Code 转成 [Image #N]）；submit 最后回车。"""
        pasted = [paste(path_text(part["path"])) if part.get("path") else paste(part.get("text") or "")
                  for part in parts if part.get("path") or part.get("text")]
        if not pasted and not submit:
            return
        self._control(session_id, "type", pasted, submit)

    def key(self, session_id: str, key: str) -> None:
        if key not in KEYS:
            raise LingnetError(f"不支持的按键：{key}")
        self._control(session_id, "type", [KEYS[key]])
