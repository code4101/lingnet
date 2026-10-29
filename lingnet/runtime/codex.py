"""Codex 运行时：codex exec --json 单轮执行，exec resume 接续同一 Codex 会话。

权限模式沿用节点的统一取值，映射到 Codex 的沙箱：default/plan → read-only，acceptEdits → workspace-write，
bypassPermissions → danger-full-access。exec 是非交互模式，不会弹审批。
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

from .base import RunRequest, RunResult, Runtime, RuntimeError_, describe_tool

SANDBOX_BY_PERMISSION = {"default": "read-only", "plan": "read-only", "acceptEdits": "workspace-write",
                         "bypassPermissions": "danger-full-access"}


def _toml(value: Any) -> str:
    """-c 覆盖项的值按 TOML 解析；JSON 的字符串与数组写法与 TOML 兼容。"""
    if isinstance(value, dict):
        return "{" + ", ".join(f"{key} = {_toml(item)}" for key, item in value.items()) + "}"
    return json.dumps(value, ensure_ascii=False)


def codex_command(executable: str, *, sandbox: str, resume: str | None = None, model: str = "",
                  mcp_servers: dict[str, Any] | None = None, extra_config: dict[str, Any] | None = None,
                  images: list[str] | None = None) -> list[str]:
    """组装 codex exec 命令；提示词从 stdin 读入（参数 "-"），避免长文本和以 - 开头的内容出问题。"""
    command = [executable, "exec", *(["resume"] if resume else []), "--json", "--skip-git-repo-check"]
    config = {"sandbox_mode": sandbox, **(extra_config or {})}
    for name, server in (mcp_servers or {}).items():
        for key in ("command", "args", "env"):
            if key in server:
                config[f"mcp_servers.{name}.{key}"] = server[key]
        # 灵网工具在任何沙箱下都放行，否则非交互的 exec 会直接拒绝。
        config[f"mcp_servers.{name}.default_tools_approval_mode"] = "approve"
    for key, value in config.items():
        command += ["-c", f"{key}={_toml(value)}"]
    if model:
        command += ["-m", model]
    # --image 可以接多个值，写成 --image=路径，避免把后面的会话 id 和 "-" 也当成图片。
    command += [f"--image={path}" for path in images or []]
    return [*command, *([resume] if resume else []), "-"]


def codex_env(executable: str) -> dict[str, str]:
    return {**os.environ, "PATH": f"{Path(executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"}


class CodexRuntime(Runtime):
    id = "codex"
    label = "Codex"
    permission_modes = ("bypassPermissions", "acceptEdits", "default")

    def executable(self) -> str | None:
        return self.platform.find_executable("codex")

    def run(self, request: RunRequest) -> RunResult:
        executable = self.executable()
        if not executable:
            raise RuntimeError_("本机未找到 Codex CLI（codex）")
        # Codex 没有追加系统提示词的参数，作为开发者指令传入。
        command = codex_command(executable, sandbox=SANDBOX_BY_PERMISSION.get(request.permission_mode, "read-only"),
                                resume=request.resume, model=request.model, mcp_servers=request.mcp_servers,
                                extra_config={"developer_instructions": request.system_prompt})
        def on_line(line: str) -> None:
            if not request.progress:
                return
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                return
            item = event.get("item") or {}
            if event.get("type") == "item.started" and item.get("type") == "command_execution":
                request.progress(describe_tool("命令", {"command": item.get("command")}))
            elif event.get("type") == "item.started" and item.get("type") in ("file_change", "mcp_tool_call", "web_search"):
                request.progress(describe_tool(item.get("tool") or item["type"], item.get("arguments") or item))
            elif event.get("type") == "item.completed" and item.get("type") == "agent_message":
                request.progress("回复中")

        try:
            proc = self.platform.run(command, input=request.prompt, cwd=request.cwd, env=codex_env(executable),
                                     cancel=request.cancel, on_line=on_line, idle_timeout=request.idle_timeout)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError_(f"Codex 连续 {int(request.idle_timeout)} 秒没有任何输出，判定卡住已结束") from exc
        thread_id, messages, errors, usage = None, [], [], {}
        for line in proc.stdout.splitlines():
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "thread.started":
                thread_id = event.get("thread_id")
            elif event.get("type") == "item.completed" and (event.get("item") or {}).get("type") == "agent_message":
                messages.append(event["item"].get("text") or "")
            elif event.get("type") == "turn.completed" and isinstance(event.get("usage"), dict):
                usage = event["usage"]
            elif event.get("type") in ("turn.failed", "error"):
                errors.append(str((event.get("error") or {}).get("message") or event.get("message") or event))
        if errors or (proc.returncode and not messages):
            detail = "；".join(errors) or (proc.stderr or proc.stdout).strip()[-500:]
            raise RuntimeError_(f"Codex 执行出错（退出码 {proc.returncode}）：{detail[:500]}")
        # 最后一条消息是最终回复，前面的是过程中的说明。
        return RunResult(text=messages[-1] if messages else "", thread_id=thread_id or request.resume, usage=usage)
