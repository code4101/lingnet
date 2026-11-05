import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from lingnet import Lingnet
from lingnet.chat.codex import rollout_items
from lingnet.errors import LingnetError
from lingnet.feedback import Feedback
from lingnet.terminals import _page

from tests.test_lingnet import ADMIN, FakeHost, QuietPlatform, bearer

CLAUDE_SID = "11111111-2222-3333-4444-555555555555"
CODEX_SID = "01a1780f-f3d0-7111-80dd-f4aa4f0976d4"


def _claude_record(uuid, kind, content, ts="2026-11-01T01:00:00Z"):
    return {"type": kind, "uuid": uuid, "timestamp": ts, "cwd": "/work/demo",
            "message": {"role": kind, "content": content}}


@pytest.fixture
def homes(tmp_path):
    claude = tmp_path / "claude"
    folder = claude / "projects" / "-work-demo"
    folder.mkdir(parents=True)
    records = [
        _claude_record("u1", "user", "做一个设置页"),
        _claude_record("a1", "assistant", [{"type": "thinking", "thinking": "想一想"}]),
        _claude_record("a2", "assistant", [{"type": "tool_use", "id": "t1", "name": "Edit", "input": {}}]),
        _claude_record("r1", "user", [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]),
        _claude_record("a3", "assistant", [{"type": "text", "text": "设置页做好了，加了六个按钮。"}]),
        _claude_record("u2", "user", [{"type": "text", "text": "按钮太多"},
                                      {"type": "text", "text": "只留保存"}]),
        _claude_record("a4", "assistant", [{"type": "text", "text": "已精简"}]),
        _claude_record("n1", "user", "<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>"),
        _claude_record("a5", "assistant", [{"type": "text", "text": "后台任务完成了"}]),
    ]
    (folder / f"{CLAUDE_SID}.jsonl").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n")

    codex = tmp_path / "codex"
    day = codex / "sessions" / "2026" / "11" / "01"
    day.mkdir(parents=True)
    events = [{"type": "session_meta", "payload": {"cwd": "/work/codex"}}]
    for item in (
        {"type": "UserMessage", "id": "cu1", "content": [{"type": "text", "text": "检查代理"}]},
        {"type": "AgentMessage", "id": "msg_c1", "content": [{"type": "Text", "text": "代理正常"}]},
    ):
        events.append({"timestamp": "2026-11-01T02:00:00Z", "type": "event_msg",
                       "payload": {"type": "item_completed", "item": item}})
    (day / f"rollout-2026-11-01T10-00-00-{CODEX_SID}.jsonl").write_text(
        "\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n")
    return claude, codex


@pytest.fixture
def store(tmp_path, homes):
    return Feedback(tmp_path / "feedback.db", claude_dir=homes[0], codex_home=homes[1])


def test_message_ids_come_from_records_not_positions(homes):
    claude, codex = homes
    path = claude / "projects" / "-work-demo" / f"{CLAUDE_SID}.jsonl"
    _, items = _page(path, path.stat().st_size)
    mids = [(i["kind"], i.get("mid")) for i in items if i["kind"] in ("user", "text")]
    # 终端里后台任务通知是一行说明，不带 id；本机对话里它是用户消息，也能评价
    assert mids == [("user", "u1"), ("text", "a3"), ("user", "u2"), ("user", "u2#1"), ("text", "a4"), ("text", "a5")]
    # 工具、思考不带 mid
    assert all("mid" not in i for i in items if i["kind"] in ("tool", "thinking", "tool_result"))
    codex_items = rollout_items(next((codex / "sessions").glob("**/*.jsonl")))
    assert [(i["kind"], i["mid"]) for i in codex_items] == [("user", "cu1"), ("text", "msg_c1")]


