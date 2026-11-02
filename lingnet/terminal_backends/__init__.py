"""终端组适配器：按平台自动选，不做配置。darwin → iTerm2，win32 → 控制台，其他系统没有终端组。"""
from __future__ import annotations

from .base import TerminalBackend
from .console import ConsoleBackend
from .iterm2 import ITerm2Backend


def create_backend(platform: str) -> TerminalBackend | None:
    if platform == 'darwin':
        return ITerm2Backend(platform)
    if platform == 'win32':
        return ConsoleBackend(platform)
    return None


__all__ = ['ConsoleBackend', 'ITerm2Backend', 'TerminalBackend', 'create_backend']
