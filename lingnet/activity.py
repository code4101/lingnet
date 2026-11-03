"""会话的工作区间：会话栏每组下面的时间轴，在工作的时段画实线。

会话记录（CC 的 projects/*.jsonl、Codex 的 rollout-*.jsonl）每行带 timestamp；相邻两条记录相隔不超过 GAP 就算
一直在工作，连成一段。

开销：每个文件最多每分钟检查一次（时间轴不需要更细）；检查时只读上次之后新写入的部分、只扫时间戳不解析整行 JSON，
历史部分算过就缓存着，不重算。
"""

from __future__ import annotations

import re
import threading
import time
from pathlib import Path
from lingnet.chat.base import iso_ms

#: 相邻记录间隔超过这么久（毫秒）就断开成两段
GAP = 3 * 60 * 1000
#: 同一个文件两次检查至少隔这么久（秒）
REFRESH = 60
#: 每个会话最多保留这么多段（太老的合并掉）
MAX_SPANS = 400
_STAMP = re.compile(rb'"timestamp"\s*:\s*"([^"]{10,40})"')


class _State:
    def __init__(self) -> None:
        self.offset = 0
        self.checked_at = 0.0
        self.spans: list[list[int]] = []


class Activity:
    def __init__(self) -> None:
        self._files: dict[Path, _State] = {}
        self._lock = threading.Lock()

    def spans(self, path: Path) -> list[list[int]]:
        """[[开始毫秒, 结束毫秒], ...]，按时间先后；读不到返回空。"""
        with self._lock:
            state = self._files.get(path)
            now = time.monotonic()
            if state is not None and now - state.checked_at < REFRESH:
                return [list(span) for span in state.spans]
            try:
                size = path.stat().st_size
            except OSError:
                return []
            if state is None or size < state.offset:  # 新文件或被重写：从头扫
                state = self._files[path] = _State()
            state.checked_at = now
            if size > state.offset:
                with path.open("rb") as file:
                    file.seek(state.offset)
                    data = file.read(size - state.offset)
                end = data.rfind(b"\n") + 1  # 最后一行可能还没写完，留到下次
                for line in data[:end].splitlines():
                    match = _STAMP.search(line)
                    if match and (ts := iso_ms(match.group(1).decode("ascii", "ignore"))):
                        _add(state.spans, ts)
                state.offset += end
                if len(state.spans) > MAX_SPANS:
                    head = state.spans[: len(state.spans) - MAX_SPANS + 1]
                    state.spans[: len(head)] = [[head[0][0], head[-1][1]]]
            return [list(span) for span in state.spans]

    def forget(self, keep: set[Path]) -> None:
        with self._lock:
            for path in [path for path in self._files if path not in keep]:
                del self._files[path]


def _add(spans: list[list[int]], ts: int) -> None:
    if spans and spans[-1][0] - GAP <= ts <= spans[-1][1] + GAP:
        spans[-1][0], spans[-1][1] = min(spans[-1][0], ts), max(spans[-1][1], ts)
    elif not spans or ts > spans[-1][1]:
        spans.append([ts, ts])
    # 比最后一段还早又接不上的（极少见的乱序行）不画