def test_downvote_with_context_then_edit_by_id(store):
    saved = store.save("claude-code", CLAUDE_SID, "a3", "down")
    snap = saved["snapshot"]
    assert saved["role"] == "assistant" and snap["text"].startswith("设置页做好了")
    assert snap["prompt"] == "做一个设置页" and snap["prompt_mid"] == "u1" and snap["tools"] == ["Edit"]
    assert snap["cwd"] == "/work/demo"
    # 带 id 补类别、评论、期望：还是同一条
    again = store.save("claude-code", CLAUDE_SID, "a3", "down", ["ui-not-clean", "ui-not-clean"],
                       "按钮太多", "只留一个保存按钮", feedback_id=saved["id"])
    assert again["id"] == saved["id"] and again["categories"] == ["ui-not-clean"]
    assert again["created_at"] == saved["created_at"] and again["snapshot"] == snap
    # 带 id 反复改不产生重复样本
    for _ in range(3):
        store.save("claude-code", CLAUDE_SID, "a3", "up", ["ui-not-clean"], "按钮太多", feedback_id=saved["id"])
    assert store.query()["total"] == 1
    assert store.list_for("claude-code", CLAUDE_SID, "a3")[0]["rating"] == "up"
    # 清空评价且无文字 → 删除
    assert store.save("claude-code", CLAUDE_SID, "a3", "", feedback_id=saved["id"]) is None
    assert store.query()["total"] == 0
    # 改别的消息的反馈要报错
    other = store.save("claude-code", CLAUDE_SID, "a3", remark="x")
    with pytest.raises(LingnetError):
        store.save("claude-code", CLAUDE_SID, "u1", remark="y", feedback_id=other["id"])


def test_one_message_many_comments(store):
    first = store.save("claude-code", CLAUDE_SID, "a3", remark="第一条", tag="文风")
    second = store.save("claude-code", CLAUDE_SID, "a3", remark="第二条")
    assert first["id"] != second["id"]
    assert [r["remark"] for r in store.list_for("claude-code", CLAUDE_SID, "a3")] == ["第一条", "第二条"]
    # 改其中一条、删其中一条，另一条不受影响
    store.save("claude-code", CLAUDE_SID, "a3", remark="第一条改过", tag="文风", feedback_id=first["id"])
    store.delete(second["id"])
    assert [r["remark"] for r in store.list_for("claude-code", CLAUDE_SID, "a3")] == ["第一条改过"]



def test_remark_alone_is_kept_and_survives_rating(store, tmp_path):
    # 纯评论：不点好坏也能存
    saved = store.save("claude-code", CLAUDE_SID, "a3", remark="  先记下这个回答的写法，以后再归类  ")
    assert saved["rating"] == "" and saved["remark"] == "先记下这个回答的写法，以后再归类"
    # 之后点赞、补类别都带着原来的评论
    again = store.save("claude-code", CLAUDE_SID, "a3", "up", remark=saved["remark"], feedback_id=saved["id"])
    assert again["id"] == saved["id"] and again["remark"] == saved["remark"]
    # 清空评论且没有评价 → 删除
    assert store.save("claude-code", CLAUDE_SID, "a3", feedback_id=saved["id"]) is None
    # 旧库没有 remark 列：打开时补上
    import sqlite3
    db = sqlite3.connect(tmp_path / "old.db")
    db.execute("CREATE TABLE feedback (id TEXT PRIMARY KEY, ai TEXT NOT NULL, session_id TEXT NOT NULL,"
               " message_id TEXT NOT NULL, role TEXT NOT NULL, rating TEXT NOT NULL DEFAULT '',"
               " categories TEXT NOT NULL DEFAULT '[]', comment TEXT NOT NULL DEFAULT '', expected TEXT NOT NULL DEFAULT '',"
               " snapshot TEXT NOT NULL DEFAULT '{}', derived TEXT NOT NULL DEFAULT '[]', created_at REAL NOT NULL,"
               " updated_at REAL NOT NULL, UNIQUE (ai, session_id, message_id))")
    db.commit()
    db.close()
    old = Feedback(tmp_path / "old.db", claude_dir=store.claude_dir, codex_home=store.codex_home)
    assert old.save("claude-code", CLAUDE_SID, "a3", remark="补上了")["remark"] == "补上了"
    # 旧库的「一条消息一条」唯一约束已去掉：同一条消息能再加一条
    old.save("claude-code", CLAUDE_SID, "a3", remark="再来一条")
    assert len(old.list_for("claude-code", CLAUDE_SID, "a3")) == 2

