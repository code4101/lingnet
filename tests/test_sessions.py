"""「会话」四组汇总：互斥与优先级、网页组登记与关闭、历史分页搜索、恢复时回到原工作目录。"""
import json
import os
from types import SimpleNamespace

import pytest

from lingnet import terminals as terminals_module
from lingnet.chat import claude_code as chat_module
from lingnet.chat import codex as codex_module
from lingnet.store import Store
from lingnet.errors import NotInTerminal
from lingnet.terminal_backends import TerminalBackend


class FakeTerminal(TerminalBackend):
    """测试用终端组适配：终端里直接运行的 CC（entrypoint=cli）算在终端里，不碰真 iTerm2。"""
    label = "iTerm2"

    def decorate(self, items):
        for item in items:
            item.update(control="iterm" if item["entrypoint"] == "cli" else "", iterm="")
        return sorted(items, key=lambda item: item["started_at"])

    def control(self, item, action, parts, submit):
        if item["control"] != "iterm":
            raise NotInTerminal("这个会话不在终端里")
        return "ok"
from tests.test_chat import events, fake_claude, wait_pending  # noqa: F401  复用假的 Claude Code
from tests.test_codex import write_history
from tests.test_lingnet import ADMIN, client, lingnet, runs  # noqa: F401  复用节点与应用夹具

S = "/api/lingnet/admin/sessions"
CHAT = "/api/lingnet/admin/chat/claude-code"
#: 测试里的“活进程”：本进程和父进程，外加一个借用本进程 pid 的登记文件名
ME, PARENT = os.getpid(), os.getppid()


@pytest.fixture
def local(lingnet, tmp_path, monkeypatch):
    """把节点的 CC 目录换成临时目录，终端组用假适配（不碰真 iTerm2），历史索引用假数据。"""
    claude_dir = tmp_path / "claude"
    (claude_dir / "sessions").mkdir(parents=True)
    terminals = lingnet.node.terminals
    monkeypatch.setattr(terminals, "claude_dir", claude_dir)
    monkeypatch.setattr(terminals, "backend", FakeTerminal("darwin"))
    monkeypatch.setattr(terminals_module, "_alive", lambda pid: pid in (ME, PARENT, 1))
    index = {"claude-code": [], "codex": []}
    monkeypatch.setattr(lingnet.chats["claude-code"], "index", lambda: [dict(e) for e in index["claude-code"]])
    monkeypatch.setattr(lingnet.chats["claude-code"], "lookup", lambda sid: None)
    monkeypatch.setattr(lingnet.chats["codex"], "index", lambda: [dict(e) for e in index["codex"]])
    monkeypatch.setattr(chat_module, "get_session_info", lambda sid, directory=None: None)
    return SimpleNamespace(dir=claude_dir, index=index, node=lingnet.node)


def register(claude_dir, pid, session_id, entrypoint="cli", **extra):
    data = {"pid": pid, "sessionId": session_id, "kind": "interactive", "name": "", "status": "idle",
            "entrypoint": entrypoint, "startedAt": pid, "statusUpdatedAt": 5, **extra}
    (claude_dir / "sessions" / f"{pid}.json").write_text(json.dumps(data))


def entry(sid, updated, name="", cwd="/w"):
    return {"id": sid, "updated_at": updated, "name": name or sid, "cwd": cwd}


def ids(items):
    return [item["id"] for item in items]


