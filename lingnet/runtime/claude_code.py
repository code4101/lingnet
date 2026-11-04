from __future__ import annotations

import json
import os
import queue
import subprocess
import tempfile
import time
from dataclasses import replace
from pathlib import Path

from ..platform import Cancelled
from .base import RunRequest, RunResult, Runtime, RuntimeError_, describe_tool

USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
# 续流：API 临时报错（499、5xx、连接重置）时等一会儿在同一会话发「继续」，连续几次不行就用原提示词重做一次。
RELAY_WAIT_SECONDS = 60
RELAY_CONTINUES = 3
RELAY_RESTARTS = 1
FATAL_HINTS = ("authentication", "invalid api key", "credit balance", "billing", "unauthorized", "401", "403",
               "max_tokens", "output token")


class _Transient(RuntimeError_):
    """可续流的 API 临时报错；session_id 是出错那一轮的会话，用来 --resume。"""

    def __init__(self, message: str, session_id: str | None):
        super().__init__(message)
        self.session_id = session_id


def _transient(text: str) -> bool:
    low = text.lower()
    return "api error" in low and not any(hint in low for hint in FATAL_HINTS)


def _user_line(text: str) -> str:
    return json.dumps({"type": "user", "message": {"role": "user", "content": text}}, ensure_ascii=False) + "\n"


class ClaudeCodeRuntime(Runtime):
    """claude -p 单轮执行，--resume 接续同一 Claude Code 会话。"""

    id = "claude-code"
    label = "Claude Code"
    permission_modes = ("bypassPermissions", "acceptEdits", "default", "plan")
    steerable = True

    def executable(self) -> str | None:
        return self.platform.find_executable("claude")

    def run(self, request: RunRequest) -> RunResult:
        """跑一轮，带续流：API 临时报错先在同一会话「继续」，不行再用原提示词重做。"""
        error: _Transient | None = None
        for _ in range(RELAY_RESTARTS + 1):
            try:
                return self._once(request)
            except _Transient as exc:
                error = exc
            for attempt in range(RELAY_CONTINUES):
                if not error.session_id:
                    break
                if request.progress:
                    request.progress(f"API 报错，{RELAY_WAIT_SECONDS} 秒后续流（第 {attempt + 1} 次）")
                if request.cancel and request.cancel.wait(RELAY_WAIT_SECONDS):
                    raise Cancelled("已取消")
                if not request.cancel:
                    time.sleep(RELAY_WAIT_SECONDS)
                try:
                    return self._once(replace(request, prompt="继续", resume=error.session_id))
                except _Transient as exc:
                    error = exc
            if request.progress:
                request.progress("续流仍失败，用原提示词重做")
        raise RuntimeError_(f"Claude Code 执行出错（已续流 {RELAY_CONTINUES} 次、重做 {RELAY_RESTARTS} 次）：{error}")

    def _once(self, request: RunRequest) -> RunResult:
        executable = self.executable()
        if not executable:
            raise RuntimeError_("本机未找到 Claude Code CLI（claude）")
        env = {**os.environ, "PATH": f"{Path(executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"}
        # 提示词走 stdin，系统提示词与 MCP 配置写成文件：Windows 命令行有长度上限，.cmd 包装还会改写换行和引号。
        with tempfile.TemporaryDirectory(prefix="lingnet-") as tmp:
            system_file = Path(tmp) / "system.md"
            system_file.write_text(request.system_prompt, encoding="utf-8")
            # 流式输出：每个事件都算“还活着”，只有长时间没有事件才判卡死；结果在最后的 result 事件里。
            command = [executable, "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", request.permission_mode,
                       "--append-system-prompt-file", str(system_file)]
            if request.mcp_servers:
                mcp_file = Path(tmp) / "mcp.json"
                mcp_file.write_text(json.dumps({"mcpServers": request.mcp_servers}, ensure_ascii=False), encoding="utf-8")
                # 灵网工具在任何权限模式下都放行，否则 -p 模式下会被直接拒绝。
                command += ["--mcp-config", str(mcp_file),
                            "--allowedTools", *(f"mcp__{name}" for name in request.mcp_servers)]
            if request.resume:
                command += ["--resume", request.resume]
            if request.model:
                command += ["--model", request.model]
            if (request.channel or {}).get("settings"):
                command += ["--settings", request.channel["settings"]]
            # 插话：输入改成 stream-json 且 stdin 不关，执行中别人发来的消息写进去，Claude Code 在下一个工具间隙并入本轮。
            stdin_queue = queue.Queue() if request.steering else None
            prompt = request.prompt
            if request.steering:
                command += ["--input-format", "stream-json"]
                prompt = _user_line(request.prompt)
                request.steering.attach(stdin_queue, _user_line)
            events: list[dict] = []
            seen = {"session_id": request.resume}

            def on_line(line: str) -> None:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    return
                if event.get("session_id"):
                    seen["session_id"] = event["session_id"]
                if event.get("type") == "result":
                    events.append(event)
                    if request.steering:  # 结果出来就不再接收插话，关 stdin 让进程退出
                        request.steering.close()
                if request.progress and event.get("type") == "assistant":
                    for block in (event.get("message") or {}).get("content") or []:
                        if block.get("type") == "tool_use":
                            request.progress(describe_tool(block.get("name") or "工具", block.get("input")))
                        elif block.get("type") == "text":
                            request.progress("回复中")

            try:
                proc = self.platform.run(command, input=prompt, cwd=request.cwd, env=env, cancel=request.cancel,
                                         on_line=on_line, idle_timeout=request.idle_timeout, stdin_queue=stdin_queue)
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError_(f"Claude Code 连续 {int(request.idle_timeout)} 秒没有任何输出，判定卡住已结束") from exc
            finally:
                if request.steering:
                    request.steering.close()
        if not events:
            detail = (proc.stderr or proc.stdout).strip()[-500:]
            raise RuntimeError_(f"Claude Code 没有返回结果（退出码 {proc.returncode}）：{detail}")
        payload = events[-1]
        if payload.get("is_error"):
            detail = str(payload.get("result") or payload.get("subtype"))[:500]
            if _transient(detail):
                raise _Transient(detail, payload.get("session_id") or seen["session_id"])
            raise RuntimeError_(f"Claude Code 执行出错：{detail}")
        usage = {key: value for key, value in (payload.get("usage") or {}).items() if key in USAGE_KEYS}
        # total_cost_usd 在 --resume 的会话里是累计值（实测逐轮递增），不能当本轮费用，只记 token 与本轮调用次数。
        usage["num_turns"] = payload.get("num_turns")
        # 插话刚好赶在结果之后写入时会多跑一轮、多一个结果，几段回复都要交回去。
        text = "\n\n".join(str(event.get("result") or "") for event in events if not event.get("is_error")).strip()
        return RunResult(text=text, thread_id=payload.get("session_id"),
                         usage={key: value for key, value in usage.items() if value is not None})
