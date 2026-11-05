import json

from lingnet import activity
from lingnet.activity import Activity


def test_spans_join_close_records_and_read_incrementally(tmp_path, monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(activity.time, "monotonic", lambda: clock[0])
    path = tmp_path / "s.jsonl"

    def write(*stamps):
        with path.open("a") as file:
            file.write("".join(json.dumps({"type": "user", "timestamp": s}) + "\n" for s in stamps))

    write("2026-11-03T01:00:00Z", "2026-11-03T01:02:00Z", "2026-11-03T01:10:00Z")
    tracker = Activity()
    spans = tracker.spans(path)
    assert [(b - a) // 1000 for a, b in spans] == [120, 0]  # 相隔 2 分钟连成一段，8 分钟后另起一段
    # 一分钟内再问：直接用缓存，不读新写入的
    write("2026-11-03T01:11:00Z")
    assert tracker.spans(path) == spans
    # 过了一分钟：只读新增部分，接到最后一段上
    clock[0] += 61
    assert [(b - a) // 1000 for a, b in tracker.spans(path)] == [120, 60]
    # 半行（还没写完）留到下次
    with path.open("a") as file:
        file.write('{"timestamp": "2026-11-03T05:00:00Z"')
    clock[0] += 61
    assert len(tracker.spans(path)) == 2


def test_turn_covers_silent_tool_runs(tmp_path):
    path = tmp_path / "s.jsonl"
    rows = [  # CC：一轮 10 分钟，中间跑了 8 分钟工具没写记录
        {"type": "user", "timestamp": "2026-11-03T01:00:00Z"},
        {"type": "assistant", "timestamp": "2026-11-03T01:01:00Z"},
        {"type": "user", "timestamp": "2026-11-03T01:09:00Z"},
        {"type": "system", "subtype": "turn_duration", "durationMs": 600_000, "timestamp": "2026-11-03T01:10:00Z"},
        # Codex：task_started 到 task_complete 整段
        {"type": "event_msg", "payload": {"type": "task_started"}, "timestamp": "2026-11-03T02:00:00Z"},
        {"type": "response_item", "timestamp": "2026-11-03T02:01:00Z"},
        {"type": "event_msg", "payload": {"type": "task_complete"}, "timestamp": "2026-11-03T02:20:00Z"},
        {"type": "user", "timestamp": "2026-11-03T03:00:00Z"},
    ]
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    assert [(b - a) // 60_000 for a, b in Activity().spans(path)] == [10, 20, 0]


def test_each_reply_is_its_own_span(tmp_path):
    path = tmp_path / "s.jsonl"
    rows = [  # CC 两轮只隔 1 分钟，也各自成段
        {"type": "user", "timestamp": "2026-11-03T01:00:00Z"},
        {"type": "system", "subtype": "turn_duration", "durationMs": 300_000, "timestamp": "2026-11-03T01:05:00Z"},
        {"type": "user", "timestamp": "2026-11-03T01:06:00Z"},
        {"type": "system", "subtype": "turn_duration", "durationMs": 120_000, "timestamp": "2026-11-03T01:08:00Z"},
        {"type": "user", "timestamp": "2026-11-03T01:09:00Z"},  # 正在跑的这一轮
    ]
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    assert [(b - a) // 60_000 for a, b in Activity().spans(path)] == [5, 2, 0]


def _secs(spans):
    return [((a // 1000) % 3600, (b // 1000) % 3600) for a, b in spans]


def test_model_spans_from_claude_code(tmp_path):
    """CC：提问到回复各块写出算模型输出，tool_use 到 tool_result 算工具运行；并行工具从第一个发出到最后一个写回。"""
    t = lambda s: f"2026-11-03T01:00:{s:02d}Z"
    def assistant(s, *blocks):  # 真实记录里 assistant 行把 message 写在记录类型前面
        return {"parentUuid": "x", "isSidechain": False, "message": {"type": "message", "role": "assistant",
                "content": [{"type": b} for b in blocks]}, "type": "assistant", "timestamp": t(s)}
    def user(s, content):
        return {"parentUuid": "x", "isSidechain": False, "type": "user", "message": {"role": "user", "content": content}, "timestamp": t(s)}
    rows = [
        user(0, "干活"),
        assistant(5, "thinking"), assistant(6, "text"), assistant(7, "tool_use"), assistant(8, "tool_use"),
        user(10, [{"type": "tool_result"}]), user(12, [{"type": "tool_result"}]),
        assistant(20, "tool_use"), user(30, [{"type": "tool_result"}]),
        assistant(40, "text"),
        {"type": "system", "subtype": "turn_duration", "durationMs": 41_000, "timestamp": t(41)},
    ]
    path = tmp_path / "s.jsonl"
    path.write_text("".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows))  # 同真实记录，紧凑写法
    tracker = Activity()
    assert _secs(tracker.spans(path, "model")) == [(0, 8), (12, 20), (30, 40)]
    assert _secs(tracker.spans(path, "turn")) == [(0, 41)]


def test_model_spans_from_codex(tmp_path):
    t = lambda s: f"2026-11-03T01:00:{s:02d}Z"
    item = lambda s, kind, **extra: {"timestamp": t(s), "type": "response_item", "payload": {"type": kind, **extra}}
    rows = [
        {"timestamp": t(0), "type": "event_msg", "payload": {"type": "task_started"}},
        item(4, "reasoning"), item(5, "function_call", name="exec"), item(9, "function_call_output"),
        item(15, "message", role="assistant"),
        {"timestamp": t(16), "type": "event_msg", "payload": {"type": "task_complete"}},
    ]
    path = tmp_path / "r.jsonl"
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    tracker = Activity()
    assert _secs(tracker.spans(path, "model")) == [(0, 5), (9, 15)]


def test_session_reads_baseline_and_mark(tmp_path):
    """已读记录：第一次见到只记起点、不覆盖；看过后只往后推。"""
    from lingnet.store import Store
    store = Store(tmp_path / "l.db")
    store.mark_session_read("claude-code", "s1", 100, only_new=True)
    store.mark_session_read("claude-code", "s1", 200, only_new=True)
    assert store.session_reads() == {("claude-code", "s1"): 100}
    store.mark_session_read("claude-code", "s1", 300)
    store.mark_session_read("claude-code", "s1", 250)
    assert store.session_reads()[("claude-code", "s1")] == 300


def test_web_folder_sort(tmp_path):
    """分组排序方式：设成按更新时间才记，改回创建顺序或删分组就清掉。"""
    from lingnet.store import Store
    store = Store(tmp_path / "l.db")
    folder = store.add_web_folder("B")
    store.set_web_folder_sort("", "updated")
    store.set_web_folder_sort(folder, "updated")
    assert store.web_folder_sorts() == {"": "updated", folder: "updated"}
    store.set_web_folder_sort("", "created")
    store.remove_web_folder(folder)
    assert store.web_folder_sorts() == {}


def test_busy_in_counts_running_chats(tmp_path):
    """宿主热重载前查 busy_in：在跑的本机对话算忙；跑它的进程已退出的残留不算，启动时清掉。"""
    from lingnet.store import Store, busy_in
    store = Store(tmp_path / "lingnet.db")
    store.add_chat_run("r1", "codex", "s1")
    assert busy_in(tmp_path) == 1
    with store._connect() as conn:
        conn.execute("UPDATE chat_runs SET pid=999999 WHERE run_id='r1'")
    assert busy_in(tmp_path) == 0
    store.clear_dead_chat_runs()
    store.add_chat_run("r2", "claude-code", None)
    store.remove_chat_run("r2")
    assert busy_in(tmp_path) == 0


def test_chain_spans_follow_handoff_and_renew(tmp_path):
    """接替、换新出来的会话：顺着首条提问里的会话 id 把前面几个会话的时段接上；/clear 命令行跳过。"""
    a, b, c = (f"{n}" * 8 + "-1111-2222-3333-444455556666" for n in "abc")

    def write(sid, text, hour):
        user = {"type": "user", "message": {"role": "user", "content": text}, "timestamp": f"2026-11-04T{hour:02d}:00:00Z"}
        done = {"type": "system", "subtype": "turn_duration", "durationMs": 1800_000, "timestamp": f"2026-11-04T{hour:02d}:30:00Z"}
        lines = [user, done] if not text.startswith("<") else [user, {**user, "message": {"role": "user", "content": f"换新：你接着会话 {b}，读交接文件"}}, done]
        (tmp_path / f"{sid}.jsonl").write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), encoding="utf-8")

    write(a, "第一条提问", 1)
    write(b, f"接替会话 {a}：它连续 3 次因 API 报错中断。", 3)
    write(c, "<command-name>/clear</command-name>", 5)
    spans, paths = Activity().chain_spans(tmp_path / f"{c}.jsonl")
    assert [p.stem for p in paths] == [c, b, a]
    assert len(spans) == 3 and spans[0][0] < spans[1][0] < spans[2][0]
    assert Activity().chain_spans(tmp_path / f"{a}.jsonl")[0] == spans[:1]


def test_cc_open_turn_not_split_by_silence_and_errors_excluded(tmp_path):
    """CC 一轮没结束时，主线长时间没记录（等子代理、跑长命令）也不断开；API 报错到续流「继续」之间不算。"""
    path = tmp_path / "s.jsonl"
    rows = [
        {"type": "user", "message": {"content": "做事"}, "timestamp": "2026-11-03T01:00:00Z"},
        {"type": "assistant", "message": {"content": []}, "timestamp": "2026-11-03T01:01:00Z"},
        # 等子代理 20 分钟，主线没记录
        {"type": "user", "message": {"content": [{"type": "tool_result"}]}, "timestamp": "2026-11-03T01:21:00Z"},
        {"type": "assistant", "isApiErrorMessage": True, "message": {"content": []}, "timestamp": "2026-11-03T01:22:00Z"},
        {"type": "user", "message": {"content": "继续"}, "timestamp": "2026-11-03T01:23:00Z"},
        {"type": "assistant", "message": {"content": []}, "timestamp": "2026-11-03T01:30:00Z"},
    ]
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    spans = Activity().spans(path)
    assert [((a // 1000) % 3600 // 60, (b // 1000) % 3600 // 60) for a, b in spans] == [(0, 22), (23, 30)]
