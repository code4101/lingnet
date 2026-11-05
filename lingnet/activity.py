"""会话的工作区间：会话栏每组下面的时间轴，在工作的时段画实线。

工作区间 = 一次回复从提问到停下的整段，中间跑工具、等子代理没有新记录也算在内；每次回复单独一段（页面画时间轴时，隔得比约 1 像素还近的再并成一条线）：
- CC 从提问算起，到这一轮结束（turn_duration）、API 报错或用户打断为止；报错到续流「继续」之间不算。
  一轮还没结束时一直接到最新一条记录，主线多久没记录（跑长命令、等子代理）都不断开，页面上在跑的接到现在；
- Codex 有 task_started / task_complete（中断为 turn_aborted），开始到结束整段，没结束的接到最新一条记录。
没有轮次标记的（CC 中断的轮次、正在跑的这一轮）按记录时间兜底：相邻两条相隔不超过 GAP 连成一段，轮次结束时换成准确的整段。

另一种统计口径（会话栏设置「统计」里选）：
- model 模型输出：每次请求模型，从发出（提问、工具结果写回）到这次回复的最后一块写出，含等接口的时间、不含跑工具；
  CC 看 user / assistant 记录，Codex 看 response_item 里的 reasoning、message、*_call 与 *_output。

接替、换新的会话逻辑上还是同一个会话：首条提问写着「接替会话 <id>」「换新：你接着会话 <id>」，
chain_spans 顺着它把前面几个会话的时段接到一起，生命周期才是整件事从头到现在。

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
#: 模型输出口径一轮里有很多段，多留一些
MAX_DETAIL = 1500
KINDS = ("turn", "model")
#: 顺着接替往前找最多几代
MAX_CHAIN = 30
_PARENT = re.compile(r"(?:接替会话|换新：你接着会话) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})".encode())
_USER_TEXT = re.compile(rb'"content"\s*:\s*(?:"|\[\s*\{[^{}]*?"text"\s*:\s*")')
_STAMP = re.compile(rb'"timestamp"\s*:\s*"([^"]{10,40})"')
_SIDE_OR_META = re.compile(rb'"(?:isSidechain|isMeta)"\s*:\s*true')
_API_ERROR = re.compile(rb'"isApiErrorMessage"\s*:\s*true')
_DURATION = re.compile(rb'"durationMs"\s*:\s*(\d+)')
#: 一行里前两个 "type"：CC 的 user / system 行第一个是记录类型，assistant 行第一个是 message；Codex 第一个是 response_item 等，第二个是 payload 的类型
_TYPE = re.compile(rb'"type"\s*:\s*"([a-z_]+)"')
_CODEX_MODEL = (b"reasoning", b"message", b"function_call", b"custom_tool_call", b"local_shell_call", b"web_search_call")
_CODEX_CALLS = (b"function_call", b"custom_tool_call", b"local_shell_call")
_CODEX_OUTPUTS = (b"function_call_output", b"custom_tool_call_output", b"local_shell_call_output")


class _State:
    def __init__(self) -> None:
        self.offset = 0
        self.checked_at = 0.0
        self.spans: list[list[int]] = []
        self.turn_from = 0  # Codex 正在进行的一轮从何时开始，0 = 不在轮内
        self.pending: list[int] | None = None  # 还没等到轮次结束标记的这一段（按记录时间兜底）
        self.model: list[list[int]] = []
        self.model_from = 0  # 这次请求模型从何时发出，0 = 不知道（没在等模型）
        self.tool_from = 0  # 这批工具调用从何时发出，0 = 没有在跑的
        self.returned = False  # 这批工具已有结果写回：模型再出声就是下一批了
        self.parent = ""  # 首条提问里写的「接替会话 <id>」：这个会话接着哪个会话
        self.head_done = False  # 首条提问已看过

    def view(self, kind: str = "turn") -> list[list[int]]:
        if kind == "model":
            return [list(span) for span in self.model]
        return [list(span) for span in self.spans] + ([list(self.pending)] if self.pending else [])


class Activity:
    def __init__(self) -> None:
        self._files: dict[Path, _State] = {}
        self._lock = threading.Lock()

    def spans(self, path: Path, kind: str = "turn") -> list[list[int]]:
        """[[开始毫秒, 结束毫秒], ...]，按时间先后；读不到返回空。kind：turn 回复、model 模型输出。"""
        with self._lock:
            state = self._files.get(path)
            now = time.monotonic()
            if state is not None and now - state.checked_at < REFRESH:
                return state.view(kind)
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
                    if not state.head_done:
                        _head(state, line)
                    if match and (ts := iso_ms(match.group(1).decode("ascii", "ignore"))):
                        _scan(state, line, ts)
                state.offset += end
                for spans, limit in ((state.spans, MAX_SPANS), (state.model, MAX_DETAIL)):
                    if len(spans) > limit:
                        head = spans[: len(spans) - limit + 1]
                        spans[: len(head)] = [[head[0][0], head[-1][1]]]
            return state.view(kind)

    def parent(self, path: Path) -> str:
        """这个会话接替的会话 id（首条提问里写的），没有为空；先调过 spans 才有。"""
        with self._lock:
            state = self._files.get(path)
            return state.parent if state else ""

    def chain_spans(self, path: Path, kind: str = "turn") -> tuple[list[list[int]], list[Path]]:
        """连同它接替的前几个会话（记录在同一目录，CC 的 <id>.jsonl）一起的时段，按时间先后；另返回用到的文件。"""
        spans, paths, seen = [], [], set()
        while path is not None and path not in seen and len(seen) < MAX_CHAIN:
            seen.add(path)
            paths.append(path)
            spans[:0] = self.spans(path, kind)
            parent = self.parent(path)
            path = path.with_name(f"{parent}{path.suffix}") if parent else None
            if path is not None and not path.is_file():
                path = None
        spans.sort(key=lambda span: span[0])
        return spans, paths

    def forget(self, keep: set[Path]) -> None:
        with self._lock:
            for path in [path for path in self._files if path not in keep]:
                del self._files[path]


def _head(state: _State, line: bytes) -> None:
    """首条用户提问：看它是不是接替某个会话。"""
    head = line[:8192]
    if not re.search(rb'"type"\s*:\s*"user"', head) or b'"isMeta":true' in head:
        return
    match = _USER_TEXT.search(head)
    if match is None or head[match.end():match.end() + 1] == b"<":  # /clear 等命令和它的说明行：接着看下一条
        return
    state.head_done = True
    if parent := _PARENT.match(head, match.end()):
        state.parent = parent.group(1).decode()


def _scan(state: _State, line: bytes, ts: int) -> None:
    _scan_detail(state, line, ts)
    if b'"turn_duration"' in line and (match := _DURATION.search(line)):
        start = ts - int(match.group(1))
        if state.turn_from:  # 从提问算起（中途报错「继续」后的那段 durationMs 只算继续之后）
            start = min(start, state.turn_from)
        state.pending, state.turn_from = None, 0  # 这一轮的兜底段换成准确的整段
        _add(state.spans, start, ts)
    elif b'"task_started"' in line:
        _close(state)
        state.turn_from = ts
        state.pending = [ts, ts]
    elif state.turn_from and (b'"task_complete"' in line or b'"turn_aborted"' in line):
        state.pending = None
        _add(state.spans, state.turn_from, ts)
        state.turn_from = 0
    elif mark := _cc_mark(line):
        if mark == b"prompt":
            if state.turn_from and state.pending and ts - state.pending[1] <= GAP:
                state.pending[1] = ts  # 运行中插进来的提问（引导）：还是这一轮
            else:
                _close(state)
                state.turn_from, state.pending = ts, [ts, ts]
        else:  # API 报错、用户打断：这一轮到此停下，到下一次提问（如续流的「继续」）之间不算
            if state.pending:
                state.pending[1] = ts
            _close(state)
            state.turn_from = 0
    elif state.pending and (state.turn_from or ts - state.pending[1] <= GAP):
        state.pending[1] = max(state.pending[1], ts)
    else:
        _close(state)
        state.pending = [ts, ts]


def _cc_mark(line: bytes) -> bytes:
    """CC 主线上一轮回复的起止：提问为 prompt，API 报错、用户打断为 stop，其余为空。"""
    head = line[:4096]
    if _SIDE_OR_META.search(head):
        return b""
    if _API_ERROR.search(line):
        return b"stop"
    first = _TYPE.search(head)
    if not first or first.group(1) != b"user" or b'"tool_result"' in line:
        return b""
    return b"stop" if b"[Request interrupted by user" in line else b"prompt"


def _scan_detail(state: _State, line: bytes, ts: int) -> None:
    """模型输出口径（工具调用只用来断开前后两次请求）。"""
    types = [m.group(1) for m in _TYPE.finditer(line, 0, 4096)][:2]
    if not types:
        return
    record = types[0]
    if record == b"response_item" and len(types) > 1:  # Codex
        kind = types[1]
        if kind in _CODEX_OUTPUTS:
            _tool_done(state, ts)
        elif kind == b"message" and b'"role":"user"' in line[:4096].replace(b" ", b""):
            state.model_from, state.tool_from, state.returned = ts, 0, False
        elif kind in _CODEX_MODEL:
            _model_out(state, ts, kind in _CODEX_CALLS)
        return
    if record == b"event_msg" and len(types) > 1:
        if types[1] == b"task_started":
            state.model_from, state.tool_from, state.returned = ts, 0, False
        elif types[1] in (b"task_complete", b"turn_aborted"):
            state.model_from = state.tool_from = 0
        return
    if b'"isSidechain":true' in line or b'"isMeta":true' in line:
        return
    head = line[:1024]
    # CC 的 assistant 行把 message 写在记录类型前面：第一个 type 是 message，角色在它旁边
    if record == b"assistant" or (record == b"message" and b'"role":"assistant"' in head):
        # 一次回复的各块（思考、正文、工具调用）各写一条，同一次请求连成一段
        _model_out(state, ts, b'"type":"tool_use"' in head)
    elif record == b"user":
        if b'"tool_result"' in line:
            _tool_done(state, ts)
        else:  # 提问（含运行中插进来的）：开始等模型
            state.model_from, state.tool_from, state.returned = ts, 0, False
    elif record == b"system" and b'"turn_duration"' in line:
        state.model_from = state.tool_from = 0


def _model_out(state: _State, ts: int, calls_tool: bool) -> None:
    if state.returned:
        state.tool_from, state.returned = 0, False
    if state.model_from:
        _add(state.model, state.model_from, ts)
    if calls_tool and not state.tool_from:
        state.tool_from = ts


def _tool_done(state: _State, ts: int) -> None:
    """一个工具结果写回：工具段到这里，模型从这里开始接着想。"""
    if state.tool_from:
        state.returned = True
    state.model_from = ts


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