def test_groups_are_exclusive_with_priority(client, local):
    # 终端里的 CC（cli）：其中 both 同时登记在网页组 → 算终端组
    register(local.dir, ME, "both", status="busy")
    # 程序拉起的 CC：web-auto 也登记在网页组 → 算网页组；auto-only 算自动组
    register(local.dir, PARENT, "web-auto", entrypoint="sdk-cli")
    register(local.dir, 1, "auto-only", entrypoint="sdk-cli", statusUpdatedAt=9)
    for sid in ("both", "web-auto", "web-only"):
        local.node.sessions.add_web("claude-code", sid)
    local.index["claude-code"] = [entry(sid, n) for n, sid in enumerate(
        ["old", "both", "web-auto", "web-only", "auto-only", "newer"])]
    view = client.get(S, headers=ADMIN).json()
    assert view["terminal_label"] == "iTerm2"
    assert ids(view["terminal"]) == ["both"] and ids(view["web"]) == ["web-auto", "web-only"]
    assert ids(view["auto"]) == ["auto-only"]
    assert view["history_counts"]["claude-code"] == 2  # 历史条目数不用打开历史：old、newer
    term, auto = view["terminal"][0], view["auto"][0]
    assert (term["group"], term["status"], term["control"], term["pid"]) == ("terminal", "busy", True, ME)
    assert (auto["control"], auto["pid"], auto["status"]) == (False, 1, "idle")
    assert all(item["status"] == "idle" and item["run_id"] is None for item in view["web"])
    # 历史去掉三个活组
    history = client.get(f"{S}/history", headers=ADMIN).json()
    assert ids(history["items"]) == ["newer", "old"] and not history["has_more"]
    assert history["items"][0]["status"] == "closed" and history["items"][0]["group"] == "history"
    # 往网页组里的终端会话发消息：报错让人去终端发
    response = client.post(f"{CHAT}/runs", headers=ADMIN, json={"prompt": "hi", "session_id": "both"})
    assert response.status_code == 409 and "终端里运行" in response.json()["detail"]
    # 终端标签关了：仍登记在网页组的回到网页组
    (local.dir / "sessions" / f"{ME}.json").unlink()
    view = client.get(S, headers=ADMIN).json()
    assert view["terminal"] == [] and ids(view["web"]) == ["both", "web-auto", "web-only"]


def test_no_terminal_group_on_other_platforms(client, local, monkeypatch):
    monkeypatch.setattr(local.node.terminals, "backend", None)
    register(local.dir, ME, "cli-but-no-terminal")
    view = client.get(S, headers=ADMIN).json()
    assert view["terminal_label"] == "" and view["terminal"] == [] and ids(view["auto"]) == ["cli-but-no-terminal"]


def test_web_run_registers_and_close_moves_to_history(client, local, fake_claude):
    run = client.post(f"{CHAT}/runs", headers=ADMIN, json={"prompt": "新问题", "permission_mode": "default"}).json()
    pending = wait_pending(client)
    # session 事件一到就登记进网页组，运行中显示 busy 和 run_id
    [item] = client.get(S, headers=ADMIN).json()["web"]
    assert (item["ai"], item["id"], item["status"], item["run_id"]) == ("claude-code", "s1", "busy", run["run_id"])
    assert item["name"] == "新问题"  # 记录还没进索引时用本轮提问当名字
    response = client.post(f"{S}/claude-code/s1/close", headers=ADMIN)
    assert response.status_code == 409
    client.post(f"{CHAT}/runs/{run['run_id']}/permissions/{pending[0]['request_id']}", headers=ADMIN, json={"allow": True})
    list(events(client, run["run_id"]))
    assert client.get(S, headers=ADMIN).json()["web"][0]["status"] == "idle"
    local.index["claude-code"] = [entry("s1", 100, name="CC 自己的标题")]
    assert client.post(f"{S}/claude-code/s1/close", headers=ADMIN).json() == {"ok": True}
    assert client.get(S, headers=ADMIN).json()["web"] == []
    [closed] = client.get(f"{S}/history", headers=ADMIN).json()["items"]
    assert (closed["id"], closed["name"]) == ("s1", "CC 自己的标题")
    assert client.post(f"{S}/gemini/s1/close", headers=ADMIN).status_code == 404


def test_embedded_run_stays_out_of_web_group(client, local, fake_claude):
    """嵌在宿主页面里发起的会话（如读论文的讨论栏）不进网页组，续问、接替也不进。"""
    run = client.post(f"{CHAT}/runs", headers=ADMIN, json={"prompt": "论文问题", "permission_mode": "bypassPermissions",
                                                          "embedded": True}).json()
    list(events(client, run["run_id"]))
    assert client.get(S, headers=ADMIN).json()["web"] == []
    local.node.sessions.add_web("claude-code", "s1")  # 普通登记（续问）也不进
    assert client.get(S, headers=ADMIN).json()["web"] == []
    local.node.sessions.succeed("claude-code", "s1", "s2")  # 接替者同样是嵌入会话
    local.node.sessions.add_web("claude-code", "s2")
    assert client.get(S, headers=ADMIN).json()["web"] == []


