from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path

from .base import RunRequest, RunResult, Runtime, RuntimeError_

USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


class ClaudeCodeRuntime(Runtime):
    """claude -p 单轮执行，--resume 接续同一 Claude Code 会话。"""

    id = "claude-code"
    label = "Claude Code"
    permission_modes = ("bypassPermissions", "acceptEdits", "default", "plan")

    def executable(self) -> str | None:
        return self.platform.find_executable("claude")

    def run(self, request: RunRequest) -> RunResult:
        executable = self.executable()
        if not executable:
            raise RuntimeError_("本机未找到 Claude Code CLI（claude）")
        env = {**os.environ, "PATH": f"{Path(executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"}
        # 提示词走 stdin，系统提示词与 MCP 配置写成文件：Windows 命令行有长度上限，.cmd 包装还会改写换行和引号。
        with tempfile.TemporaryDirectory(prefix="lingnet-") as tmp:
            system_file = Path(tmp) / "system.md"
            system_file.write_text(request.system_prompt, encoding="utf-8")
            command = [executable, "-p", "--output-format", "json", "--permission-mode", request.permission_mode,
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
            try:
                proc = self.platform.run(command, input=request.prompt, cwd=request.cwd, env=env, timeout=request.timeout,
                                         cancel=request.cancel)
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError_(f"Claude Code 超时（{int(request.timeout)} 秒）") from exc
        try:
            payload = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            detail = (proc.stderr or proc.stdout).strip()[-500:]
            raise RuntimeError_(f"Claude Code 输出无法解析（退出码 {proc.returncode}）：{detail}") from exc
        if payload.get("is_error"):
            raise RuntimeError_(f"Claude Code 执行出错：{str(payload.get('result') or payload.get('subtype'))[:500]}")
        usage = {key: value for key, value in (payload.get("usage") or {}).items() if key in USAGE_KEYS}
        usage.update({"cost_usd": payload.get("total_cost_usd"), "num_turns": payload.get("num_turns")})
        return RunResult(text=str(payload.get("result") or ""), thread_id=payload.get("session_id"),
                         usage={key: value for key, value in usage.items() if value is not None})
