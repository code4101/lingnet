"""发件箱：消息先入库、一条一条派发；引导立刻并入；失败留在原位可改了重发；重启不丢。"""
import asyncio
import time

import pytest

from lingnet.errors import LingnetError, NotDelivered
from lingnet.outbox import Outbox, to_parts
from lingnet.store import Store


class FakeTerminals:
    """终端组：sessions 是活着的 CC 进程（status idle/busy/waiting），sent 记下打进去的内容。"""

    def __init__(self):
        self.sessions = {"s1": {"session_id": "s1", "pid": 11, "status": "idle", "updated_at": 0, "control": "iterm"}}
        self.sent: list[tuple[str, list]] = []
        self.records: list[dict] = []
        self.fail = None
        self.failed_turn = False
        #: 旧会话 → 接替它的新会话（首条提问引用了旧会话的交接文件）
        self.successors: dict[str, str] = {}

    def successor(self, sid, live):
        return next((item for item in live if item["session_id"] == self.successors.get(sid)), None)

    def turn_failed(self, sid):
        return self.failed_turn

    def list(self):
        return [dict(item) for item in self.sessions.values()]

    def send(self, sid, parts, submit, request_id):
        if self.fail:
            raise self.fail
        self.sent.append((sid, parts))
        item = self.sessions[sid]
        item.update(status="busy", updated_at=time.time() * 1000)

    def transcript(self, sid):
        raise LookupError("还没有记录")

    def items(self, sid, after=None):
        return {"items": self.records}

    def finish(self, sid):
        self.sessions[sid].update(status="idle", updated_at=time.time() * 1000 + 1)


class FakeRun:
    def __init__(self, backend, prompt, sid, steerable):
        self.id, self.prompt, self.session_id, self.steerable = f"r{len(backend.runs)}", prompt, sid, steerable
        self.done, self.busy, self.events, self.steers = False, True, [], []
        self.red = False  # 因 API 报错停着
        self.delivered, self.last_error = getattr(backend, "deliver", True), ""  # AI 收到了提问

    @property
    def light(self):
        return "red" if self.red else "yellow" if self.busy else "green"

    def emit(self, event):
        self.events.append(event)

    async def interrupt(self):
        self.done, self.busy = True, False


class FakeChat:
    def __init__(self, steerable=True):
        self.runs: dict[str, FakeRun] = {}
        self.steerable = steerable
        self.fail = None

    def check_attachments(self, attachments):
        return attachments

    def start_run(self, prompt, sid, mode, attachments, model, effort, cwd, resource, embedded=False):
        if self.fail:
            raise self.fail
        run = FakeRun(self, prompt, sid, self.steerable)
        self.runs[run.id] = run
        return run

    async def steer_run(self, run_id, prompt, attachments):
        self.runs[run_id].steers.append(prompt)
        await asyncio.sleep(0.01)  # 真的引导要等 AI 回话：这期间别的派发可能在等锁
        return True


@pytest.fixture
def box(tmp_path):
    return Outbox(Store(tmp_path / "l.db"), FakeTerminals(), {"codex": FakeChat(False), "claude-code": FakeChat(True)})


def run(coro):
    return asyncio.run(coro)


def states(box, ai, sid):
    return [(item["text"], item["state"]) for item in box.view(ai, sid)["items"]]


def test_terminal_sends_one_at_a_time(box):
    box.add("claude-code", "s1", "terminal", "第一条", [])
    box.add("claude-code", "s1", "terminal", "第二条", [])
    run(box.tick())
    assert [parts for _, parts in box.terminals.sent] == [[{"text": "第一条"}]]
    run(box.tick())  # CC 还在跑第一条：第二条不发
    assert len(box.terminals.sent) == 1
    box.terminals.records = [{"kind": "user", "text": "第一条"}]
    box.terminals.finish("s1")
    run(box.tick())
    assert states(box, "claude-code", "s1") == [("第二条", "sent")]
    assert len(box.terminals.sent) == 2