def test_resume_registers_immediately_and_uses_session_cwd(client, local, fake_claude, tmp_path, monkeypatch):
    project = tmp_path / "other-project"
    project.mkdir()
    monkeypatch.setattr(chat_module, "get_session_info", lambda sid, directory=None: SimpleNamespace(
        session_id=sid, cwd=str(project)) if sid == "old" else None)
    local.index["claude-code"] = [entry("old", 1, cwd=str(project))]
    run = client.post(f"{CHAT}/runs", headers=ADMIN, json={"prompt": "接着问", "session_id": "old", "permission_mode": "default"}).json()
    # 恢复：不等 session 事件，立即进网页组，从历史里消失
    assert ids(client.get(S, headers=ADMIN).json()["web"])[0] == "old"
    assert client.get(f"{S}/history", headers=ADMIN).json()["items"] == []
    pending = wait_pending(client)
    client.post(f"{CHAT}/runs/{run['run_id']}/permissions/{pending[0]['request_id']}", headers=ADMIN, json={"allow": True})
    list(events(client, run["run_id"]))
    assert fake_claude[0].options.resume == "old" and fake_claude[0].options.cwd == str(project)
    # 新会话仍在节点工作目录
    assert local.node.chats["claude-code"].session_cwd(None) == local.node.chats["claude-code"].workdir()
    assert local.node.chats["claude-code"].session_cwd("gone") == local.node.chats["claude-code"].workdir()


def test_history_pages_and_searches_across_ais(client, local, tmp_path, monkeypatch):
    local.index["claude-code"] = [entry(f"cc-{n}", n * 10, name=f"任务{n}", cwd=f"/repo/{n}") for n in range(5)]
    local.index["codex"] = [entry("cx-1", 25, name="磁盘空间", cwd="/tmp/work")]
    first = client.get(f"{S}/history", headers=ADMIN, params={"limit": 3}).json()
    assert ids(first["items"]) == ["cc-4", "cc-3", "cx-1"] and first["has_more"]
    assert first["items"][2]["ai"] == "codex"
    second = client.get(f"{S}/history", headers=ADMIN, params={"limit": 3, "offset": 3}).json()
    assert ids(second["items"]) == ["cc-2", "cc-1", "cc-0"] and not second["has_more"]
    search = lambda q: ids(client.get(f"{S}/history", headers=ADMIN, params={"q": q}).json()["items"])
    assert search("任务2") == ["cc-2"]
    assert search("/REPO/1") == ["cc-1"]  # 工作目录，不区分大小写
    assert search("CX-") == ["cx-1"]  # id
    # 灵网显示名优先，也参与搜索
    assert client.post(f"{S}/codex/cx-1/rename", headers=ADMIN, json={"name": " 清理磁盘 "}).json() == {"name": "清理磁盘"}
    assert search("清理") == ["cx-1"]
    assert client.post(f"{S}/codex/cx-1/rename", headers=ADMIN, json={"name": "a\nb"}).status_code == 400


def test_codex_history_fills_name_and_cwd_lazily(lingnet, tmp_path, monkeypatch):
    monkeypatch.setattr(codex_module, "CODEX_HOME", tmp_path / "codex")
    session_id = write_history(tmp_path / "codex")
    chat = lingnet.chats["codex"]
    [item] = chat.index()
    assert item["id"] == session_id and item["cwd"] is None and item["name"] == "磁盘空间"
    assert chat.fill(item)["cwd"] == "/tmp/work"
    (tmp_path / "codex" / "session_index.jsonl").unlink()
    assert chat.fill(chat.index()[0])["name"] == "看下磁盘"  # 没命名用首句


def test_index_is_cached(client, local, monkeypatch):
    calls = []
    monkeypatch.setattr(local.node.chats["claude-code"], "index", lambda: calls.append(1) or [entry("a", 1)])
    for _ in range(3):
        client.get(f"{S}/history", headers=ADMIN)
        client.get(S, headers=ADMIN)
    assert len(calls) == 1


def test_terminal_name_follows_terminal_and_web_order(client, local):
    register(local.dir, ME, "term")
    before = client.get(S, headers=ADMIN).json()["terminal"][0]["name"]
    response = client.post(f"{S}/claude-code/term/rename", headers=ADMIN, json={"name": "我的终端"})
    assert response.status_code == 409 and "iTerm2" in response.json()["detail"]
    local.node.store.rename_session("claude-code", "term", "灵网旧名")  # 以前存下的名字不覆盖终端标题
    assert client.get(S, headers=ADMIN).json()["terminal"][0]["name"] == before
    for sid in ("a", "b", "c"):
        local.node.sessions.add_web("claude-code", sid)
    local.node.sessions.add_web("codex", "x")
    local.node.sessions.add_web("claude-code", "a")  # 已登记的不动顺序
    assert ids(client.get(S, headers=ADMIN).json()["web"]) == ["a", "b", "c", "x"]
    assert client.put(f"{S}/web-order", headers=ADMIN, json={"ids": ["x", "c"]}).json() == {"ok": True}
    assert ids(client.get(S, headers=ADMIN).json()["web"]) == ["x", "c", "a", "b"]
    local.node.sessions.add_web("claude-code", "new")
    assert ids(client.get(S, headers=ADMIN).json()["web"])[-1] == "new"


