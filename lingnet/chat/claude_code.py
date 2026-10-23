"""Claude Code 本机对话（原 CodeHub 网页版 Claude Code 迁入）。

用官方 claude-agent-sdk 驱动本机 claude，使用 Claude Code 原生系统提示词与 user/project/local 设置，不追加提示词；
额外挂上灵网工具，对话中可以直接联系其他设备。工具审批（can_use_tool）转成事件交给页面决定。
会话即 Claude Code 自身的会话文件（按工作目录区分）。
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, PermissionResultAllow, PermissionResultDeny,
    ResultMessage, StreamEvent, SystemMessage, TextBlock, ThinkingBlock, ToolPermissionContext, ToolResultBlock,
    ToolUseBlock, UserMessage, delete_session, get_session_messages, list_sessions,
)
from claude_agent_sdk._internal.sessions import _read_session_file

from .base import ChatBackend, Run, iso_ms, with_file_note

MODELS = [("claude-opus-5-5", "Opus 5.5"), ("claude-sonnet-5-5", "Sonnet 5.5"), ("claude-haiku-5-5", "Haiku 5.5"),
          ("claude-fable-5-1", "Fable 5.1")]
EFFORTS = ["low", "medium", "high", "xhigh", "max"]

# ---------- 消息归一化：实时消息与历史会话共用同一种 item 结构 ----------

def _result_text(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(part.get("text") if part.get("type") == "text" else f"[{part.get('type', 'content')}]")
            else:
                parts.append(str(part))
        return "\n".join(p for p in parts if p)
    return str(content)


def _block_item(block: Any) -> dict[str, Any] | None:
    if isinstance(block, TextBlock):
        return {"kind": "text", "text": block.text}
    if isinstance(block, ThinkingBlock):
        return {"kind": "thinking", "text": block.thinking}
    if isinstance(block, ToolUseBlock):
        return {"kind": "tool", "id": block.id, "name": block.name, "input": block.input}
    if isinstance(block, ToolResultBlock):
        return {"kind": "tool_result", "tool_use_id": block.tool_use_id,
                "content": _result_text(block.content), "is_error": bool(block.is_error)}
    return None


def _dict_block_item(role: str, block: Any) -> dict[str, Any] | None:
    if isinstance(block, str):
        return {"kind": "user" if role == "user" else "text", "text": block}
    if not isinstance(block, dict):
        return None
    kind = block.get("type")
    if kind == "text":
        return {"kind": "user" if role == "user" else "text", "text": block.get("text", "")}
    if kind == "thinking":
        return {"kind": "thinking", "text": block.get("thinking", "")}
    if kind == "tool_use":
        return {"kind": "tool", "id": block.get("id"), "name": block.get("name"), "input": block.get("input") or {}}
    if kind == "tool_result":
        return {"kind": "tool_result", "tool_use_id": block.get("tool_use_id"),
                "content": _result_text(block.get("content")), "is_error": bool(block.get("is_error"))}
    if kind == "image":
        return _image_item(block.get("source") or {})
    return None


def _image_item(source: dict[str, Any]) -> dict[str, Any]:
    """会话记录里的图片是 base64 内嵌的，直接转成 data URL 给页面显示。"""
    if source.get("type") == "base64" and source.get("data"):
        return {"kind": "image", "src": f"data:{source.get('media_type') or 'image/png'};base64,{source['data']}"}
    if source.get("type") == "url" and source.get("url"):
        return {"kind": "image", "src": source["url"]}
    return {"kind": "user", "text": "[图片]"}


def _visible(item: dict[str, Any]) -> bool:
    # 跳过空文本（如加密思考块）以及 Claude Code 注入的系统提醒、命令回显等非用户输入。
    if item["kind"] not in ("user", "text", "thinking"):
        return True
    text = item["text"].lstrip()
    if item["kind"] != "user":
        return bool(text)
    return bool(text) and not text.startswith(("<system-reminder>", "<command-", "<local-command-", "Caveat:"))



# ---------- 运行 ----------

class ClaudeRun(Run):
    backend: ClaudeChat

    def __init__(self, *args: Any):
        super().__init__(*args)
        self.client: ClaudeSDKClient | None = None

    async def can_use_tool(self, tool_name: str, tool_input: dict[str, Any], context: ToolPermissionContext):
        request_id = uuid.uuid4().hex
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        self.emit({"type": "permission", "request_id": request_id, "tool_name": tool_name, "input": tool_input,
                   "tool_use_id": context.tool_use_id, "title": context.title, "description": context.description,
                   "blocked_path": context.blocked_path, "decision_reason": context.decision_reason})
        try:
            answer = await future
        finally:
            self.pending.pop(request_id, None)
            self.emit({"type": "permission_resolved", "request_id": request_id})
        if answer.get("allow"):
            return PermissionResultAllow(updated_input=answer.get("updated_input") or tool_input)
        return PermissionResultDeny(message=answer.get("message") or "用户拒绝了该操作", interrupt=bool(answer.get("interrupt")))

    def options(self) -> ClaudeAgentOptions:
        executable = self.backend.executable()
        if not executable:
            raise RuntimeError("本机未找到 Claude Code CLI（claude）")
        return ClaudeAgentOptions(
            cwd=self.backend.workdir(),
            cli_path=executable,
            # 使用 Claude Code 原生系统提示词与 user/project/local 设置，与终端里运行 claude 一致。
            system_prompt={"type": "preset", "preset": "claude_code"},
            setting_sources=["user", "project", "local"],
            permission_mode=self.permission_mode,
            model=self.model or None,
            effort=self.effort or None,
            resume=self.session_id,
            can_use_tool=None if self.permission_mode == "bypassPermissions" else self.can_use_tool,
            include_partial_messages=True,
            # SDK 默认单条消息 1MB，读一张大截图的工具结果就会超限中断整轮。
            max_buffer_size=4 * 1024 * 1024,
            # 新模型默认不返回思考内容（display=omitted），显式要思考摘要，页面才有思考过程可显示。
            thinking={"type": "adaptive", "display": "summarized"},
            env={"PATH": f"{Path(executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"},
            mcp_servers=self.backend.node.mcp_servers(self.backend.node.new_trace()),
        )

    def handle(self, message: Any) -> None:
        if isinstance(message, StreamEvent):
            event = message.event or {}
            if message.parent_tool_use_id or event.get("type") != "content_block_delta":
                return
            delta = event.get("delta") or {}
            if delta.get("type") == "text_delta":
                self.emit({"type": "delta", "kind": "text", "text": delta.get("text", "")})
            elif delta.get("type") == "thinking_delta":
                self.emit({"type": "delta", "kind": "thinking", "text": delta.get("thinking", "")})
        elif isinstance(message, SystemMessage):
            session_id = (message.data or {}).get("session_id")
            if message.subtype == "init" and session_id:
                self.session_id = session_id
                self.emit({"type": "session", "session_id": session_id,
                           "model": message.data.get("model"), "permission_mode": message.data.get("permissionMode")})
        elif isinstance(message, (AssistantMessage, UserMessage)):
            if message.parent_tool_use_id:
                return
            content = message.content if isinstance(message.content, list) else [TextBlock(text=message.content)]
            items = [item for item in map(_block_item, content) if item and _visible(item)]
            if isinstance(message, UserMessage):
                items = [item for item in items if item["kind"] == "tool_result"]
            if items:
                self.emit({"type": "items", "items": items})
        elif isinstance(message, ResultMessage):
            self.session_id = message.session_id or self.session_id
            self.emit({"type": "result", "is_error": message.is_error, "subtype": message.subtype,
                       "result": message.result, "duration_ms": message.duration_ms,
                       "num_turns": message.num_turns, "total_cost_usd": message.total_cost_usd})

    async def execute(self) -> None:
        try:
            async with ClaudeSDKClient(self.options()) as client:
                self.client = client
                await client.query(self.message() if self.attachments else self.prompt)
                async for message in client.receive_response():
                    self.handle(message)
        finally:
            self.client = None

    async def message(self) -> AsyncIterator[dict[str, Any]]:
        """带附件的提问：图片作为图片块直接发给 Claude，其他文件在文字里给出路径。"""
        images = [a for a in self.attachments if a["kind"] == "image"]
        content: list[dict[str, Any]] = [
            {"type": "image", "source": {"type": "base64", "media_type": a["media_type"],
                                         "data": base64.b64encode(Path(a["path"]).read_bytes()).decode()}}
            for a in images]
        text = with_file_note(self.prompt, self.attachments)
        if text:
            content.append({"type": "text", "text": text})
        yield {"type": "user", "message": {"role": "user", "content": content}, "parent_tool_use_id": None}

    async def stop(self) -> bool:
        if not self.client:
            return False
        await self.client.interrupt()
        return True


class ClaudeChat(ChatBackend):
    id = "claude-code"
    label = "Claude Code"
    executable_name = "claude"
    permission_modes = {"default": "逐项审批", "acceptEdits": "自动接受编辑", "plan": "计划模式", "auto": "自动模式",
                        "bypassPermissions": "跳过所有审批"}
    default_mode = "bypassPermissions"
    run_class = ClaudeRun

    def sessions(self, limit: int = 50, offset: int = 0) -> list[dict[str, Any]]:
        active = self.active_runs()
        return [{
            "session_id": info.session_id,
            "title": info.custom_title or info.summary or info.first_prompt or info.session_id,
            "last_modified": info.last_modified,
            "git_branch": info.git_branch,
            "cwd": self.workdir(),
            "active_run_id": active.get(info.session_id),
        } for info in list_sessions(directory=self.workdir(), limit=limit, offset=offset, include_worktrees=False)]

    def models(self) -> list[dict[str, Any]]:
        listed = dict(MODELS)
        default = self.default_model()
        if default and default not in listed:
            listed = {default: default, **listed}
        return [{"id": mid, "label": label, "efforts": EFFORTS, "default_effort": ""} for mid, label in listed.items()]

    def default_model(self) -> str:
        """与终端里的 claude 一致：设置里的 model 优先，其次 ANTHROPIC_MODEL（设置 env 或进程环境）。"""
        try:
            settings = json.loads((Path.home() / ".claude" / "settings.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            settings = {}
        return settings.get("model") or (settings.get("env") or {}).get("ANTHROPIC_MODEL") \
            or os.environ.get("ANTHROPIC_MODEL", "")

    def _timestamps(self, session_id: str) -> dict[str, int]:
        """SDK 返回的历史消息不带时间，从会话文件里按 uuid 取。"""
        stamps: dict[str, int] = {}
        for line in (_read_session_file(session_id, self.workdir()) or "").splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and record.get("uuid") and (ts := iso_ms(record.get("timestamp"))):
                stamps[record["uuid"]] = ts
        return stamps

    def session_items(self, session_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        stamps = self._timestamps(session_id)
        previous: int | None = None
        for message in get_session_messages(session_id, directory=self.workdir()):
            if message.parent_tool_use_id or message.type not in ("user", "assistant"):
                continue
            ts = stamps.get(message.uuid)
            content = (message.message or {}).get("content")
            blocks = content if isinstance(content, list) else [content]
            for block in blocks:
                item = _dict_block_item(message.type, block)
                if item and _visible(item):
                    if ts:
                        item["ts"] = ts
                        if item["kind"] == "thinking" and previous:
                            item["duration_ms"] = max(0, ts - previous)
                    items.append(item)
            previous = ts or previous
        return items

    def remove_session(self, session_id: str) -> None:
        self.ensure_idle(session_id)
        delete_session(session_id, directory=self.workdir())