def test_user_message_feedback_carries_answer(store):
    saved = store.save("claude-code", CLAUDE_SID, "u2#1", "down", comment="我的要求说得不清楚")
    assert saved["role"] == "user" and saved["snapshot"]["text"] == "只留保存"
    assert saved["snapshot"]["answer"] == "已精简" and saved["snapshot"]["prompt"] == "按钮太多\n\n只留保存"
    first = store.save("claude-code", CLAUDE_SID, "u2", "up")
    assert first["snapshot"]["answer"] == "已精简"


def test_notification_shown_as_user_message_can_be_rated(store):
    saved = store.save("claude-code", CLAUDE_SID, "n1", "up")
    assert saved["role"] == "user" and saved["snapshot"]["answer"] == "后台任务完成了"


def test_codex_messages(store):
    saved = store.save("codex", CODEX_SID, "msg_c1", "down", ["unverified"])
    assert saved["snapshot"]["prompt"] == "检查代理" and saved["snapshot"]["cwd"] == "/work/codex"
    assert store.query(ai="codex", category="unverified")["total"] == 1
    assert store.query(ai="claude-code")["total"] == 0


def test_rejects_unknown_messages_categories_and_ids(store):
    with pytest.raises(LookupError):
        store.save("claude-code", CLAUDE_SID, "nope", "down")
    with pytest.raises(LingnetError):
        store.save("claude-code", CLAUDE_SID, "a3", "down", ["no-such-category"])
    with pytest.raises(LingnetError):
        store.save("claude-code", "../etc", "a3", "down")
    with pytest.raises(LingnetError):
        store.save("claude-code", "*", "a3", "down")
    with pytest.raises(LingnetError):
        store.save("gemini", CLAUDE_SID, "a3", "down")
    assert store.query()["total"] == 0


def test_categories_are_reusable_vocabulary(store):
    keys = {c["key"] for c in store.categories()}
    assert "ui-not-clean" in keys
    custom = store.add_category("命名不清楚")
    assert store.add_category("命名不清楚")["key"] == custom["key"]  # 同名复用
    store.save("codex", CODEX_SID, "msg_c1", "down", [custom["key"]])
    renamed = store.update_category(custom["key"], label="命名含糊")
    assert renamed["count"] == 1
    store.update_category(custom["key"], archived=True)
    assert custom["key"] not in {c["key"] for c in store.categories(include_archived=False)}
    with pytest.raises(LingnetError):
        store.update_category(custom["key"], label="前端设计不够简洁优雅")
    lines = [json.loads(line) for line in store.export(category=custom["key"])]
    assert lines[0]["category_labels"] == ["命名含糊"] and lines[0]["snapshot"]["text"] == "代理正常"


def test_snapshot_survives_deleted_session(store, homes):
    first = store.save("claude-code", CLAUDE_SID, "a3", "down")
    next((homes[0] / "projects").glob(f"*/{CLAUDE_SID}.jsonl")).unlink()
    updated = store.save("claude-code", CLAUDE_SID, "a3", "down", comment="仍可修改", feedback_id=first["id"])
    assert updated["comment"] == "仍可修改" and updated["snapshot"]["prompt"] == "做一个设置页"


