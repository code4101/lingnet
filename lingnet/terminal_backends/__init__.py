"""两种显式版本：普通版默认；iTerm2 联动版必须主动选择，不按 macOS 自动启用。"""
from .base import TerminalBackend, TerminalKind
from .local import LocalBackend
from .iterm2 import ITerm2Backend
from lingnet.errors import LingnetError


def create_backend(kind: str, platform: str) -> TerminalBackend:
    if kind == 'local':
        return LocalBackend(platform)
    if kind == 'iterm2':
        return ITerm2Backend(platform)
    raise LingnetError(f'未知终端版本：{kind}')


__all__ = ['TerminalBackend', 'TerminalKind', 'create_backend']
