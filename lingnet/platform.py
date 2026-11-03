"""操作系统抽象：业务逻辑只依赖 Platform，平台差异收在各实现类里。"""

from __future__ import annotations

import os
import platform as _platform
import queue
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Callable


class Cancelled(Exception):
    """子进程被主动取消（已结束整棵进程树）。"""


class Platform(ABC):
    id: str = "generic"

    def describe(self) -> dict[str, Any]:
        return {"id": self.id, "os": _platform.system(), "release": _platform.release(),
                "arch": _platform.machine(), "hostname": socket.gethostname()}

    @abstractmethod
    def find_executable(self, name: str) -> str | None:
        """找 CLI 可执行文件；常驻服务的 PATH 往往不完整，实现类补充常见安装位置。"""

    @abstractmethod
    def notify(self, title: str, body: str) -> None:
        """给本机的人发一条系统通知；失败静默。"""

    def reveal(self, path: Path) -> None:
        """在本机的文件管理器里定位这个文件；做不到时静默。"""
        return None

    def resolve_command(self, command: list[str]) -> list[str]:
        """把命令改写成可以直接启动、参数原样传递的形式（Windows 绕开 .cmd 包装）。"""
        return command

    def popen_kwargs(self) -> dict[str, Any]:
        """启动子进程的附加参数：让子进程自成一组，超时或停止时能连同它拉起的进程一起结束。"""
        return {"start_new_session": True}

    def kill_tree(self, pid: int) -> None:
        try:
            os.killpg(pid, signal.SIGKILL)
        except (OSError, AttributeError):
            pass

    def run(self, command: list[str], *, input: str | None = None, cwd: Path | str | None = None,
            env: dict[str, str] | None = None, timeout: float | None = None,
            cancel: threading.Event | None = None, on_line: Callable[[str], None] | None = None,
            idle_timeout: float | None = None, stdin_queue: queue.Queue | None = None) -> subprocess.CompletedProcess:
        """跑完一个子进程（UTF-8 收发）；超时或 cancel 被置位时先结束整棵进程树，
        再分别抛 subprocess.TimeoutExpired / Cancelled。

        on_line：逐行读 stdout 并回调（流式输出的 AI 运行时用来报进度）；idle_timeout：连续这么久没有新输出才算卡死，
        一直有输出就一直跑。timeout 是总时长上限，None 不限。
        stdin_queue（需 on_line）：写完 input 后 stdin 不关，继续写队列里的文字，取到 None 才关——用于执行中插话。"""
        if on_line is not None:
            return self._run_streaming(command, input=input, cwd=cwd, env=env, timeout=timeout, cancel=cancel,
                                       on_line=on_line, idle_timeout=idle_timeout, stdin_queue=stdin_queue)
        command = self.resolve_command(command)
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace",
                                **self.popen_kwargs())
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            # 分小段等待，便于及时响应取消；input 只能在第一次 communicate 时传。
            step = 0.5 if cancel else None
            if deadline is not None:
                step = max(0.0, min(step or timeout, deadline - time.monotonic()))
            try:
                stdout, stderr = proc.communicate(input, timeout=step)
                break
            except subprocess.TimeoutExpired:
                input = None
                expired = deadline is not None and time.monotonic() >= deadline
                if expired or (cancel and cancel.is_set()):
                    self.kill_tree(proc.pid)
                    proc.kill()
                    proc.communicate()
                    if expired:
                        raise subprocess.TimeoutExpired(command, timeout) from None
                    raise Cancelled("已取消") from None
        return subprocess.CompletedProcess(command, proc.returncode, stdout, stderr)

    def _run_streaming(self, command: list[str], *, input: str | None, cwd: Path | str | None,
                       env: dict[str, str] | None, timeout: float | None, cancel: threading.Event | None,
                       on_line: Callable[[str], None], idle_timeout: float | None,
                       stdin_queue: queue.Queue | None = None) -> subprocess.CompletedProcess:
        command = self.resolve_command(command)
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace",
                                **self.popen_kwargs())
        lines: list[str] = []
        errors: list[str] = []
        last_output = [time.monotonic()]

        def feed() -> None:
            try:
                proc.stdin.write(input)
                proc.stdin.flush()
                while stdin_queue is not None and (item := stdin_queue.get()) is not None:
                    proc.stdin.write(item)
                    proc.stdin.flush()
                proc.stdin.close()
            except (OSError, ValueError):
                pass

        def read_stdout() -> None:
            for line in proc.stdout:
                last_output[0] = time.monotonic()
                lines.append(line)
                try:
                    on_line(line)
                except Exception:  # noqa: BLE001  进度回调出错不影响子进程
                    pass

        def read_stderr() -> None:
            for line in proc.stderr:
                errors.append(line)

        readers = [threading.Thread(target=fn, daemon=True) for fn in (read_stdout, read_stderr)]
        if input is not None:
            readers.append(threading.Thread(target=feed, daemon=True))
        for thread in readers:
            thread.start()
        started = time.monotonic()
        while proc.poll() is None:
            time.sleep(0.5)
            now = time.monotonic()
            expired = (timeout is not None and now - started >= timeout) or \
                (idle_timeout is not None and now - last_output[0] >= idle_timeout)
            if expired or (cancel and cancel.is_set()):
                if stdin_queue is not None:
                    stdin_queue.put(None)
                self.kill_tree(proc.pid)
                proc.kill()
                proc.wait()
                if expired:
                    raise subprocess.TimeoutExpired(command, idle_timeout if idle_timeout is not None else timeout) from None
                raise Cancelled("已取消") from None
        for thread in readers[:2]:
            thread.join(timeout=5)
        return subprocess.CompletedProcess(command, proc.returncode, "".join(lines), "".join(errors))