def test_terminal_queue_waits_after_api_error(box):
    """一轮因 API 报错停下时 CC 也显示空闲：队列不发，等续流「继续」正常跑完一轮再发。"""
    box.add("claude-code", "s1", "terminal", "第一条", [])
    box.add("claude-code", "s1", "terminal", "第二条", [])
    run(box.tick())
    box.terminals.records = [{"kind": "user", "text": "第一条"}]
    box.terminals.failed_turn = True
    box.terminals.finish("s1")
    run(box.tick())
    assert len(box.terminals.sent) == 1 and states(box, "claude-code", "s1") == [("第二条", "pending")]
    assert box.view("claude-code", "s1")["failed_turn"]
    box.terminals.failed_turn = False  # 「继续」那一轮正常结束
    run(box.tick())
    assert [parts[0]["text"] for _, parts in box.terminals.sent] == ["第一条", "第二条"]


def test_turn_failed_reads_last_main_message(tmp_path):
    import json
    from lingnet.terminals import Terminals

    path = tmp_path / "projects" / "p" / "s1.jsonl"
    path.parent.mkdir(parents=True)
    def write(*records):
        path.write_text("".join(json.dumps(r) + "\n" for r in records))
    terms = Terminals(claude_dir=tmp_path, platform="test")
    user = {"type": "user", "message": {"content": "做事"}}
    error = {"type": "assistant", "isApiErrorMessage": True, "message": {"content": [{"type": "text", "text": "API Error: 499"}]}}
    reply = {"type": "assistant", "message": {"content": [{"type": "text", "text": "好了"}]}}
    write(user, error, {"type": "system", "subtype": "x"}, {"type": "user", "isMeta": True, "message": {"content": "提醒"}})
    assert terms.turn_failed("s1")
    write(user, error, {"type": "user", "message": {"content": "继续"}})
    assert not terms.turn_failed("s1")  # 「继续」已发出，这一轮还在跑
    write(user, error, {"type": "user", "message": {"content": "继续"}}, reply)
    assert not terms.turn_failed("s1")
    assert not terms.turn_failed("没有")


def test_terminal_steer_goes_in_while_busy_and_waits_on_confirm_box(box):
    box.terminals.sessions["s1"]["status"] = "busy"
    box.add("claude-code", "s1", "terminal", "排着", [])
    box.add("claude-code", "s1", "terminal", "引导这条", [], steer=True)
    run(box.tick())
    assert [parts[0]["text"] for _, parts in box.terminals.sent] == ["引导这条"]
    box.terminals.sessions["s1"]["status"] = "waiting"
    item = box.add("claude-code", "s1", "terminal", "确认框时不发", [], steer=True)
    run(box.tick())
    assert len(box.terminals.sent) == 1 and box.store.get_outbox(item["id"])["state"] == "pending"


def test_terminal_failure_stays_and_follows_clear(box):
    box.terminals.fail = NotDelivered("找不到窗口")
    item = box.add("claude-code", "s1", "terminal", "发不出去", [])
    run(box.tick())
    assert states(box, "claude-code", "s1") == [("发不出去", "failed")]
    # /clear 换了会话 id：同一进程，排着的消息跟过去
    box.terminals.sessions = {"s2": {"session_id": "s2", "pid": 11, "status": "idle", "updated_at": 0, "control": "iterm"}}
    box.terminals.fail = None
    box.store.update_outbox(item["id"], updated_at=0)
    run(box.tick())
    assert box.store.get_outbox(item["id"])["session_id"] == "s2"


def test_terminal_queue_follows_handoff_to_new_process(box):
    """续流钩子接替：旧 CC 退出、新进程跑接替提示词。排队的跟到新会话，等它跑完接替这一轮再发。"""
    box.terminals.failed_turn = True  # 旧会话因 API 报错停下
    item = box.add("claude-code", "s1", "terminal", "排着的", [])
    run(box.tick())
    assert box.terminals.sent == []
    box.terminals.failed_turn = False
    box.terminals.sessions = {"s2": {"session_id": "s2", "pid": 22, "status": "busy", "updated_at": 0, "control": "iterm"}}
    run(box.tick())  # 还没找到接替者：留在旧会话
    assert box.store.get_outbox(item["id"])["session_id"] == "s1"
    box.terminals.successors = {"s1": "s2"}
    run(box.tick())
    row = box.store.get_outbox(item["id"])
    assert (row["session_id"], row["pid"], row["state"]) == ("s2", 22, "pending") and box.terminals.sent == []
    box.terminals.finish("s2")  # 接替的这一轮跑完
    run(box.tick())
    assert box.terminals.sent == [("s2", [{"text": "排着的"}])]