def test_web_folders_group_web_sessions(client, local):
    register(local.dir, ME, "term")
    for sid in ("a", "b"):
        local.node.sessions.add_web("claude-code", sid)
    one = client.post(f"{S}/folders", headers=ADMIN, json={"name": "调研"}).json()
    two = client.post(f"{S}/folders", headers=ADMIN, json={"name": "出题"}).json()
    assert [f["name"] for f in client.get(S, headers=ADMIN).json()["folders"]] == ["调研", "出题"]
    assert client.post(f"{S}/claude-code/b/move", headers=ADMIN, json={"folder": one["id"]}).json() == {"ok": True}
    web = client.get(S, headers=ADMIN).json()["web"]
    assert {s["id"]: s["folder"] for s in web} == {"a": "", "b": one["id"]}
    assert client.post(f"{S}/claude-code/a/move", headers=ADMIN, json={"folder": "nope"}).status_code >= 400
    assert client.post(f"{S}/claude-code/term/move", headers=ADMIN, json={"folder": one["id"]}).status_code == 409
    client.put(f"{S}/folders/order", headers=ADMIN, json={"ids": [two["id"], one["id"]]})
    assert client.put(f"{S}/folders/{one['id']}", headers=ADMIN, json={"name": "调研2"}).json()["name"] == "调研2"
    assert [f["name"] for f in client.get(S, headers=ADMIN).json()["folders"]] == ["出题", "调研2"]
    client.delete(f"{S}/folders/{one['id']}", headers=ADMIN)  # 删分组：会话回到默认网页组
    view = client.get(S, headers=ADMIN).json()
    assert [f["id"] for f in view["folders"]] == [two["id"]]
    assert {s["id"]: s["folder"] for s in view["web"]} == {"a": "", "b": ""}


def test_terminal_input_outside_terminal_is_409(client, local):
    register(local.dir, ME, "auto", entrypoint="sdk-cli")
    for sid in ("auto", "ended"):
        response = client.post(f"/api/lingnet/admin/terminals/{sid}/input", headers=ADMIN, json={"text": "hi"})
        assert response.status_code == 409 and "不在终端里" in response.json()["detail"]


def test_legacy_terminal_names_migrate(tmp_path):
    import sqlite3
    db = tmp_path / "lingnet.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE terminal_names (session_id TEXT PRIMARY KEY, name TEXT NOT NULL)")
        conn.execute("INSERT INTO terminal_names VALUES ('s-old', '旧名字')")
    assert Store(db).session_names() == {("claude-code", "s-old"): "旧名字"}
    store = Store(db)  # 重复迁移不覆盖新改的名字
    store.rename_session("claude-code", "s-old", "新名字")
    assert Store(db).session_names() == {("claude-code", "s-old"): "新名字"}


def test_renew_terminal_clears_then_sends_handoff(client, local, monkeypatch):
    """终端组「换新」：同一个标签先 /clear，再粘贴指向交接文件的提示词；还在跑时不让换。"""
    from lingnet import terminals as tm
    register(local.dir, ME, "term")
    transcript = local.dir / "projects" / "p" / "term.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text(json.dumps({"type": "user", "cwd": "/w", "message": {"content": "旧任务"}}), encoding="utf-8")
    sent = []
    monkeypatch.setattr(local.node.terminals.backend, "control", lambda item, action, parts, submit: sent.append((parts, submit)) or "ok")
    monkeypatch.setattr(tm.time, "sleep", lambda s: None)
    assert client.post(f"{S}/claude-code/term/renew", headers=ADMIN).json() == {"terminal": True}
    assert sent[0] == (["/clear"], True)
    doc = local.dir / "hooks" / "handoff" / "term.md"
    assert str(doc) in sent[1][0][0] and sent[1][1] and "旧任务" in doc.read_text(encoding="utf-8")
    register(local.dir, ME, "term", status="busy")
    assert client.post(f"{S}/claude-code/term/renew", headers=ADMIN).status_code == 409


