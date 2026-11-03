"""会话吐 token 的速度（最近一分钟内平均每秒输出多少 tokens），会话栏的转圈快慢跟着它走。

- 终端 / 自动组的 CC：会话记录每写完一条消息就带上这条消息最终的 output_tokens，只读文件新增的部分累加；
- 网页组：运行中的 run 自己报累计数（流式事件里的用量）。
两种来源都喂成「累计 tokens」，按时间采样，速度 = 窗口内的增量 ÷ 时长。
"""

from __future__ import annotations

import json
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any

#: 速度按这么长的窗口平均（秒）：消息写完才有用量，窗口太短会一跳一跳
WINDOW = 60
#: 窗口不到这么长时还不报速度
MIN_SPAN = 5
#: 每次最多读这么多新增字节（大段工具输出不全读）
MAX_READ = 4 * 1024 * 1024


class _Tracker:
    def __init__(self) -> None:
        self.total = 0
        self.samples: deque[tuple[float, int]] = deque()
        self.path: Path | None = None
        self.offset = 0
        self.seen: dict[str, int] = {}

    def add(self, total: int, now: float) -> float:
        self.total = max(self.total, total)
        self.samples.append((now, self.total))
        while len(self.samples) > 2 and self.samples[1][0] <= now - WINDOW:
            self.samples.popleft()
        first_at, first_total = self.samples[0]
        span = now - first_at
        return round((self.total - first_total) / span, 1) if span >= MIN_SPAN else 0.0


class TokenRates:
    def __init__(self) -> None:
        self._trackers: dict[tuple[str, str], _Tracker] = {}
        self._lock = threading.Lock()

    def from_total(self, key: tuple[str, str], total: int) -> float:
        """调用方给出累计输出 tokens（网页组的 run）。"""
        with self._lock:
            return self._tracker(key).add(total, time.time())

    def from_transcript(self, key: tuple[str, str], path: Path) -> float:
        """从 CC 会话记录的新增部分累加 output_tokens；第一次只记下文件末尾，不算历史。"""
        with self._lock:
            tracker = self._tracker(key)
            try:
                size = path.stat().st_size
                if tracker.path != path or size < tracker.offset:
                    tracker.path, tracker.offset = path, size
                elif size > tracker.offset:
                    start = max(tracker.offset, size - MAX_READ)
                    with path.open("rb") as file:
                        file.seek(start)
                        data = file.read(size - start)
                    end = data.rfind(b"\n") + 1  # 最后一行可能还没写完
                    for line in data[:end].splitlines():
                        tracker.total += _new_tokens(line, tracker.seen)
                    tracker.offset = start + end
            except OSError:
                pass
            return tracker.add(tracker.total, time.time())

    def forget(self, keep: set[tuple[str, str]]) -> None:
        """只留还活着的会话（连同它的子代理：键为 (ai, 会话id/子代理id)）。"""
        with self._lock:
            for key in [key for key in self._trackers if (key[0], key[1].split("/")[0]) not in keep]:
                del self._trackers[key]

    def _tracker(self, key: tuple[str, str]) -> _Tracker:
        tracker = self._trackers.get(key)
        if tracker is None:
            tracker = self._trackers[key] = _Tracker()
        return tracker


#: 子代理记录这么久没写入就当它已经停了（meta 里没来得及写 finished 的）
SUBAGENT_STALE = 600


def running_subagents(transcript: Path) -> list[tuple[str, Path]]:
    """CC 会话正在运行的子代理：<会话>/subagents/agent-*.jsonl，meta 里没标 finished、最近还有写入。"""
    folder = transcript.with_suffix("") / "subagents"
    found: list[tuple[str, Path]] = []
    if not folder.is_dir():
        return found
    now = time.time()
    for path in folder.glob("agent-*.jsonl"):
        try:
            if now - path.stat().st_mtime > SUBAGENT_STALE:
                continue
            meta = json.loads(path.with_suffix(".meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = {}
        if not meta.get("finished"):
            found.append((path.stem.removeprefix("agent-"), path))
    return found


def _new_tokens(line: bytes, seen: dict[str, int]) -> int:
    """一行记录带来的新增输出 tokens：同一条消息分成几行写，用量相同，按消息 id 只算一次（取最大的）。"""
    if b'"assistant"' not in line or b"output_tokens" not in line:
        return 0
    try:
        record = json.loads(line)
    except ValueError:
        return 0
    if not isinstance(record, dict) or record.get("type") != "assistant" or record.get("isSidechain"):
        return 0
    message: Any = record.get("message") or {}
    output = int((message.get("usage") or {}).get("output_tokens") or 0)
    mid = str(message.get("id") or record.get("uuid") or "")
    added = max(0, output - seen.get(mid, 0))
    if added:
        seen[mid] = output
        if len(seen) > 500:
            seen.clear()
            seen[mid] = output
    return added
