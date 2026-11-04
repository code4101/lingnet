"""cc 续流的「接替」：一个会话连续重试仍因 API 报错失败（常见于上下文太长，每次请求都被掐断），
把它的对话摘录写成交接文件，新开会话读它接着做。用户手动「换新」走同一套：failures 为 0。格式和位置与 iTerm2 钩子 ~/.claude/hooks/auto-continue.sh 一致。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

#: 摘录：首条提问 + 最近这么多段；每段最多这么多字
KEEP_LAST = 60
PART_CHARS = 4000


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def excerpt(transcript: Path) -> list[str]:
    """会话记录里的提问和回答正文（略去工具调用、报错消息和自动发的「继续」）。"""
    parts: list[str] = []
    for line in transcript.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if record.get("isMeta") or record.get("isApiErrorMessage") or record.get("type") not in ("user", "assistant"):
            continue
        text = _text((record.get("message") or {}).get("content")).strip()
        if not text or text == "继续":
            continue
        part = f"## {'用户' if record['type'] == 'user' else '助手'}\n\n{text}"
        parts.append(part if len(part) <= PART_CHARS else part[:PART_CHARS] + "\n…（截断）")
    if len(parts) > KEEP_LAST + 1:
        parts = [parts[0], "## …（中间省略）", *parts[-KEEP_LAST:]]
    return parts


def settings(transcript: Path) -> dict[str, str]:
    """旧会话最后用的模型、思考强度、权限模式、工作目录，换新后的新会话照搬。"""
    found: dict[str, str] = {}
    for line in transcript.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if record.get("isSidechain"):
            continue
        if record.get("cwd"):
            found["cwd"] = record["cwd"]
        if record.get("perTurnEffort"):
            found["effort"] = record["perTurnEffort"]
        # 终端里切换记成 permission-mode 记录；网页（SDK）发起的写在每条用户消息上
        if record.get("permissionMode"):
            found["permission_mode"] = record["permissionMode"]
        model = (record.get("message") or {}).get("model") if record.get("type") == "assistant" else None
        if model and not model.startswith("<"):
            found["model"] = model
    return found


def write(session_id: str, transcript: Path, cwd: str, failures: int, claude_dir: Path) -> str:
    """写交接文件，返回给新会话的提示词。failures 为 0 是用户手动「换新」。"""
    folder = claude_dir / "hooks" / "handoff"
    folder.mkdir(parents=True, exist_ok=True)
    doc = folder / f"{session_id}.md"
    why = (f"该会话连续 {failures} 次「继续」都因 API 报错失败，已由灵网网页对话改由新会话接替。" if failures
           else "用户在灵网点了「换新」：这个会话由新会话接着，逻辑上还是同一个会话。")
    head = [f"# 会话 {session_id} 交接", "",
            why +
            "下面是对话摘录（首条提问 + 最近 60 段，工具调用略去）；",
            f"细节查原始记录 `{transcript}`（JSONL）。工作目录：`{cwd}`。", ""]
    subagents = transcript.with_suffix("") / "subagents"
    if subagents.is_dir():
        head += [f"派出的子 agent 断连时不会交回报告，已搜到的内容在 `{subagents}/agent-*.jsonl`（meta.json 有任务描述），"
                 "先从中提取再补做。", ""]
    doc.write_text("\n".join(head) + "\n" + "\n\n".join(excerpt(transcript)) + "\n", encoding="utf-8")
    if not failures:
        return (f"换新：你接着会话 {session_id} 做，它的上下文太长，换到你这个新会话继续。先读交接文件 {doc} 了解任务背景和进度"
                "（需要细节再查原始记录），读完用一两句话说明接上了哪件事、还有什么没做完，然后等我的下一条指示。")
    return (f"接替会话 {session_id}：它连续 {failures} 次因 API 报错中断。先读交接文件 {doc} 了解任务背景和进度"
            "（需要细节再查原始记录），然后接着做完未完成的工作，不用向我确认背景。"
            "断连常因单次输出过长，每次输出都要短，大文件先写骨架再分多次 Edit 补全。")
