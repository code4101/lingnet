"""终端镜像：把本机正在 iTerm2 里跑的 Claude Code 会话原样搬到网页上，看和操作都与终端对等。

- 有哪些会话：Claude Code 自己在 ~/.claude/sessions/<pid>.json 登记（会话 id、名字、状态 busy/idle/waiting），只取进程还活着的；
- 对话内容：会话记录 jsonl，按字节偏移增量读，和本机对话共用同一种消息条目；
- 当前画面与输入：按进程环境里的 ITERM_SESSION_ID 找到 iTerm2 会话，用 AppleScript 读画面、粘贴文字、按键。
  后台服务第一次这样做时 macOS 会弹窗请求“自动化 → iTerm”权限，允许一次即可。

只在 macOS + iTerm2 上可用；其他环境 available() 为 False。
"""

from __future__ import annotations

import html
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

from lingnet.chat.base import iso_ms, merge_thinking
from lingnet.errors import LingnetError

CLAUDE_DIR = Path.home() / ".claude"
#: 首次打开一个会话时给出的最近条目数（更早的不在镜像里翻）
TAIL_ITEMS = 300
#: 终端画面只回最后这么多行
SCREEN_LINES = 80
ESC = "\x1b"
KEYS = {
    "enter": "\r", "esc": ESC, "tab": "\t", "shift-tab": f"{ESC}[Z", "up": f"{ESC}[A", "down": f"{ESC}[B",
    "left": f"{ESC}[D", "right": f"{ESC}[C", "ctrl-c": "\x03", "backspace": "\x7f",
    **{str(n): str(n) for n in range(10)},
}

# 按 iTerm2 会话 id 找到会话后执行动作；参数走 argv，文字里有引号、换行都不用转义。
SCRIPT = """
on run argv
  set target to item 1 of argv
  set action to item 2 of argv
  with timeout of 8 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if unique id of s is target then
              if action is "screen" then return contents of s
              tell s to write text (item 3 of argv) newline no
              if action is "submit" then
                delay 0.3
                tell s to write text (ASCII character 13) newline no
              end if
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


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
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


class Terminals:
    def __init__(self, claude_dir: Path = CLAUDE_DIR):
        self.claude_dir = claude_dir
        self._paths: dict[str, Path] = {}

    def available(self) -> bool:
        return sys.platform == "darwin" and (self.claude_dir / "sessions").is_dir()

    # ---------- 会话 ----------

    def list(self) -> list[dict[str, Any]]:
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
            })
        iterm = _iterm_sessions([item["pid"] for item in items])
        for item in items:
            item["iterm"] = iterm.get(item["pid"], "")
        return sorted(items, key=lambda item: item["updated_at"], reverse=True)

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

    # ---------- 内容 ----------

    def items(self, session_id: str, after: int | None = None) -> dict[str, Any]:
        """after 为空：最近 TAIL_ITEMS 条；否则只读这个字节偏移之后新写入的完整行。返回新的偏移，下次接着读。"""
        path = self.transcript(session_id)
        size = path.stat().st_size
        start = 0 if after is None or after > size else after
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
        if after is None:
            items = merge_thinking(items)[-TAIL_ITEMS:]
        return {"items": items, "offset": start + end, "size": size}

    # ---------- 终端 ----------

    def _iterm(self, session_id: str, action: str, payload: str = "") -> str:
        target = self.find(session_id)["iterm"]
        if not target:
            raise LingnetError("这个会话不在 iTerm2 里运行，只能查看不能操作")
        try:
            proc = subprocess.run(["osascript", "-", target, action, payload], input=SCRIPT, capture_output=True,
                                  text=True, timeout=15)
        except subprocess.TimeoutExpired as exc:
            raise LingnetError("iTerm2 没有响应：可能有系统弹窗在等确认（自动化 → iTerm），请到 Mac 上处理") from exc
        if proc.returncode != 0:
            detail = proc.stderr.strip()
            if "-1743" in detail or "not allowed" in detail.lower() or "不允许" in detail:
                raise LingnetError("没有控制 iTerm2 的权限：系统设置 → 隐私与安全性 → 自动化 里允许灵网服务控制 iTerm")
            if "-1712" in detail:
                raise LingnetError("iTerm2 没有响应：可能有系统弹窗在等确认，请到 Mac 上处理")
            raise LingnetError(f"操作 iTerm2 失败：{detail[-300:]}")
        result = proc.stdout.rstrip("\n")
        if result == "missing":
            raise LingnetError("iTerm2 里找不到这个会话的窗口")
        return result

    def screen(self, session_id: str) -> dict[str, Any]:
        lines = self._iterm(session_id, "screen").splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return {"text": "\n".join(lines[-SCREEN_LINES:])}

    def send(self, session_id: str, text: str, submit: bool = True) -> None:
        """按粘贴送进输入框（括号粘贴：多行不会被当成多次回车），submit 再按回车发送。"""
        if not text and not submit:
            return
        payload = f"{ESC}[200~{text}{ESC}[201~" if text else ""
        self._iterm(session_id, "submit" if submit else "type", payload)

    def key(self, session_id: str, key: str) -> None:
        if key not in KEYS:
            raise LingnetError(f"不支持的按键：{key}")
        self._iterm(session_id, "type", KEYS[key])
