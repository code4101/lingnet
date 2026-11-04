"""会话的工作区间：会话栏每组下面的时间轴，在工作的时段画实线。

工作区间 = 一次回复从提问到停下的整段，中间跑工具、等子代理没有新记录也算在内；每次回复单独一段，挨得再近也不连：
- CC 每轮结束写一条 turn_duration（带 durationMs），整段 [结束 - durationMs, 结束]；
- Codex 有 task_started / task_complete（中断为 turn_aborted），开始到结束整段，没结束的接到最新一条记录。
没有轮次标记的（CC 中断的轮次、正在跑的这一轮）按记录时间兜底：相邻两条相隔不超过 GAP 连成一段，轮次结束时换成准确的整段。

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
_DURATION = re.compile(rb'"durationMs"\s*:\s*(\d+)')


class _State:
    def __init__(self) -> None:
        self.offset = 0
        self.checked_at = 0.0
        self.spans: list[list[int]] = []
        self.turn_from = 0  # Codex 正在进行的一轮从何时开始，0 = 不在轮内
        self.pending: list[int] | None = None  # 还没等到轮次结束标记的这一段（按记录时间兜底）

    def view(self) -> list[list[int]]:
        return [list(span) for span in self.spans] + ([list(self.pending)] if self.pending else [])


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
                return state.view()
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
                        _scan(state, line, ts)
                state.offset += end
                if len(state.spans) > MAX_SPANS:
                    head = state.spans[: len(state.spans) - MAX_SPANS + 1]
                    state.spans[: len(head)] = [[head[0][0], head[-1][1]]]
            return state.view()

    def forget(self, keep: set[Path]) -> None:
        with self._lock:
            for path in [path for path in self._files if path not in keep]:
                del self._files[path]


def _scan(state: _State, line: bytes, ts: int) -> None:
    if b'"turn_duration"' in line and (match := _DURATION.search(line)):
        state.pending = None  # 这一轮的兜底段换成准确的整段
        _add(state.spans, ts - int(match.group(1)), ts)
    elif b'"task_started"' in line:
        _close(state)
        state.turn_from = ts
        state.pending = [ts, ts]
    elif state.turn_from and (b'"task_complete"' in line or b'"turn_aborted"' in line):
        state.pending = None
        _add(state.spans, state.turn_from, ts)
        state.turn_from = 0
    elif state.pending and (state.turn_from or ts - state.pending[1] <= GAP):
        state.pending[1] = max(state.pending[1], ts)
    else:
        _close(state)
        state.pending = [ts, ts]


def _close(state: _State) -> None:
    if state.pending:
        _add(state.spans, *state.pending)
    state.pending = None


def _add(spans: list[list[int]], a: int, b: int) -> None:
    """记一段：盖住的旧段（同一轮之前按记录兜底的）去掉，和它交叠的并成一段；不同的回复挨得再近也各自成段。
    新段多在末尾，从后往前找。"""
    i = len(spans)
    while i and spans[i - 1][1] >= a:
        i -= 1
    j = i
    while j < len(spans) and spans[j][0] <= b:
        a, b = min(a, spans[j][0]), max(b, spans[j][1])
        j += 1
    spans[i:j] = [[a, b]]
