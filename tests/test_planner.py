import json
from types import SimpleNamespace

import pytest

from lingnet.errors import LingnetError
from lingnet.outbox import Outbox
from lingnet.planner import Planner, parse_plan, session_facts
from lingnet.store import Store


def test_session_facts_reads_model_and_cwd(tmp_path):
    cc = tmp_path / "cc.jsonl"
    cc.write_text("\n".join(json.dumps(r) for r in [
        {"type": "user", "cwd": "/w/a", "message": {"content": "hi"}},
        {"type": "assistant", "cwd": "/w/a", "message": {"model": "claude-opus-5-5", "content": []}},
        {"type": "assistant", "isApiErrorMessage": True, "message": {"model": "<synthetic>", "content": []}},
    ]))
    assert session_facts(cc) == {"model": "claude-opus-5-5", "cwd": "/w/a"}
    cx = tmp_path / "cx.jsonl"
    cx.write_text(json.dumps({"type": "turn_context", "payload": {"model": "gpt-6.1-sol", "cwd": "C:/w"}}))
    assert session_facts(cx) == {"model": "gpt-6.1-sol", "cwd": "C:/w"}
    assert session_facts(None) == {"model": "", "cwd": ""}


def test_parse_plan_takes_last_json():
    assert parse_plan('先说明\n```json\n{"order": ["a"]}\n```') == {"order": ["a"]}
    assert parse_plan('结果：{"order": ["b"], "summary": "x"}') == {"order": ["b"], "summary": "x"}
    with pytest.raises(LingnetError):
        parse_plan("没有 JSON")


def test_apply_reorders_and_spawns_parallel(tmp_path):
    store = Store(tmp_path / "l.db")
    outbox = Outbox(store, SimpleNamespace(list=lambda: []), {})
    store.pause_outbox("claude-code", "s1", True)
    ids = {t: store.add_outbox(ai="claude-code", session_id="s1", channel="chat", text=t, attachments=[], steer=False,
                               options={}, pid=0)["id"] for t in "abcdef"}
    store.update_outbox(ids["f"], state="sent")  # 排程期间已发出：不动
    planner = Planner(SimpleNamespace(store=store, outbox=outbox))
    spawned = []
    planner._spawn = lambda ai, task, attachments, settings, source: spawned.append(task) or "run-1"
    plan = {"order": [ids["c"], ids["a"], ids["f"]], "parallel": [{"ids": [ids["b"], ids["f"]], "task": "独立做 b"}],
            "reasons": {ids["c"]: "被 a 依赖", "nope": "x"}, "summary": "c 先做，b 并行"}
    result = planner._apply(("claude-code", "s1"), plan, {"model": "", "resource": "", "effort": "", "cwd": ""})
    assert spawned == ["独立做 b"]
    assert result["parallel"] == [{"ids": [ids["b"]], "run_id": "run-1", "task": "独立做 b", "texts": ["b"]}]
    assert result["reasons"] == {ids["c"]: "被 a 依赖"} and result["summary"] == "c 先做，b 并行"
    # 计划里没提到的 d、e 保持原有相对顺序排在后面；已发出的 f 原地不动
    assert [r["text"] for r in store.list_outbox("claude-code", "s1")] == ["c", "a", "d", "e", "f"]


