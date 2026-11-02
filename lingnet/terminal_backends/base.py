"""终端组适配器契约：认领本机人工开的交互式 CC（在终端里的），并能往里打字、读屏幕。

灵网不自己拉起 CC；不在终端里的活进程（SDK、委托、程序拉起的）归「自动」组，只能查看。
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, Literal

#: 条目的 control：能往哪种终端里打字；空串表示不在终端里。
TerminalControl = Literal['', 'console', 'iterm']


class TerminalBackend(ABC):
    #: 页面上终端组的名字
    label: str

    def __init__(self, platform: str):
        self.platform = platform

    @abstractmethod
    def decorate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """给每个活着的 CC 条目填 control（在终端里才非空），并按终端里的顺序排好返回。"""

    @abstractmethod
    def control(self, item: dict[str, Any], action: str, parts: list[str], submit: bool) -> str:
        """action：screen 读屏幕；type 依次粘贴 parts，submit 时最后回车。"""