def test_derived_refs_keep_raw_feedback(store):
    saved = store.save("claude-code", CLAUDE_SID, "a3", "down", comment="原话")
    linked = store.save("claude-code", CLAUDE_SID, "a3", "down", comment="原话", derived=["memory:ui.md", "memory:ui.md"],
                        feedback_id=saved["id"])
    assert linked["derived"] == ["memory:ui.md"] and linked["id"] == saved["id"]
    # 不传 derived 不会清掉已有引用
    assert store.save("claude-code", CLAUDE_SID, "a3", "up", comment="原话", feedback_id=saved["id"])["derived"] == ["memory:ui.md"]


def test_feedback_api_is_admin_only(tmp_path, homes):
    instance = Lingnet(FakeHost(tmp_path / "data"), QuietPlatform())
    instance.node.feedback.claude_dir, instance.node.feedback.codex_home = homes
    app = FastAPI()
    for router in instance.routers():
        app.include_router(router)
    client = TestClient(app)
    base = "/api/lingnet/admin/feedback"
    body = {"ai": "claude-code", "session_id": CLAUDE_SID, "message_id": "a3", "rating": "down"}
    assert client.post(base, json=body).status_code == 403
    assert client.get(base, headers=bearer(instance)).status_code == 403  # 设备令牌不能读人工反馈
    assert client.get("/api/lingnet/feedback", headers=bearer(instance)).status_code == 404
    item = client.post(base, headers=ADMIN, json=body).json()["item"]
    item2 = client.post(base, headers=ADMIN, json={**body, "categories": ["verbose"], "comment": "太长", "id": item["id"]}).json()["item"]
    assert item2["id"] == item["id"]
    # 不带 id 是同一条消息的另一条
    extra = client.post(base, headers=ADMIN, json={**body, "remark": "另一条"}).json()["item"]
    assert extra["id"] != item["id"]
    assert client.delete(f"{base}/{extra['id']}", headers=ADMIN).status_code == 200
    assert client.post(base, headers=ADMIN, json={**body, "message_id": "zzz"}).status_code == 404
    assert client.post(base, headers=ADMIN, json={**body, "categories": ["nope"]}).status_code == 400
    listed = client.get(base, headers=ADMIN, params={"category": "verbose"}).json()
    assert listed["total"] == 1 and listed["items"][0]["comment"] == "太长"
    assert client.get(base, headers=ADMIN, params={"session_id": CLAUDE_SID, "ai": "codex"}).json()["total"] == 0
    exported = client.get(f"{base}/export", headers=ADMIN)
    assert exported.headers["content-type"].startswith("application/x-ndjson")
    assert json.loads(exported.text.splitlines()[0])["category_labels"] == ["啰嗦或无效文字"]
    created = client.post(f"{base}/categories", headers=ADMIN, json={"label": "没写测试"}).json()
    assert any(c["key"] == created["key"] for c in client.get(f"{base}/categories", headers=ADMIN).json())
    assert client.delete(f"{base}/{item['id']}", headers=ADMIN).status_code == 200
    assert client.get(f"{base}/{item['id']}", headers=ADMIN).status_code == 404


def test_remark_tag_defaults_and_custom(store):
    # 评论默认标签「评论」，可改成任意标签，之后不传标签就沿用
    saved = store.save("claude-code", CLAUDE_SID, "a3", remark="写得啰嗦")
    assert saved["tag"] == "评论"
    fid = saved["id"]
    custom = store.save("claude-code", CLAUDE_SID, "a3", remark="写得啰嗦", tag=" 文风 ", feedback_id=fid)
    assert custom["tag"] == "文风"
    assert store.save("claude-code", CLAUDE_SID, "a3", "up", remark="写得啰嗦", feedback_id=fid)["tag"] == "文风"
    # 空标签回到默认；没有评论就没有标签
    assert store.save("claude-code", CLAUDE_SID, "a3", remark="写得啰嗦", tag="", feedback_id=fid)["tag"] == "评论"
    assert store.save("claude-code", CLAUDE_SID, "a3", "up", tag="文风", feedback_id=fid)["tag"] == ""
    # 按标签筛选、搜索评论正文、列出用过的标签
    store.save("claude-code", CLAUDE_SID, "a3", remark="写得啰嗦", tag="文风", feedback_id=fid)
    assert store.query(tag="文风")["total"] == 1 and store.query(tag="评论")["total"] == 0
    assert store.query(q="啰嗦")["total"] == 1
    assert store.tags() == ["文风", "评论"]