def test_successor_reads_first_prompt(tmp_path):
    import json
    from lingnet.terminals import Terminals

    def write(sid, *texts):
        path = tmp_path / "projects" / "p" / f"{sid}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps({"type": "user", "message": {"content": t}}) + "\n" for t in texts))
    write("new", "接替会话 old：先读交接文件 /x/.claude/hooks/handoff/old.md 了解任务")
    write("other", "随便问问", "顺便看看 /x/.claude/hooks/handoff/old.md")  # 只看首条提问
    terms = Terminals(claude_dir=tmp_path, platform="test")
    live = [{"session_id": "other", "pid": 1}, {"session_id": "new", "pid": 2}]
    assert terms.successor("old", live)["session_id"] == "new"
    assert terms.successor("new", live) is None


def test_terminal_unconfirmed_returns_to_queue_when_cc_exits(box):
    box.add("claude-code", "s1", "terminal", "进程退了", [])
    run(box.tick())
    box.terminals.sessions = {}
    run(box.tick())
    assert states(box, "claude-code", "s1") == [("进程退了", "pending")]


def test_chat_queue_runs_in_order_and_survives_restart(box, tmp_path):
    chat = box.chats["codex"]
    box.add("codex", "c1", "chat", "一", [], {"model": "m"})
    box.add("codex", "c1", "chat", "二", [])
    started = run(box.dispatch("codex", "c1"))
    assert started.prompt == "一" and started.events[0]["type"] == "queued_prompt"
    run(box.tick())
    assert states(box, "codex", "c1") == [("二", "pending")]
    # 灵网重启：新实例从库里接着发
    again = Outbox(Store(tmp_path / "l.db"), box.terminals, box.chats)
    started.done = True
    started.busy = False
    second = run(again.dispatch("codex", "c1"))
    assert second.prompt == "二" and states(again, "codex", "c1") == []
    assert len(chat.runs) == 2


def test_chat_queue_holds_before_restart(box):
    """灵网要重启：排队的本机对话消息不开新的一轮（重启会把它杀掉），放开后照常发。"""
    box.hold()
    box.add("codex", "c1", "chat", "一", [])
    assert run(box.dispatch("codex", "c1")) is None
    assert box.view("codex", "c1")["holding"] and states(box, "codex", "c1") == [("一", "pending")]
    box.hold_until = 0
    assert run(box.dispatch("codex", "c1")).prompt == "一"


def test_chat_queue_waits_for_handoff_and_moves(box, tmp_path):
    """网页对话续流接替：新会话还没拿到 id 时旧会话的队列不另开一轮；接替完成后转到新会话。"""
    from lingnet.sessions import Sessions

    chat = box.chats["claude-code"]
    handing = FakeRun(chat, "接替", None, True)
    handing.replaces = "s1"
    chat.runs[handing.id] = handing
    box.add("claude-code", "s1", "chat", "排着的", [])
    run(box.tick())
    assert list(chat.runs) == [handing.id]
    sessions = Sessions.__new__(Sessions)
    sessions.store, sessions.chats, sessions.invalidate = box.store, {}, lambda: None
    sessions.store.session_names = lambda: {("claude-code", "s1"): "名字"}
    sessions.succeed("claude-code", "s1", "s2")
    assert states(box, "claude-code", "s2") == [("排着的", "pending")] and states(box, "claude-code", "s1") == []


def test_chat_failure_keeps_message_editable(box):
    chat = box.chats["claude-code"]
    chat.fail = RuntimeError("渠道报错")
    item = box.add("claude-code", "c1", "chat", "别丢", [])
    box.add("claude-code", "c1", "chat", "后面的", [])
    assert run(box.dispatch("claude-code", "c1")) is None
    assert states(box, "claude-code", "c1") == [("别丢", "failed"), ("后面的", "pending")]
    run(box.tick())  # 失败的挡在前面，后面的不越过它
    assert not chat.runs
    box.edit("claude-code", "c1", item["id"], text="改过了")
    chat.fail = None
    started = run(box.dispatch("claude-code", "c1"))
    assert started.prompt == "改过了"


