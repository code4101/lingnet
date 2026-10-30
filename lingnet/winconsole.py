"""Windows 控制台：附着到另一个进程（终端里运行的 claude）的控制台，读屏幕、写按键。

一个进程只能附着一个控制台，所以每次操作单独起一个无控制台的子进程（python -m lingnet.winconsole）去做，
参数和结果都走管道 JSON。按键逐字写成 KEY_EVENT；转义序列（括号粘贴、方向键）也按字符写入，
Claude Code（Node 的 tty）把它们当作终端输入解析，与在 Windows Terminal 里粘贴、按键一致。
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from typing import Any

from lingnet.errors import LingnetError

DETACHED_PROCESS = 0x00000008
CREATE_NO_WINDOW = 0x08000000
PART_DELAY = 0.4


def call(pid: int, action: str, parts: list[str], submit: bool = False) -> str:
    """在本机（Windows）起辅助进程附着 pid 的控制台执行 screen / type。"""
    request = json.dumps({"pid": pid, "action": action, "parts": parts, "submit": submit}, ensure_ascii=False)
    try:
        proc = subprocess.run([sys.executable, "-m", "lingnet.winconsole"], input=request.encode("utf-8"),
                              capture_output=True, timeout=20 + len(parts), creationflags=DETACHED_PROCESS)
    except subprocess.TimeoutExpired as exc:
        raise LingnetError("操作控制台超时") from exc
    try:
        reply = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
    except ValueError:
        reply = {}
    if not reply.get("ok"):
        detail = reply.get("error") or proc.stderr.decode("utf-8", "replace")[-300:] or f"退出码 {proc.returncode}"
        raise LingnetError(f"操作控制台失败：{detail}")
    return reply.get("result", "")


# ---------- 以下在辅助进程里运行（仅 Windows） ----------

def _api():
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)

    class COORD(ctypes.Structure):
        _fields_ = [("X", wintypes.SHORT), ("Y", wintypes.SHORT)]

    class SMALL_RECT(ctypes.Structure):
        _fields_ = [("Left", wintypes.SHORT), ("Top", wintypes.SHORT), ("Right", wintypes.SHORT), ("Bottom", wintypes.SHORT)]

    class CONSOLE_SCREEN_BUFFER_INFO(ctypes.Structure):
        _fields_ = [("dwSize", COORD), ("dwCursorPosition", COORD), ("wAttributes", wintypes.WORD),
                    ("srWindow", SMALL_RECT), ("dwMaximumWindowSize", COORD)]

    class CHAR_INFO(ctypes.Structure):
        _fields_ = [("Char", wintypes.WCHAR), ("Attributes", wintypes.WORD)]

    class KEY_EVENT_RECORD(ctypes.Structure):
        _fields_ = [("bKeyDown", wintypes.BOOL), ("wRepeatCount", wintypes.WORD), ("wVirtualKeyCode", wintypes.WORD),
                    ("wVirtualScanCode", wintypes.WORD), ("uChar", wintypes.WCHAR), ("dwControlKeyState", wintypes.DWORD)]

    class EVENT(ctypes.Union):
        _fields_ = [("KeyEvent", KEY_EVENT_RECORD), ("_pad", ctypes.c_byte * 16)]

    class INPUT_RECORD(ctypes.Structure):
        _fields_ = [("EventType", wintypes.WORD), ("Event", EVENT)]

    k32.CreateFileW.restype = wintypes.HANDLE
    return ctypes, k32, COORD, SMALL_RECT, CONSOLE_SCREEN_BUFFER_INFO, CHAR_INFO, KEY_EVENT_RECORD, INPUT_RECORD


#: 写按键时这几个字符带上对应的虚拟键码，其余字符只给 Unicode
VK = {"\r": 0x0D, "\x1b": 0x1B, "\t": 0x09, "\x7f": 0x08, "\b": 0x08}


def _open(k32, name: str):
    handle = k32.CreateFileW(name, 0xC0000000, 3, None, 3, 0, None)  # 读写、共享读写、OPEN_EXISTING
    if not handle or handle in (-1, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF):
        raise OSError(f"打开 {name} 失败")
    return handle


def _screen(ctypes, k32, COORD, SMALL_RECT, CSBI, CHAR_INFO) -> str:
    out = _open(k32, "CONOUT$")
    info = CSBI()
    if not k32.GetConsoleScreenBufferInfo(out, ctypes.byref(info)):
        raise OSError("读取控制台信息失败")
    width, top, bottom = info.dwSize.X, info.srWindow.Top, info.srWindow.Bottom
    lines = []
    row = (CHAR_INFO * width)()
    for y in range(top, bottom + 1):
        region = SMALL_RECT(0, y, width - 1, y)
        if not k32.ReadConsoleOutputW(out, row, COORD(width, 1), COORD(0, 0), ctypes.byref(region)):
            raise OSError("读取控制台内容失败")
        # 全角字占两格，第二格（COMMON_LVB_TRAILING_BYTE）跳过
        lines.append("".join(cell.Char for cell in row if not cell.Attributes & 0x0200).rstrip())
    return "\n".join(lines)


def _type(ctypes, k32, KEY_EVENT_RECORD, INPUT_RECORD, parts: list[str], submit: bool) -> None:
    handle = _open(k32, "CONIN$")

    def write(text: str) -> None:
        records = (INPUT_RECORD * (len(text) * 2))()
        for index, char in enumerate(text):
            ctrl = 0x0008 if char == "\x03" else 0  # LEFT_CTRL_PRESSED
            vk = 0x43 if char == "\x03" else VK.get(char, 0)
            for offset, down in ((0, True), (1, False)):
                record = records[index * 2 + offset]
                record.EventType = 0x0001  # KEY_EVENT
                record.Event.KeyEvent = KEY_EVENT_RECORD(down, 1, vk, 0, char, ctrl)
        written = ctypes.c_ulong()
        if not k32.WriteConsoleInputW(handle, records, len(records), ctypes.byref(written)):
            raise OSError("写入控制台失败")

    for part in parts:
        write(part)
        time.sleep(PART_DELAY)
    if submit:
        write("\r")


def _main() -> None:
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    try:
        ctypes, k32, COORD, SMALL_RECT, CSBI, CHAR_INFO, KEY_EVENT_RECORD, INPUT_RECORD = _api()
        k32.FreeConsole()
        if not k32.AttachConsole(int(request["pid"])):
            raise OSError(f"附着控制台失败（错误码 {ctypes.get_last_error()}）")
        if request["action"] == "screen":
            result: Any = _screen(ctypes, k32, COORD, SMALL_RECT, CSBI, CHAR_INFO)
        else:
            _type(ctypes, k32, KEY_EVENT_RECORD, INPUT_RECORD, request.get("parts") or [], bool(request.get("submit")))
            result = "ok"
        reply = {"ok": True, "result": result}
    except (OSError, KeyError, ValueError) as exc:
        reply = {"ok": False, "error": str(exc)}
    sys.stdout.buffer.write(json.dumps(reply, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    _main()