def test_favorites_and_collection(store):
    # 收藏的是一轮问答：在回答上点，记在这一轮的提问上，快照有问有答
    fav = store.star("claude-code", CLAUDE_SID, "a3")
    assert fav["kind"] == "favorite" and fav["message_id"] == "u1"
    assert fav["snapshot"]["prompt"] == "做一个设置页" and fav["snapshot"]["answer"] == "设置页做好了，加了六个按钮。"
    # 在提问上再点是同一条收藏
    assert store.star("claude-code", CLAUDE_SID, "u1")["created_at"] == fav["created_at"]
    store.star("codex", CODEX_SID, "msg_c1")
    store.save("claude-code", CLAUDE_SID, "u2", remark="按钮太多要记住", tag="前端")
    assert set(store.starred("claude-code", CLAUDE_SID)) == {"u1", "a3"}

    every = store.collection()
    assert every["total"] == 3 and every["items"][0]["kind"] == "comment"
    assert [i["message_id"] for i in store.collection(kind="favorite")["items"]] == ["cu1", "u1"]
    # 标签只筛评论；搜索同时搜收藏的原文
    assert [i["kind"] for i in store.collection(tag="前端")["items"]] == ["comment"]
    assert [i["message_id"] for i in store.collection(q="六个按钮")["items"]] == ["u1"]
    assert store.collection(ai="codex")["total"] == 1
    assert store.counts() == {"favorite": 2, "comment": 1, "tags": [{"tag": "前端", "count": 1}]}

    # 提问拆成几条（图文混发）时都一起亮
    store.star("claude-code", CLAUDE_SID, "u2#1")
    assert set(store.starred("claude-code", CLAUDE_SID)) == {"u1", "a3", "u2", "u2#1", "a4"}
    store.unstar("claude-code", CLAUDE_SID, "a4")
    # 在回答上取消，整轮取消
    store.unstar("claude-code", CLAUDE_SID, "a3")
    assert store.starred("claude-code", CLAUDE_SID) == []
    with pytest.raises(LingnetError):
        store.star("claude-code", CLAUDE_SID, "bad id!")


def test_old_answer_favorites_move_to_prompt(store, tmp_path):
    import sqlite3
    with sqlite3.connect(store.path) as db:
        snap = {"role": "assistant", "text": "设置页做好了，加了六个按钮。", "prompt": "做一个设置页", "prompt_mid": "u1"}
        db.execute("INSERT INTO favorites VALUES ('claude-code', ?, 'a3', 'assistant', ?, 1.0)", (CLAUDE_SID, json.dumps(snap)))
        db.execute("INSERT INTO favorites VALUES ('claude-code', ?, 'u1', 'user', '{}', 2.0)", (CLAUDE_SID,))
        db.execute("INSERT INTO favorites VALUES ('claude-code', ?, 'a4', 'assistant', ?, 3.0)",
                   (CLAUDE_SID, json.dumps({**snap, "text": "已精简", "prompt": "按钮太多", "prompt_mid": "u2#0"})))
    again = Feedback(store.path, claude_dir=store.claude_dir, codex_home=store.codex_home)
    items = again.collection(kind="favorite")["items"]
    assert [(i["message_id"], i["role"]) for i in items] == [("u2#0", "user"), ("u1", "user")]
    assert items[0]["snapshot"]["answer"] == "已精简" and items[0]["snapshot"]["answer_mid"] == "a4"


