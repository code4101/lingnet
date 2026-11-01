"""iTerm2 联动专用版：标签顺序、标题、AppleScript 输入均封装在此。"""
from __future__ import annotations
import subprocess
import re
import time
from typing import Any
from lingnet.errors import LingnetError, NotDelivered
from .base import TerminalBackend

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

def _tab_title(name: str) -> str:
    """iTerm2 标签标题「✳ hf 采集 (claude)」去掉前面的状态符号和末尾的「(claude)」。"""
    name = re.sub(r"\s*\(claude\)\s*$", "", name.strip())
    return re.sub(r"^[^\w\s]+\s+", "", name).strip()


ORDER_TTL = 5.0
#: 还没起名的新标签标题，用 Claude Code 自己登记的名字
GENERIC_TITLES = {"", "Chat", "Claude Code"}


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


class ITerm2Backend(TerminalBackend):
    kind = "iterm2"
    label = "iTerm2 联动版"

    def __init__(self, platform: str):
        super().__init__(platform)
        self._order = (0.0, [])

    def supported(self) -> bool:
        return self.platform == "darwin"

    def decorate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not self.supported():
            for item in items:
                item.update(iterm='', control='', background=True)
            return items
        iterm = _iterm_sessions([item["pid"] for item in items])
        tabs = self.order()
        order = {uuid: index for index, (uuid, _) in enumerate(tabs)}
        titles = dict(tabs)
        for item in items:
            uuid = iterm.get(item["pid"], "")
            live = uuid in order and item["entrypoint"] in ("cli", "")
            item.update(iterm=uuid if live else "", control="iterm" if live else "", background=not live)
            title = _tab_title(titles.get(uuid, ""))
            item["name"] = title if title not in GENERIC_TITLES else item["name"] or title
        return sorted(items, key=lambda item: (order.get(item["iterm"], len(order)), item["started_at"]))

    def order(self):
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

    def open(self, cwd: str, session_id: str | None = None) -> dict[str, Any]:
        if not self.supported():
            raise LingnetError("iTerm2 联动版只支持 macOS；其他平台请选择普通版")
        uuid = self.osascript(NEW_SCRIPT, [])
        self._order = (0.0, self._order[1])
        return {"iterm": uuid}

    def matches(self, item: dict[str, Any], token: dict[str, Any]) -> bool:
        self._order = (0.0, self._order[1])
        return item["iterm"] == token["iterm"]

    def control(self, item, action, parts, submit):
        if item["control"] != "iterm":
            raise NotDelivered("这个会话没有关联到 iTerm2 标签，只能查看")
        result = self.osascript(SCRIPT, [item["iterm"], action, "1" if submit else "0", *parts])
        if result == "missing":
            raise NotDelivered("iTerm2 里找不到这个会话的窗口")
        return result

    @staticmethod
    def osascript(script: str, argv: list[str]) -> str:
        try:
            proc = subprocess.run(["osascript", "-", *argv], input=script, capture_output=True, text=True, timeout=15 + len(argv))
        except subprocess.TimeoutExpired as exc:
            raise LingnetError("iTerm2 没有响应，请检查 Mac 上是否有自动化权限弹窗") from exc
        if proc.returncode != 0:
            detail = proc.stderr.strip()
            if "-1743" in detail or "not allowed" in detail.lower() or "不允许" in detail:
                raise NotDelivered("没有控制 iTerm2 的权限，请在 Mac 的自动化设置中允许灵网控制 iTerm")
            if "-1728" in detail or "-1712" in detail:  # 找不到对象 / 应用没响应：脚本没走到输入那一步
                raise NotDelivered(f"操作 iTerm2 失败：{detail[-300:]}")
            raise LingnetError(f"操作 iTerm2 失败：{detail[-300:]}")
        return proc.stdout.rstrip("\n")
