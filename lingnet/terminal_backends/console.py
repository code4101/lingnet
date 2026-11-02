"""Windows 控制台：终端里直接运行的 CC（entrypoint=cli）附着其控制台读屏幕、写按键，见 winconsole。"""
from __future__ import annotations

from typing import Any

from lingnet.errors import NotInTerminal
from .base import TerminalBackend


class ConsoleBackend(TerminalBackend):
    label = '控制台'

    def decorate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        for item in items:
            item.update(control='console' if item['entrypoint'] == 'cli' else '', iterm='')
        # 控制台窗口没有统一的顺序，按启动先后
        return sorted(items, key=lambda item: item['started_at'])

    def control(self, item, action, parts, submit):
        if item['control'] != 'console':
            raise NotInTerminal('这个会话不在终端里')
        from lingnet import winconsole
        return winconsole.call(item['pid'], action, parts, submit)
