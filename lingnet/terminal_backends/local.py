"""普通版：直接连接本地 CC，不依赖 iTerm2、Tabby 或其他终端应用。

Windows 复用原生控制台；macOS/Linux 用标准 PTY 承载从灵网创建的 CC。
外部 POSIX 终端中的 CC 只展示记录，不冒充具有可写入的 PTY 连接。
"""
from __future__ import annotations

import shutil
import subprocess
import threading
import uuid
from typing import Any

from lingnet.errors import LingnetError, NotDelivered
from .base import TerminalBackend


class LocalBackend(TerminalBackend):
    kind = 'local'
    label = '普通版'

    def __init__(self, platform: str):
        super().__init__(platform)
        self._pty = None
        self._lock = threading.Lock()

    def supported(self) -> bool:
        return self.platform in ('win32', 'darwin', 'linux')

    def decorate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        owned = self.owned()
        for item in items:
            control = ('console' if item['entrypoint'] == 'cli' else '') if self.platform == 'win32' else (
                'pty' if item['pid'] in owned else '')
            item.update(control=control, background=not control, iterm='')
        return sorted(items, key=lambda item: (item['background'], item['started_at']))

    def owned(self) -> set[int]:
        """本服务在 PTY 里拉起、还连着的 CC 进程。"""
        return self._pty.pids() if self._pty else set()

    def open(self, cwd: str, session_id: str | None = None, resume: bool = False) -> dict[str, Any]:
        """启动 CC：新会话用指定会话 ID；resume 时接着这个会话的记录继续（已结束会话的后台恢复）。"""
        exe = shutil.which('claude')
        if not exe:
            raise LingnetError('这台机器上找不到 claude 命令')
        session_id = session_id or str(uuid.uuid4())
        args = ['--resume' if resume else '--session-id', session_id]
        if self.platform == 'win32':
            proc = subprocess.Popen([exe, *args], cwd=cwd, creationflags=getattr(subprocess, 'CREATE_NEW_CONSOLE', 0))
            return {'pid': proc.pid, 'session_id': session_id}
        if not self.supported():
            raise LingnetError('普通版支持 Windows、macOS 和 Linux')
        with self._lock:
            if self._pty is None:
                from .posix_pty import PosixPTY
                self._pty = PosixPTY()
        return {'pid': self._pty.open(exe, cwd, args), 'session_id': session_id}

    def matches(self, item, token):
        # Windows 的 claude.cmd 和实际 CC 可以是不同 PID，会话 ID 是稳定身份；POSIX 的 PTY 进程就是 CC 本身。
        return item['session_id'] == token['session_id'] or (self.platform != 'win32' and item['pid'] == token.get('pid'))

    def control(self, item, action, parts, submit):
        if item['control'] == 'console' and self.platform == 'win32':
            from lingnet import winconsole
            return winconsole.call(item['pid'], action, parts, submit)
        if item['control'] == 'pty' and self._pty:
            return self._pty.control(item['pid'], action, parts, submit)
        raise NotDelivered('这个 CC 会话没有可用的本地终端连接，只能查看历史记录')