def test_auto_gate_replans_when_queue_changes(tmp_path):
    store = Store(tmp_path / "l.db")
    outbox = Outbox(store, SimpleNamespace(list=lambda: []), {})
    planner = Planner(SimpleNamespace(store=store, outbox=outbox))
    started = []

    def start(ai, sid, model="", resource="", effort="", minimum=5):
        started.append((model, minimum))
        planner.plans[(ai, sid)] = {"state": "running"}
    planner.start = start
    add = lambda t: store.add_outbox(ai="claude-code", session_id="s1", channel="chat", text=t, attachments=[], steer=False, options={}, pid=0)
    rows = lambda: store.list_outbox("claude-code", "s1")
    gate = lambda: planner.auto_gate("claude-code", "s1", rows())
    add("a")
    add("b")
    assert gate() is False and not started  # 没开 AI 调度：照常发
    planner.set_auto("claude-code", "s1", True, model="m1")
    assert gate() is True and started == [("m1", 2)]  # 开了、排着两条：先排程，下一条等着
    assert gate() is True and len(started) == 1  # 排程中：继续等，不重复起
    planner._settled(("claude-code", "s1"))
    planner.plans[("claude-code", "s1")] = {"state": "done"}
    assert gate() is False and len(started) == 1  # 排完、队列没变：照规划发
    add("c")
    assert gate() is True and len(started) == 2  # 队列变了：重排
    planner.plans[("claude-code", "s1")] = {"state": "done"}
    store.pause_outbox("claude-code", "s1", True)
    assert gate() is False  # 队列暂停：不排
    store.pause_outbox("claude-code", "s1", False)
    store.remove_outbox(rows()[0]["id"])
    store.remove_outbox(rows()[0]["id"])
    assert gate() is False and len(started) == 2  # 只剩一条：没得排
    planner.set_auto("claude-code", "s1", False)
    assert store.outbox_autoplan("claude-code", "s1") is None


def test_auto_gate_ignores_stale_snapshot(tmp_path):
    """排程刚结束、发件箱手上还是排程前的快照（含已分出去并行的）：不该再排一次。"""
    store = Store(tmp_path / "l.db")
    planner = Planner(SimpleNamespace(store=store, outbox=Outbox(store, SimpleNamespace(list=lambda: []), {})))
    started = []
    planner.start = lambda *a, **k: started.append(a)
    for t in "abc":
        store.add_outbox(ai="claude-code", session_id="s1", channel="chat", text=t, attachments=[], steer=False, options={}, pid=0)
    planner.set_auto("claude-code", "s1", True)
    stale = store.list_outbox("claude-code", "s1")
    store.remove_outbox(stale[2]["id"])  # c 分出去并行了
    planner._settled(("claude-code", "s1"))
    planner.plans[("claude-code", "s1")] = {"state": "done"}
    assert planner.auto_gate("claude-code", "s1", stale) is False and not started


def test_spawned_session_follows_source_group(tmp_path):
    """拆出去并行做的会话不是人建的：源会话在网页组的哪个分组就进哪个，源会话不在网页组（终端、自动）就不进网页组。"""
    import asyncio
    import threading

    from lingnet.sessions import Sessions

    store = Store(tmp_path / "l.db")
    folder = store.add_web_folder("分组B")
    store.add_web_session("claude-code", "web-src", folder)
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    runs = []

    class Chat:
        id, default_mode = "claude-code", "default"

        def start_run(self, *args):
            runs.append(SimpleNamespace(id=f"run-{len(runs)}", embedded=False, folder=""))
            return runs[-1]

    node = SimpleNamespace(store=store, chats={"claude-code": Chat()}, outbox=SimpleNamespace(_loop=loop))
    node.sessions = Sessions(SimpleNamespace(list=lambda: []), node.chats, store)
    planner = Planner(node)
    settings = {"model": "", "resource": "", "effort": "", "cwd": ""}
    planner._spawn("claude-code", "t", [], settings, "web-src")
    planner._spawn("claude-code", "t", [], settings, "terminal-src")
    loop.call_soon_threadsafe(loop.stop)
    assert (runs[0].embedded, runs[0].folder) == (False, folder)
    assert (runs[1].embedded, runs[1].folder) == (True, "")
    # 拿到会话 id 后按这两项登记：进源会话的分组 / 不进网页组
    node.sessions.add_web("claude-code", "new-1", runs[0].embedded, runs[0].folder)
    node.sessions.add_web("claude-code", "new-2", runs[1].embedded, runs[1].folder)
    assert node.sessions.web_folder("claude-code", "new-1") == folder
    assert node.sessions.web_folder("claude-code", "new-2") is None
