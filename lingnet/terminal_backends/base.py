"""终端版本契约：版本选择独立于操作系统，传输细节由各适配器承担。"""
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
    def open(self, cwd: str, session_id: str | None = None) -> dict[str, Any]: ...

    def matches(self, item: dict[str, Any], token: dict[str, Any]) -> bool:
        return item['pid'] == token['pid']

    @abstractmethod
    def control(self, item: dict[str, Any], action: str, parts: list[str], submit: bool) -> str: ...
