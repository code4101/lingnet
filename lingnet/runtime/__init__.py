from lingnet.platform import Platform

from .base import RunRequest, RunResult, Runtime, RuntimeError_
from .claude_code import ClaudeCodeRuntime
from .codex import CodexRuntime

#: 可选运行时；新增底层（Codex、直连 API 等）在此登记。
RUNTIMES: dict[str, type[Runtime]] = {ClaudeCodeRuntime.id: ClaudeCodeRuntime, CodexRuntime.id: CodexRuntime}


def create_runtime(runtime_id: str, platform: Platform) -> Runtime:
    try:
        return RUNTIMES[runtime_id](platform)
    except KeyError:
        raise RuntimeError_(f"未知运行时：{runtime_id}") from None


__all__ = ["RUNTIMES", "RunRequest", "RunResult", "Runtime", "RuntimeError_", "create_runtime"]
