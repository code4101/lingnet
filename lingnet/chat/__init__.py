from __future__ import annotations

from typing import TYPE_CHECKING

from .base import ChatBackend, ChatError, Run
from .claude_code import ClaudeChat
from .codex import CodexChat

if TYPE_CHECKING:
    from lingnet.node import Node

#: 本机对话可选的 AI，按顺序展示，第一个是默认；新增 AI 在此登记。
CHAT_BACKENDS: tuple[type[ChatBackend], ...] = (ClaudeChat, CodexChat)


def create_chats(node: Node) -> dict[str, ChatBackend]:
    return {backend.id: backend(node) for backend in CHAT_BACKENDS}


__all__ = ["CHAT_BACKENDS", "ChatBackend", "ChatError", "Run", "create_chats"]