class GenericPlatform(Platform):
    def find_executable(self, name: str) -> str | None:
        return shutil.which(name)

    def notify(self, title: str, body: str) -> None:
        return None


class MacPlatform(Platform):
    id = "macos"
    SEARCH_DIRS = (Path.home() / ".local/bin", Path("/opt/homebrew/bin"), Path("/usr/local/bin"))
    #: 随桌面应用打包、不在 PATH 里的 CLI（Codex CLI 装在 ChatGPT.app 里）。
    APP_BUNDLED = {"codex": (Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
                             Path("/Applications/Codex.app/Contents/Resources/codex"))}

    def find_executable(self, name: str) -> str | None:
        candidates = [*(d / name for d in self.SEARCH_DIRS), *self.APP_BUNDLED.get(name, ())]
        return shutil.which(name) or next((str(p) for p in candidates if p.is_file()), None)

    def notify(self, title: str, body: str) -> None:
        script = f"display notification {_applescript_string(body[:200])} with title {_applescript_string(title[:80])}"
        try:
            subprocess.run(["osascript", "-e", script], capture_output=True, timeout=5, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass

    def reveal(self, path: Path) -> None:
        subprocess.run(["open", "-R", str(path)], capture_output=True, timeout=5, check=False)


class WindowsPlatform(Platform):
    id = "windows"

    def reveal(self, path: Path) -> None:
        subprocess.Popen(["explorer", f"/select,{path}"], creationflags=subprocess.CREATE_NO_WINDOW)
    EXTENSIONS = (".exe", ".cmd", ".bat")
    #: npm 生成的 .cmd 包装里指向真实脚本的那一段："%dp0%\node_modules\...\cli.js"
    NPM_SHIM_SCRIPT = re.compile(r'"%~?dp0%?\\?([^"%]+?\.(?:js|cjs|mjs))"', re.IGNORECASE)

    def search_dirs(self) -> list[Path]:
        dirs = [Path.home() / ".local" / "bin"]
        for var, sub in (("APPDATA", "npm"), ("LOCALAPPDATA", r"Microsoft\WinGet\Links")):
            if os.environ.get(var):
                dirs.append(Path(os.environ[var]) / sub)
        return dirs

    def find_executable(self, name: str) -> str | None:
        candidates = (d / f"{name}{ext}" for d in self.search_dirs() for ext in self.EXTENSIONS)
        found = shutil.which(name) or next((str(p) for p in candidates if p.is_file()), None)
        return self.unwrap_exe_shim(found) if found else None

    #: npm 包装直接指向原生程序："%dp0%\node_modules\...\claude.exe"
    NPM_SHIM_EXE = re.compile(r'"%~?dp0%?\\?([^"%]+?\.exe)"', re.IGNORECASE)

    def unwrap_exe_shim(self, path: str) -> str:
        """.cmd 包装若只是转调原生 .exe，就返回那个 .exe（claude-agent-sdk 拒绝经 cmd.exe 启动）。"""
        if not path.lower().endswith((".cmd", ".bat")):
            return path
        try:
            match = self.NPM_SHIM_EXE.search(Path(path).read_text(encoding="utf-8", errors="ignore"))
        except OSError:
            return path
        target = Path(path).parent.joinpath(*match.group(1).split("\\")) if match else None
        return str(target) if target and target.is_file() else path

    def notify(self, title: str, body: str) -> None:
        return None

    def resolve_command(self, command: list[str]) -> list[str]:
        # .cmd 经 cmd.exe 解释，参数里的引号、换行、% 和 ^ 会被改写；npm 包装改成直接用 node 跑脚本。
        if not command or not command[0].lower().endswith((".cmd", ".bat")):
            return command
        shim = Path(command[0])
        try:
            match = self.NPM_SHIM_SCRIPT.search(shim.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            match = None
        if not match:
            return command
        script = shim.parent / match.group(1).replace("\\", "/")
        node = shim.parent / "node.exe"
        node_path = str(node) if node.is_file() else shutil.which("node")
        if not script.is_file() or not node_path:
            return command
        return [node_path, str(script), *command[1:]]

    def popen_kwargs(self) -> dict[str, Any]:
        # CREATE_NO_WINDOW only controls this process. Pass SW_HIDE as well so
        # console children that inherit startup information stay off the desktop.
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = subprocess.SW_HIDE
        return {"creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
                "startupinfo": startupinfo}

    def kill_tree(self, pid: int) -> None:
        try:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True, timeout=15, check=False,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        except (OSError, subprocess.TimeoutExpired):
            pass


def _applescript_string(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def current_platform() -> Platform:
    if sys.platform == "darwin":
        return MacPlatform()
    if sys.platform == "win32":
        return WindowsPlatform()
    return GenericPlatform()
