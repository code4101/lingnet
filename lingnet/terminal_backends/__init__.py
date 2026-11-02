"""终端组适配器：只有 macOS 有（镜像 iTerm2 标签），其他系统没有终端组，手动开的 CC 归入自动组。"""
from __future__ import annotations

from .base import TerminalBackend
from .iterm2 import ITerm2Backend


def create_backend(platform: str) -> TerminalBackend | None:
    return ITerm2Backend(platform) if platform == 'darwin' else None


__all__ = ['ITerm2Backend', 'TerminalBackend', 'create_backend']
