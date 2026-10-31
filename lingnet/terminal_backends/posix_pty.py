"""普通版的 POSIX 传输；PTY 由系统提供，屏幕解析复用 pyte。

只在 macOS/Linux 普通版首次创建会话时加载。子进程自己取得控制终端，
避免在多线程服务中使用 preexec_fn；退出后释放 PTY，历史由上层保存。
"""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time

from lingnet.errors import LingnetError


class PosixPTY:
    def __init__(self):
        self._sessions: dict[int, tuple] = {}
        self._lock = threading.Lock()

    def open(self, executable: str, cwd: str, args: list[str] | None = None) -> int:
        import fcntl
        import pty
        import struct
        import termios
        import pyte

        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
        env = {**os.environ, 'TERM': 'xterm-256color'}
        env.pop('ITERM_SESSION_ID', None)
        try:
            proc = subprocess.Popen([sys.executable, '-m', __name__, '--child', executable, *(args or [])], cwd=cwd,
                                    stdin=slave, stdout=slave, stderr=slave, start_new_session=True, env=env)
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        screen = pyte.Screen(120, 40)
        # 终端查询必须应答，否则 CLI 可能一直等光标/设备状态。
        screen.write_process_input = lambda data: os.write(master, data.encode('utf8'))
        stream = pyte.ByteStream(screen)
        io_lock, screen_lock = threading.Lock(), threading.Lock()
        with self._lock:
            self._sessions[proc.pid] = (proc, master, screen, io_lock, screen_lock)

        def read():
            try:
                while data := os.read(master, 65536):
                    with screen_lock:
                        stream.feed(data)
            except OSError:
                pass  # 关闭 PTY 在 Linux 返回 EIO，在 macOS 返回 EOF。
            finally:
                os.close(master)
                proc.wait()
                with self._lock:
                    self._sessions.pop(proc.pid, None)

        threading.Thread(target=read, daemon=True, name=f'lingnet-pty-{proc.pid}').start()
        return proc.pid

    def pids(self) -> set[int]:
        with self._lock:
            return {pid for pid, (proc, *_) in self._sessions.items() if proc.poll() is None}

    def control(self, pid: int, action: str, parts: list[str], submit: bool) -> str:
        with self._lock:
            session = self._sessions.get(pid)
        if not session:
            raise LingnetError('本地 CC 终端已结束，历史记录仍然保留')
        _, fd, screen, io_lock, screen_lock = session
        if action == 'screen':
            with screen_lock:
                return '\n'.join(line.rstrip() for line in screen.display).rstrip()
        try:
            with io_lock:
                for part in [*parts, *(['\r'] if submit else [])]:
                    data = memoryview(part.encode('utf8'))
                    while data:
                        data = data[os.write(fd, data):]
                    time.sleep(.4)
        except OSError as exc:
            raise LingnetError('本地 CC 终端连接已断开') from exc
        return 'ok'


if __name__ == '__main__' and len(sys.argv) >= 3 and sys.argv[1] == '--child':
    import fcntl
    import termios
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