def test_chat_steer_and_force(box):
    cc, cx = box.chats["claude-code"], box.chats["codex"]
    box.add("claude-code", "c1", "chat", "开头", [])
    first = run(box.dispatch("claude-code", "c1"))
    box.add("claude-code", "c1", "chat", "插话", [], steer=True)
    run(box.dispatch("claude-code", "c1"))
    assert first.steers == ["插话"] and first.events[-1]["type"] == "steered"
    # Codex 不能追加：先打断这一轮，停下后第一个发引导的这条
    box.add("codex", "x1", "chat", "第一轮", [])
    long = run(box.dispatch("codex", "x1"))
    box.add("codex", "x1", "chat", "排着", [])
    box.add("codex", "x1", "chat", "马上发", [], steer=True)
    run(box.dispatch("codex", "x1"))
    assert long.done and long.steered_off  # 引导打断：停下只提示一句，不算报错
    nxt = run(box.dispatch("codex", "x1"))
    assert nxt.prompt == "马上发" and cc is not cx


def test_pause_after_manual_stop(box):
    box.add("codex", "x1", "chat", "一", [])
    first = run(box.dispatch("codex", "x1"))
    box.add("codex", "x1", "chat", "二", [])
    box.pause("codex", "x1", True)
    first.done, first.busy = True, False
    assert run(box.dispatch("codex", "x1")) is None
    box.pause("codex", "x1", False)
    assert run(box.dispatch("codex", "x1")).prompt == "二"


def test_parts_put_images_where_tags_are():
    assert to_parts("看 [Image #1] 这里", [{"tag": "[Image #1]", "path": "/a.png"}]) == [
        {"text": "看 "}, {"path": "/a.png"}, {"text": " 这里"}]


def test_chat_red_light_holds_queue(box):
    """网页会话报错停着（红灯）：进程空闲也不发下一条；续流跑完转绿才发；红灯结束则暂停队列。"""
    chat = box.chats["codex"]
    box.add("codex", "r1", "chat", "一", [])
    first = run(box.dispatch("codex", "r1"))
    box.add("codex", "r1", "chat", "二", [])
    first.busy, first.red = False, True  # API 499，CC 出了个结果、进程空闲
    assert run(box.dispatch("codex", "r1")) is None
    assert box.view("codex", "r1")["failed_turn"]
    first.red = False  # 「继续」正常跑完
    second = run(box.dispatch("codex", "r1"))
    assert second.prompt == "二" and not box.view("codex", "r1")["failed_turn"]
    box.add("codex", "r1", "chat", "三", [])
    second.done, second.busy, second.red = True, False, True  # 续流、接替都没成
    assert run(box.dispatch("codex", "r1")) is None
    assert box.view("codex", "r1")["paused"]
    box.pause("codex", "r1", False)  # 人看过后点「继续」：不再反复暂停
    third = run(box.dispatch("codex", "r1"))
    assert third.prompt == "三" and len(chat.runs) == 3


def test_dispatch_reads_queue_after_lock(box):
    """后台循环正在引导时页面又触发派发：等锁之后按最新队列判断，同一条不会引导两次。"""
    box.add("claude-code", "d1", "chat", "一", [])
    first = run(box.dispatch("claude-code", "d1"))
    box.add("claude-code", "d1", "chat", "引导", [], steer=True)

    async def race():
        async with box._guard():  # 后台循环正占着锁
            waiting = asyncio.create_task(box.dispatch("claude-code", "d1"))  # 页面加了一条，派发在等锁
            await asyncio.sleep(0)
            await box._tick()  # 后台循环这一遍把引导发了
        await waiting
    run(race())
    assert first.steers == ["引导"]


