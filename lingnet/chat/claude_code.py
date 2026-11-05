"""Claude Code 本机对话（原 CodeHub 网页版 Claude Code 迁入）。

用官方 claude-agent-sdk 驱动本机 claude，使用 Claude Code 原生系统提示词与 user/project/local 设置，不追加提示词；
额外挂上灵网工具，对话中可以直接联系其他设备。工具审批（can_use_tool）转成事件交给页面决定。
会话即 Claude Code 自身的会话文件：新会话在节点工作目录里开，接着聊已有会话时回到它原来的工作目录。
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, PermissionResultAllow, PermissionResultDeny,
    ResultMessage, StreamEvent, SystemMessage, TextBlock, ThinkingBlock, ToolPermissionContext, ToolResultBlock,
    ToolUseBlock, UserMessage, delete_session, get_session_info, get_session_messages, list_sessions,
)
from claude_agent_sdk._internal.sessions import _read_session_file

from . import handoff
from .base import ChatBackend, ChatError, Run, iso_ms, merge_thinking, message_id, with_file_note

MODELS = [("claude-opus-5-5", "Opus 5.5"), ("claude-sonnet-5-5", "Sonnet 5.5"), ("claude-haiku-5-5", "Haiku 5.5"),
          ("claude-fable-5-1", "Fable 5.1")]
#: 已出结果但追加的消息还没被 AI 读到时，最多再等这么久没有任何新消息就结束。
ECHO_GRACE = 30
#: 追加的消息已回显（进了 AI 的队列）但不一定答过：结果后再等这么久，AI 接着答就跟到那一轮结果。
ANSWER_GRACE = 15
#: 一轮出结果后再等这么久收「猜你下一句」（prompt_suggestion，实测结果后约 3 秒到）。
SUGGEST_GRACE = 8
#: 中途 API 报错（499、5xx、过载、断连、超时）自动重试：等一会儿在同一会话发「继续」，连续失败这么多次才结束。
#: AI 中间正常输出过内容就重新计数。认证、欠费、上下文超长等重试无用的错误不重试，用户手动停止也不重试。
RETRY_MAX = 5
RETRY_DELAYS = (15, 30, 60, 60, 60)
RETRY_PROMPT = "继续"
#: 重试用完仍失败，就写交接文件、新开会话接替（见 chat/handoff.py），接替不限次数
_TRANSIENT = re.compile(
    r"API Error:?\s*(408|409|429|499|5\d\d)\b|overloaded|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up"
    r"|Connection (error|closed|reset)|Request timed out|timed? ?out|fetch failed|network error|terminated|stream (closed|ended)",
    re.IGNORECASE)
_PERMANENT = re.compile(r"\b(401|403)\b|authenticat|credit balance|billing|quota|prompt is too long|context (length|window)"
                        r"|invalid api key|output token", re.IGNORECASE)


def transient_error(text: str | None) -> bool:
    """中途的 API 报错是否值得自动重试。"""
    text = text or ""
    return bool(_TRANSIENT.search(text)) and not _PERMANENT.search(text)


#: SDK 不认识、会直接丢掉的消息类型：自己从原始消息里截下来。
RAW_TYPES = ("prompt_suggestion", "active_goal")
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


async def _receive(client: Any) -> Any:
    """逐条收消息；SDK 会丢掉的 prompt_suggestion / active_goal 原样给出 dict，其余照常解析。"""
    query = getattr(client, "_query", None)
    if query is None or not hasattr(query, "receive_messages"):
        async for message in client.receive_messages():
            yield message
        return
    from claude_agent_sdk._internal.message_parser import parse_message

    async for data in query.receive_messages():
        if isinstance(data, dict) and data.get("type") in RAW_TYPES:
            yield data
            continue
        message = parse_message(data)
        if message is not None:
            yield message


def queued_blocks(record: dict[str, Any]) -> list[Any]:
    """会话记录里「运行中插进来的用户消息」（queued_command 附加记录，SDK 读历史时会跳过）的内容块；
    prompt 是纯文字，或「文字 + 图片」块列表（带截图的消息）。不是这种记录返回空列表。"""
    attachment = record.get("attachment")
    if record.get("type") != "attachment" or record.get("isSidechain") or not isinstance(attachment, dict) \
            or attachment.get("type") != "queued_command" \
            or (attachment.get("origin") or {}).get("kind", "human") != "human":
        return []
    prompt = attachment.get("prompt")
    if isinstance(prompt, str):
        return [{"type": "text", "text": prompt}] if prompt.strip() else []
    return prompt if isinstance(prompt, list) else []


def _insert_by_time(items: list[dict[str, Any]], extra: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """把运行中插进来的消息按时间放回原位：排在第一条比它晚的条目之前（没有时间的放最后）。"""
    if not extra:
        return items
    result: list[dict[str, Any]] = []
    # 同一条消息的文字和图片时间相同，排序保持原来的先后
    pending = sorted(extra, key=lambda item: item.get("ts") or float("inf"))
    for item in items:
        ts = item.get("ts")
        while pending and ts and (pending[0].get("ts") or float("inf")) <= ts:
            result.append(pending.pop(0))
        result.append(item)
    return result + pending


#: 一轮被打断（停止、宿主重启）后再发消息，CC 给那一轮补一条 model 为 <synthetic> 的占位回复「No response requested.」
INTERRUPTED_ITEM = {"kind": "result", "text": "已中断，没有回复", "error": True}


def _placeholder(model: Any, content: Any) -> bool:
    """CC 补的占位回复（API 报错等同样是 <synthetic>，照常显示）。"""
    if model != "<synthetic>":
        return False
    blocks = content if isinstance(content, list) else [content]
    texts = [b.get("text") if isinstance(b, dict) else getattr(b, "text", b) for b in blocks]
    return [str(t or "").strip() for t in texts] == ["No response requested."]


def _input_echo(message: Any) -> bool:
    """replay-user-messages 回显的用户输入（不是工具结果）。"""
    if not isinstance(message, UserMessage) or message.parent_tool_use_id:
        return False
    content = message.content
    return isinstance(content, str) or not any(isinstance(block, ToolResultBlock) for block in content)


def _visible(item: dict[str, Any]) -> bool:
    # 跳过空文本（如加密思考块）以及 Claude Code 注入的系统提醒、命令回显等非用户输入。
    if item["kind"] not in ("user", "text", "thinking"):
        return True
    text = item["text"].lstrip()
    if item["kind"] != "user":
        return bool(text)
    return bool(text) and not text.startswith(("<system-reminder>", "<command-", "<local-command-", "Caveat:"))



# ---------- 运行 ----------

#: 灵网网页对话：用户可能经公网访问页面，给用户看的图片和文件写成本机路径，页面经灵网取回显示（同 Codex）。
SHOW_FILES_HINT = (
    "你在灵网网页对话里，用户可能经公网访问这个页面，看不到本机的 localhost。"
    "要给用户看图片或文件时，在回复正文里用 Markdown 写本机绝对路径：图片写 ![说明](/绝对路径.png)，会直接内嵌显示、可点开看大图；"
    "其他文件写 [文件名](/绝对路径.pdf)，用户点开即可预览或下载。路径含空格时用尖括号包住：![说明](</a b/c.png>)。"
    "不要给 localhost 链接，也不要只告诉用户路径让他自己去打开。截图等临时文件放 /tmp 下即可。"
)

class ClaudeRun(Run):
    backend: ClaudeChat

    steerable = True

    def __init__(self, *args: Any):
        super().__init__(*args)
        self.client: ClaudeSDKClient | None = None
        #: 已追加的消息数；_closing：已出结果、正等追加的消息被读到；_accepting：还能追加。
        self._steers = 0
        self._closing = False
        self._accepting = True
        #: 这一轮已输出的 tokens：之前各条消息的合计 + 当前消息（message_delta 给的是当前消息的累计数）
        self._tokens_done = 0
        self._tokens_now = 0
        #: 这个客户端里 AI 正常输出过内容（中途报错时据此重新计数重试次数）
        self._progressed = False
        #: 已接替的代数；replaces：正在被新会话接替的旧会话 id，新会话拿到 id 时顶替它在网页组的位置
        self.handoffs = 0
        self.replaces: str | None = None

    @property
    def output_tokens(self) -> int | None:  # type: ignore[override]
        return self._tokens_done + self._tokens_now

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
            cwd=self.cwd or self.backend.session_cwd(self.session_id),
            cli_path=executable,
            # 使用 Claude Code 原生系统提示词与 user/project/local 设置，与终端里运行 claude 一致。
            system_prompt={"type": "preset", "preset": "claude_code", "append": SHOW_FILES_HINT},
            setting_sources=["user", "project", "local"],
            permission_mode=self.permission_mode,
            model=(getattr(self, "_channel", None) or {}).get("model") or self.model or None,
            settings=(getattr(self, "_channel", None) or {}).get("settings"),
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
            # 回显 AI 读入的每条用户输入，用来判断运行中追加的消息是否已被接住（见 execute）。
            # prompt-suggestions：每轮结束后给一句「猜你下一句」，页面显示在输入框里。
            extra_args={"replay-user-messages": None, "prompt-suggestions": None},
        )

    def handle(self, message: Any) -> None:
        if isinstance(message, dict):
            if message.get("type") == "prompt_suggestion" and message.get("suggestion"):
                self.emit({"type": "suggestion", "text": message["suggestion"]})
            elif message.get("type") == "active_goal":
                value = message.get("value") or None
                self.emit({"type": "goal", "goal": value and {
                    "objective": value.get("condition") or "", "status": "active",
                    "rounds": value.get("iterations"), "reason": value.get("last_reason") or ""}})
        elif isinstance(message, StreamEvent):
            event = message.event or {}
            if message.parent_tool_use_id:
                return
            if event.get("type") == "message_start":
                self._tokens_done += self._tokens_now
                self._tokens_now = 0
            elif event.get("type") == "message_delta" and (output := (event.get("usage") or {}).get("output_tokens")):
                # 页面「工作中」那行显示这一轮已输出多少 tokens
                self._tokens_now = int(output)
                self.emit({"type": "usage", "output_tokens": self._tokens_done + self._tokens_now})
            if event.get("type") != "content_block_delta":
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
            if isinstance(message, AssistantMessage) and _placeholder(getattr(message, "model", None), message.content):
                items = [dict(INTERRUPTED_ITEM)]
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
        """跑完这一轮；中途临时性的 API 报错（结果出错或 CLI 进程断开）自动在同一会话「继续」，见 RETRY_MAX。"""
        prompt: Any = self.content(self.prompt, self.attachments) if self.attachments else self.prompt
        failures = 0
        while True:
            try:
                error = await self._session(prompt)
            except Exception as exc:  # noqa: BLE001 - 进程断开等：能续接的重试，其余照常报错
                if self.interrupted or not self.session_id or not transient_error(str(exc)):
                    raise
                error = f"{type(exc).__name__}: {exc}"
            if error is None:
                return
            self.light = "red"  # 报错停着：续流「继续」或接替跑完前，队列不往下发
            if self._progressed:
                failures = 0
            retry_max = self._setting("chat_retry_max", RETRY_MAX)
            if failures >= retry_max:
                # 接替不限次数；只有接替本身做不了（还没有会话 id、找不到会话记录）才停下
                try:
                    prompt = self._handoff(failures) if self.session_id else None
                except ChatError:
                    prompt = None
                if prompt is None:
                    self.emit({"type": "retry", "attempt": failures, "max": retry_max, "gave_up": True,
                               "handoffs": self.handoffs, "reason": error})
                    return
                self.emit({"type": "retry", "attempt": failures, "max": retry_max, "handoff": True,
                           "from_session": self.replaces, "reason": error})
                failures = 0
                continue
            failures += 1
            delay = RETRY_DELAYS[min(failures, len(RETRY_DELAYS)) - 1]
            self.emit({"type": "retry", "attempt": failures, "max": retry_max, "delay": delay, "reason": error})
            await asyncio.sleep(delay)
            if self.interrupted:
                return
            prompt = RETRY_PROMPT

    def _setting(self, key: str, fallback: Any) -> Any:
        """会话栏「设置」里的节点配置（chat_retry_max 等）；读不到用模块默认值。"""
        try:
            value = self.backend.node.config().get(key)
        except Exception:  # noqa: BLE001
            value = None
        return fallback if value is None else value

    def _handoff(self, failures: int) -> str:
        """写交接文件，换成新会话（session_id 置空，新 id 到了由 emit 顶替旧会话），返回新会话的提示词。"""
        claude_dir = getattr(getattr(self.backend.node, "terminals", None), "claude_dir", None) or Path.home() / ".claude"
        old = self.session_id or ""
        transcript = next((claude_dir / "projects").glob(f"*/{old}.jsonl"), None)
        cwd = self.cwd or self.backend.session_cwd(old)
        if transcript is None:
            raise ChatError(f"找不到会话记录，无法接替：{old}")
        prompt = handoff.write(old, transcript, cwd, failures, claude_dir)
        self.cwd = cwd
        self.handoffs += 1
        self.replaces = old
        self.session_id = None
        return prompt

    def emit(self, event: dict[str, Any]) -> None:
        if event.get("type") == "session" and event.get("session_id") and self.replaces \
                and event["session_id"] != self.replaces:
            self.backend.succeed(self.replaces, event["session_id"])
            self.replaces = None
        super().emit(event)

    async def _session(self, prompt: Any) -> str | None:
        """一个 CLI 客户端跑到底。临时性 API 报错就地「继续」不在这里做：返回报错文字由 execute 等待后另起客户端续接
        （同一会话 resume）；正常结束返回 None。"""
        self._progressed = False
        self._accepting = True
        if self.light == "red":
            self.light = "yellow"  # 续流接着跑了
        transient_message = None
        try:
            # 渠道按 AI 搭配「应用」里的灵网会话 cc：会话里没选模型就用那里的模型
            self._channel = await asyncio.to_thread(self.backend.node.combos.session_channel, "session-cc", self.model,
                                                      "", self.resource)
            async with ClaudeSDKClient(self.options()) as client:
                self.client = client
                await client.query(prompt)
                self.delivered = True
                messages = _receive(client).__aiter__()
                echoed = 0
                suggesting = False  # 已出最终结果，只等「猜你下一句」
                steers_at_close = -1  # 第一次出结果时已追加的条数；-1 表示还没出过结果
                while True:
                    try:
                        # 还有追加的消息没被 AI 读到时，结果之后多等一会儿；它若一直不来（未回显）就照常结束。
                        wait = SUGGEST_GRACE if suggesting else \
                            (ANSWER_GRACE if echoed > self._steers else ECHO_GRACE) if self._closing else None
                        message = await asyncio.wait_for(messages.__anext__(), wait)
                    except (StopAsyncIteration, asyncio.TimeoutError):
                        self._accepting = False
                        break
                    if _input_echo(message):
                        # replay-user-messages：AI 每读入一条输入回显一次（首条提问 + 每条追加），据此知道追加的是否已被接住。
                        echoed += 1
                        self._closing = False
                        continue
                    if isinstance(message, AssistantMessage) and not message.parent_tool_use_id:
                        reason = '\n'.join(block.text for block in message.content if isinstance(block, TextBlock))
                        # 报错消息有时不带 error 标记，只有一行「API Error: …」，同样不算 AI 的正常进展
                        if message.error or (len(message.content) == 1 and reason.lstrip().startswith("API Error")):
                            if self.session_id and transient_error(reason):
                                # 合成的报错消息不是正常进展，也不再与 result 和 retry 重复显示。
                                transient_message = reason
                                continue
                        else:
                            self._progressed = True
                            transient_message = None
                    if isinstance(message, ResultMessage) and message.is_error and not self.interrupted:
                        reason = message.result or ''
                        if reason == 'error_during_execution':
                            reason = ''
                        reason = reason or transient_message or ''
                        if self.session_id and transient_error(reason):
                            # 中途 API 报错：交给 execute 发送一次带原因的重试事件。
                            return reason
                        transient_message = None
                    if isinstance(message, ResultMessage) and not self.interrupted and self.session_id and (
                            transient_message or ((message.result or "").lstrip().startswith("API Error")
                                                  and transient_error((message.result or "")[:200]))):
                        # 报错后 CC 也会出一个不带出错标记的结果（正文就是「API Error: 499 …」）：不算这一轮跑完，
                        # 不 settle（不亮绿灯、不放行队列），交给 execute 续流。
                        return transient_message or message.result
                    self.handle(message)
                    if suggesting:
                        if isinstance(message, dict) and message.get("type") == "prompt_suggestion":
                            break
                        continue
                    if isinstance(message, ResultMessage):
                        # 回显只说明追加的消息进了队列：这一轮快结束时才到的，AI 会在结果之后另答一轮，
                        # 结果一到就关客户端会把那一轮连同进程一起掐掉（消息进了记录却没回复）。
                        # 等的那一轮已出结果、期间没有新追加的，就不必再等。
                        if not self._steers or self._steers == steers_at_close:
                            self._accepting = False  # 之后再发的消息由页面等这轮结束后作为新一轮发出
                            suggesting = True  # 再等一会儿「猜你下一句」，等不到就结束
                            self.settle()  # 页面这时就当这一轮结束了，不用陪着等
                            continue
                        # 追加的消息在结果之后才被读到时，AI 会紧接着再答一轮，要等那一轮的结果。
                        self._closing = True
                        steers_at_close = self._steers
            return transient_message if not self.interrupted else None
        finally:
            self.client = None
            # 重试的等待期间不收追加的消息（没有客户端），页面会先排队，等这一轮结束再发
            self._accepting = False
            self._steers = 0
            self._closing = False

    async def steer(self, prompt: str, attachments: list[dict[str, Any]]) -> bool:
        if self.done or not self.client or not self._accepting:
            return False
        self._steers += 1
        await self.client.query(self.content(prompt, attachments) if attachments else prompt)
        return True

    async def content(self, prompt: str, attachments: list[dict[str, Any]]) -> AsyncIterator[dict[str, Any]]:
        """带附件的提问：图片作为图片块直接发给 Claude，其他文件在文字里给出路径。"""
        images = [a for a in attachments if a["kind"] == "image"]
        content: list[dict[str, Any]] = [
            {"type": "image", "source": {"type": "base64", "media_type": a["media_type"],
                                         "data": base64.b64encode(Path(a["path"]).read_bytes()).decode()}}
            for a in images]
        text = with_file_note(prompt, attachments)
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
    cwd_fixed = True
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

    @staticmethod
    def _entry(info: Any) -> dict[str, Any]:
        return {"id": info.session_id, "updated_at": info.last_modified, "created_at": info.created_at or 0,
                "cwd": info.cwd or "",
                "name": info.custom_title or info.summary or info.first_prompt or info.session_id}

    def index(self) -> list[dict[str, Any]]:
        # 不带 directory：扫全部项目目录（上千个会话约零点几秒，调用方缓存）
        return [self._entry(info) for info in list_sessions()]

    def transcript(self, session_id: str) -> Path:
        claude_dir = getattr(getattr(self.node, "terminals", None), "claude_dir", None) or Path.home() / ".claude"
        found = next((claude_dir / "projects").glob(f"*/{session_id}.jsonl"), None)
        if found is None:
            raise ChatError(f"找不到会话记录：{session_id}")
        return found

    def renew(self, session_id: str) -> Run:
        """「换新」：写交接文件，用旧会话的模型、思考强度、权限模式、工作目录开新会话读它；
        新会话拿到 id 时顶替旧会话在网页组的位置、分组和名字，旧会话移入历史。"""
        self.ensure_idle(session_id)
        transcript = self.transcript(session_id)
        old = handoff.settings(transcript)
        cwd = old.get("cwd") or self.session_cwd(session_id)
        claude_dir = transcript.parents[2]
        prompt = handoff.write(session_id, transcript, cwd, 0, claude_dir)
        model = old.get("model", "")
        effort = old.get("effort", "") if old.get("effort") in EFFORTS else ""
        if model not in dict(MODELS) and model != self.default_model():
            model = ""
        mode = old.get("permission_mode") if old.get("permission_mode") in self.permission_modes else None
        run = self.start_run(prompt, None, mode, model=model, effort=effort, cwd=cwd)
        run.replaces = session_id  # 任务还没开始跑（create_task 要等下一次让出），这里设上来得及
        return run

    def lookup(self, session_id: str) -> dict[str, Any] | None:
        info = get_session_info(session_id)
        return self._entry(info) if info else None

    def session_cwd(self, session_id: str | None) -> str:
        """接着聊已有会话时回到它原来的工作目录（会话可能是别的项目里开的），新会话用节点的工作目录。"""
        info = get_session_info(session_id) if session_id else None
        cwd = info.cwd if info else ""
        return cwd if cwd and Path(cwd).is_dir() else self.workdir()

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

    def _file_extras(self, session_id: str) -> tuple[dict[str, int], list[dict[str, Any]]]:
        """从会话文件里补 SDK 没给的：每条消息的时间（按 uuid），以及运行中插进来的用户消息
        （终端里干活时发的消息记成 queued_command 附加记录，SDK 读历史时会跳过）。"""
        stamps: dict[str, int] = {}
        queued: list[dict[str, Any]] = []
        for line in (_read_session_file(session_id, None) or "").splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict):
                continue
            ts = iso_ms(record.get("timestamp"))
            if record.get("uuid") and ts:
                stamps[record["uuid"]] = ts
            if blocks := queued_blocks(record):
                for index, block in enumerate(blocks):
                    item = _dict_block_item("user", block)
                    if not item or not _visible(item):
                        continue
                    if ts:
                        item["ts"] = ts
                    if item["kind"] == "user" and (mid := message_id(record.get("uuid"), index)):
                        item["mid"] = mid
                    queued.append(item)
        return stamps, queued

    def session_items(self, session_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        stamps, queued = self._file_extras(session_id)
        # 不限工作目录：任何项目里的会话都能读
        for message in get_session_messages(session_id, directory=None):
            if message.parent_tool_use_id or message.type not in ("user", "assistant"):
                continue
            ts = stamps.get(message.uuid)
            content = (message.message or {}).get("content")
            if message.type == "assistant" and _placeholder((message.message or {}).get("model"), content):
                items.append({**INTERRUPTED_ITEM, **({"ts": ts} if ts else {})})
                continue
            blocks = content if isinstance(content, list) else [content]
            for index, block in enumerate(blocks):
                item = _dict_block_item(message.type, block)
                if item and _visible(item):
                    if ts:
                        item["ts"] = ts
                    if item["kind"] in ("user", "text") and (mid := message_id(message.uuid, index)):
                        item["mid"] = mid
                    items.append(item)
        return merge_thinking(_insert_by_time(items, queued))

    def remove_session(self, session_id: str) -> None:
        self.ensure_idle(session_id)
        delete_session(session_id, directory=None)