def test_session_stopped_on_api_error_is_marked_failed(client, local):
    """停下时最近一轮因 API 报错中断：会话栏标红点；「继续」正常跑完后消失，在跑时不标。"""
    register(local.dir, 1, "auto-err", entrypoint="sdk-cli")
    path = local.dir / "projects" / "p" / "auto-err.jsonl"
    path.parent.mkdir(parents=True)
    user = {"type": "user", "message": {"content": "做事"}}
    error = {"type": "assistant", "isApiErrorMessage": True, "message": {"content": [{"type": "text", "text": "API Error: 499"}]}}
    path.write_text("".join(json.dumps(r) + "\n" for r in (user, error)))
    assert client.get(S, headers=ADMIN).json()["auto"][0]["failed"] is True
    register(local.dir, 1, "auto-err", entrypoint="sdk-cli", status="busy")
    assert client.get(S, headers=ADMIN).json()["auto"][0]["failed"] is False
    reply = {"type": "assistant", "message": {"content": [{"type": "text", "text": "好了"}]}}
    path.write_text("".join(json.dumps(r) + "\n" for r in (user, error, {"type": "user", "message": {"content": "继续"}}, reply)))
    register(local.dir, 1, "auto-err", entrypoint="sdk-cli")
    assert client.get(S, headers=ADMIN).json()["auto"][0]["failed"] is False


def test_outbox_reorder_route(client, local):
    """PUT /outbox/{ai}/{sid}/order 不被 /{item_id} 截走；返回新顺序，传错的报 400 类错误。"""
    O = "/api/lingnet/admin/outbox/claude-code/q1"
    local.node.store.pause_outbox("claude-code", "q1", True)  # 暂停：只排不发
    ids = [client.post(O, headers=ADMIN, json={"channel": "chat", "text": t}).json()["item"]["id"] for t in "abc"]
    body = client.put(f"{O}/order", headers=ADMIN, json={"ids": [ids[2], ids[0], ids[1]]}).json()
    assert [item["text"] for item in body["items"]] == ["c", "a", "b"]
    assert [item["text"] for item in client.get(O, headers=ADMIN).json()["items"]] == ["c", "a", "b"]
    assert client.put(f"{O}/order", headers=ADMIN, json={"ids": ["nope"]}).status_code >= 400


def test_session_lists_the_sessions_it_replaces(client, local):
    """续流接替的新会话（首条提问「接替会话 <旧 id>」）带上 replaces：页面据此跟过去、把草稿带上。"""
    a, b = (f"{n}" * 8 + "-1111-2222-3333-444455556666" for n in "ab")
    register(local.dir, 1, b, entrypoint="sdk-cli")
    folder = local.dir / "projects" / "p"
    folder.mkdir(parents=True)
    def write(sid, text):
        record = {"type": "user", "message": {"role": "user", "content": text}, "timestamp": "2026-11-05T07:00:00Z"}
        (folder / f"{sid}.jsonl").write_text(json.dumps(record, ensure_ascii=False) + "\n")
    write(a, "做事")
    write(b, f"接替会话 {a}：它连续 3 次因 API 报错中断。先读交接文件 handoff/{a}.md")
    [item] = client.get(S, headers=ADMIN).json()["auto"]
    assert (item["id"], item["replaces"]) == (b, [a])


def test_outbox_queued_comment_routes(client, local):
    """排队消息上写评论：队列视图带上评论；删掉这条排队消息，评论一起删。"""
    O = "/api/lingnet/admin/outbox/claude-code/qc"
    local.node.store.pause_outbox("claude-code", "qc", True)
    item = client.post(O, headers=ADMIN, json={"channel": "chat", "text": "改一下按钮"}).json()["item"]
    comment = client.post(f"{O}/{item['id']}/comments", headers=ADMIN, json={"remark": "顺手的小改动"}).json()
    [listed] = client.get(O, headers=ADMIN).json()["items"]
    assert [c["remark"] for c in listed["comments"]] == ["顺手的小改动"]
    assert client.delete(f"{O}/{item['id']}/comments/{comment['id']}", headers=ADMIN).json() == {"ok": True}
    assert client.get(O, headers=ADMIN).json()["items"][0]["comments"] == []
    client.post(f"{O}/{item['id']}/comments", headers=ADMIN, json={"remark": "再写一条"})
    client.delete(f"{O}/{item['id']}", headers=ADMIN)
    assert local.node.feedback.queued_comments([item["id"]]) == {}
    assert client.post(f"{O}/nope/comments", headers=ADMIN, json={"remark": "x"}).status_code == 404