def test_multiple_tags_counted_and_filtered_one_by_one(store):
    # 逗号隔开是多个标签：各标签分别计数（合计可超过评论数），按任一标签都能筛到
    first = store.save("claude-code", CLAUDE_SID, "a3", remark="新点子", tag="创新， 设计,创新")
    assert first["tag"] == "创新,设计"
    store.save("claude-code", CLAUDE_SID, "a4", remark="版面乱", tag="设计")
    counts = store.counts()
    assert counts["comment"] == 2 and counts["tags"] == [{"tag": "设计", "count": 2}, {"tag": "创新", "count": 1}]
    assert store.query(tag="创新")["total"] == 1 and store.query(tag="设计")["total"] == 2
    assert store.collection(tag="设计")["total"] == 2 and store.query(tag="创")["total"] == 0
    assert store.tags() == ["设计", "创新", "评论"]


def test_rename_tag_everywhere_and_merge(store):
    store.save("claude-code", CLAUDE_SID, "a3", remark="一", tag="创新,设计")
    store.save("claude-code", CLAUDE_SID, "a4", remark="二", tag="设计")
    assert store.rename_tag("设计", "版式") == 2
    assert [t["tag"] for t in store.counts()["tags"]] == ["版式", "创新"]
    # 改成已有标签即合并，不重复
    assert store.rename_tag("创新", "版式") == 1
    assert store.counts()["tags"] == [{"tag": "版式", "count": 2}]


def test_queued_comment_binds_after_message_is_sent(tmp_path):
    """排队中的消息上写评论：还在排队时跟着它改会话、改正文；发出去进了会话记录后存成那条提问的正式评论。"""
    import time as _time
    from lingnet.feedback import Feedback
    now = _time.time() * 1000
    records = {("claude-code", "s2"): [
        {"kind": "user", "text": "继续", "ts": str(now - 3_600_000), "mid": "old"},   # 评论之前就有的同名消息：不挂
        {"kind": "user", "text": "[Image #1] 把这里的按钮改圆一点", "ts": str(now + 1000), "mid": "m-new"},
        {"kind": "text", "text": "好的", "ts": str(now + 2000), "mid": "a1"},
    ]}
    fb = Feedback(tmp_path / "f.db", resolver=lambda ai, sid: (records.get((ai, sid), []), "/w"))
    row = {"id": "o1", "ai": "claude-code", "session_id": "s1", "text": "[Image #1] 把这里的按钮改圆一点"}
    fb.queue_comment("o1", "claude-code", "s1", row["text"], "这条是我随手提的，优先级低")
    # 还在排队、被接替挪到 s2：跟过去，不绑
    assert fb.bind_queued({"o1": {**row, "session_id": "s2"}}) == 0
    assert fb.queued_comments(["o1"])["o1"][0]["session_id"] == "s2"
    # 发出去了（发件箱里没了）：在 s2 的会话记录里找到这条提问，存成正式评论
    assert fb.bind_queued({}) == 1
    assert fb.queued_comments(["o1"]) == {}
    [saved] = fb.list_for("claude-code", "s2", "m-new")
    assert (saved["message_id"], saved["remark"]) == ("m-new", "这条是我随手提的，优先级低")


def test_queued_comment_edit_keeps_tag_and_empty_deletes(tmp_path):
    """排队评论和消息下的评论一样带标签、能改；改成空即删除。"""
    from lingnet.feedback import Feedback
    fb = Feedback(tmp_path / "f.db", resolver=lambda ai, sid: ([], "/w"))
    c = fb.queue_comment("o1", "claude-code", "s1", "原文", "先记一笔", "待办")
    assert fb.queued_comments(["o1"])["o1"][0]["tag"] == "待办"
    fb.update_queued(c["id"], "改过的", "版式,待办")
    got = fb.queued_comments(["o1"])["o1"][0]
    assert (got["remark"], got["tag"]) == ("改过的", "版式,待办")
    fb.update_queued(c["id"], "  ")
    assert fb.queued_comments(["o1"]) == {}
