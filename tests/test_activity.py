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
