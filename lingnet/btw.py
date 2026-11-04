"""旁问（同 Claude Code 的 /btw）：带着某个 CC 会话的上下文问一句题外话，不打断、不写进原会话。

做法：claude -p --resume <会话> --fork-session 分叉一份上下文来答，--no-session-persistence 不落盘（历史里不多一条），
--tools "" 不给工具、--strict-mcp-config 不连 MCP，只凭已有上下文作答。在会话原来的工作目录里跑（CC 按目录找会话）。
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

from .platform import Platform

PREFIX = "（旁问 /btw：这是题外话，不要继续主任务、不调用工具，只凭已有上下文简短直接地回答。）\n\n"
#: 带着长上下文首轮要读缓存，给足时间
TIMEOUT = 300


class BtwError(RuntimeError):
    pass


def command(executable: str, session_id: str, model: str = "", settings: str = "") -> list[str]:
    cmd = [executable, "-p", "--resume", session_id, "--fork-session", "--no-session-persistence",
           "--tools", "", "--strict-mcp-config", "--output-format", "json"]
    if model:
        cmd += ["--model", model]
    if settings:
        cmd += ["--settings", settings]
    return cmd


def session_cwd(session_id: str, projects: Path | None = None) -> str:
    """从 CC 的会话记录（~/.claude/projects/*/<id>.jsonl）里读出会话的工作目录；找不到返回空。"""
    root = projects or Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "projects"
    for path in root.glob(f"*/{session_id}.jsonl"):
        try:
            with path.open(encoding="utf-8", errors="replace") as file:
                for _, line in zip(range(50), file):
                    try:
                        cwd = json.loads(line).get("cwd")
                    except (json.JSONDecodeError, AttributeError):
                        continue
                    if cwd:
                        return str(cwd)
        except OSError:
            continue
    return ""


def ask(platform: Platform, session_id: str, cwd: str, question: str, model: str = "",
        settings: str = "") -> dict[str, Any]:
    """settings 是换渠道用的设置文件（跟会话 cc 同一渠道，见 Combos.claude_settings）。返回 {answer, duration_ms, usage}；失败抛 BtwError。"""
    question = question.strip()
    if not question:
        raise BtwError("问题为空")
    executable = platform.find_executable("claude")
    if not executable:
        raise BtwError("本机未找到 Claude Code CLI（claude）")
    cwd = cwd or session_cwd(session_id)
    workdir = Path(cwd).expanduser() if cwd else None
    if workdir is not None and not workdir.is_dir():
        raise BtwError(f"会话的工作目录不存在：{cwd}")
    env = {**os.environ, "PATH": f"{Path(executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"}
    try:
        # 问题走 stdin：Windows 命令行有长度上限，.cmd 包装还会改写换行和引号。
        done = platform.run(command(executable, session_id, model, settings), input=PREFIX + question,
                            cwd=workdir, env=env, timeout=TIMEOUT)
    except subprocess.TimeoutExpired as exc:
        raise BtwError(f"旁问超时（{TIMEOUT} 秒）") from exc
    return parse(done.stdout, done.stderr, done.returncode)


def parse(stdout: str, stderr: str = "", returncode: int = 0) -> dict[str, Any]:
    payload: dict[str, Any] | None = None
    # 只认最后一个 JSON 对象行：前面可能夹着 CLI 的提示文字。
    for line in reversed((stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                payload = json.loads(line)
                break
            except json.JSONDecodeError:
                continue
    if payload is None:
        detail = (stderr or stdout or "").strip().splitlines()[-1:] or [f"退出码 {returncode}"]
        raise BtwError(f"旁问失败：{detail[0]}")
    if payload.get("is_error"):
        raise BtwError(str(payload.get("result") or "旁问失败"))
    usage = payload.get("usage") or {}
    return {"answer": str(payload.get("result") or "").strip(), "duration_ms": payload.get("duration_ms") or 0,
            "usage": {key: usage.get(key, 0) for key in ("input_tokens", "output_tokens", "cache_read_input_tokens",
                                                         "cache_creation_input_tokens")}}