def test_chat_message_not_lost_when_run_ends_before_delivery(box):
    """开起的一轮没让 AI 收到提问就结束了（如渠道不匹配直接报错）：这条退回原位标未能发送、带原因，不凭空消失。"""
    chat = box.chats["codex"]
    chat.deliver = False
    box.add("codex", "n1", "chat", "一", [])
    first = run(box.dispatch("codex", "n1"))
    assert box.view("codex", "n1")["items"][0]["state"] == "sent"  # 开起了，等 AI 确认收到
    first.last_error = "这个会话是用 AI 搭配的 API 渠道开的"
    first.done, first.busy = True, False
    run(box.tick())
    [row] = box.view("codex", "n1")["items"]
    assert row["text"] == "一" and row["state"] == "failed" and "API 渠道" in row["error"]
    box.add("codex", "n1", "chat", "二", [])
    assert run(box.dispatch("codex", "n1")) is None and len(chat.runs) == 1  # 未能发送的挡着，后面的不越过它


def test_restart_resumes_interrupted_chat_runs(box):
    """重启打断的本机对话：按原设置给会话排一条续跑；已有排队的不加，连续续跑超过上限不再续。"""
    from types import SimpleNamespace
    from lingnet.chat.base import CHAT_RESUME_MAX, resume_attempt
    from lingnet.node import Node
    store = box.store
    opts = {"model": "gpt-x", "effort": "high", "resource": "combo", "resumes": 0}
    store.add_chat_run("r1", "codex", "s1", opts)
    store.add_chat_run("r2", "codex", "s1", opts)  # 同一会话两轮只续一次
    store.add_chat_run("r3", "codex", "s2", opts | {"resumes": CHAT_RESUME_MAX})
    store.add_chat_run("r4", "claude-code", "s3", opts)
    box.add("claude-code", "s3", "chat", "排着的", [])
    with store._connect() as conn:
        conn.execute("UPDATE chat_runs SET pid=999999")
    fake = SimpleNamespace(store=store, outbox=box, chats=box.chats)
    Node._resume_chats(fake, store.clear_dead_chat_runs())
    rows = store.list_outbox("codex", "s1")
    assert len(rows) == 1 and resume_attempt(rows[0]["text"]) == 1
    assert rows[0]["options"] == {"model": "gpt-x", "effort": "high", "resource": "combo"}
    assert store.list_outbox("codex", "s2") == []
    assert [r["text"] for r in store.list_outbox("claude-code", "s3")] == ["排着的"]


def test_reorder_changes_send_order_without_counting_as_edit(box):
    """拖动调整顺序：发送照新顺序；不算编辑（最后编辑时间不变）；已发出的不能拖。"""
    for text in ("一", "二", "三"):
        box.add("claude-code", "s1", "terminal", text, [])
    ids = {item["text"]: item["id"] for item in box.view("claude-code", "s1")["items"]}
    before = {item["id"]: item["updated_at"] for item in box.view("claude-code", "s1")["items"]}
    items = box.reorder("claude-code", "s1", [ids["三"], ids["一"], ids["二"]])
    assert [item["text"] for item in items] == ["三", "一", "二"]
    assert all(item["updated_at"] == before[item["id"]] for item in items)
    run(box.tick())
    assert [parts for _, parts in box.terminals.sent] == [[{"text": "三"}]]
    with pytest.raises(LingnetError):
        box.reorder("claude-code", "s1", [ids["一"], ids["三"]])  # 「三」已发出
    box.reorder("claude-code", "s1", [ids["二"], ids["一"]])
    assert [text for text, state in states(box, "claude-code", "s1") if state == "pending"] == ["二", "一"]


def test_chat_queue_waits_for_ai_dispatch_gate(box):
    """AI 调度：排程还没出结果时下一条等着，引导的照发；放开后按队列发。"""
    held = {"on": True}
    box.gate = lambda ai, sid, rows: held["on"]
    box.add("claude-code", "s1", "chat", "一", [])
    assert run(box.dispatch("claude-code", "s1")) is None
    assert states(box, "claude-code", "s1") == [("一", "pending")]
    box.add("claude-code", "s1", "chat", "引导", [], steer=True)
    assert run(box.dispatch("claude-code", "s1")).prompt == "引导"
    held["on"] = False
    run(box.tick())
    assert [r.prompt for r in box.chats["claude-code"].runs.values()] == ["引导"]  # 引导那轮还没完
