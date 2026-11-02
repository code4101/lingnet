"""终端版本契约：版本选择独立于操作系统，传输细节由各适配器承担。

版本只决定怎么认领、操作已经在跑的 CC（iTerm2 版镜像其标签）；灵网自己拉起的 CC（新建、恢复已结束的会话）
一律交给普通版在后台无界面终端里跑，见 LocalBackend.open。
"""
from __future__ import annotations

from abc import ABC, abstractmethod
import shutil
from typing import Any, Literal, TypedDict

TerminalKind = Literal['local', 'iterm2']
TerminalControl = Literal['', 'console', 'pty', 'iterm']


class TerminalDescription(TypedDict):
    kind: TerminalKind
    label: str
    available: bool
    supported: bool


class TerminalBackend(ABC):
    kind: TerminalKind
    label: str

    def __init__(self, platform: str):
        self.platform = platform

    @abstractmethod
    def supported(self) -> bool: ...

    def describe(self) -> TerminalDescription:
        return {'kind': self.kind, 'label': self.label, 'supported': self.supported(),
                'available': self.supported() and bool(shutil.which('claude'))}

    @abstractmethod
    def decorate(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]: ...

    @abstractmethod
    def control(self, item: dict[str, Any], action: str, parts: list[str], submit: bool) -> str: ...
