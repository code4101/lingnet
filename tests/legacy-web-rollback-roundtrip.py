"""Apply the Node test's rollback bundle to a new, isolated legacy store."""

import asyncio
import base64
import gc
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

from lingnet.feedback import Feedback
from lingnet.store import Store


if sys.argv[1] == "--dispatch-terminal-branch":
    import time
    from unittest.mock import patch
    from urllib.parse import urlsplit

    from fastapi import HTTPException
    from fastapi.testclient import TestClient
    from lingnet.chat.claude_code import ClaudeChat
    from lingnet.host import Host
    from lingnet.server import Service

    target, home, cli = (Path(value).resolve(strict=True) for value in sys.argv[2:5])
    address, sid, item, expected, previously_bound = sys.argv[5:10]
    url = urlsplit(address)
    assert url.scheme == "http" and url.port and url.netloc == f"127.0.0.1:{url.port}"
    assert not (url.path or url.query or url.fragment)
    profile = home.parent
    for name in ("ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
        os.environ.pop(name, None)
    os.environ.update(HOME=str(profile), USERPROFILE=str(profile), CLAUDE_CONFIG_DIR=str(home),
                      CODEX_HOME=str(profile / "codex"), DSH_HOME=str(profile / "dsh"),
                      ANTHROPIC_BASE_URL=address, ANTHROPIC_API_KEY="claude-fixture",
                      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    supplier = {"id": "legacy-branch-supplier", "kind": "anthropic", "base_url": address,
                "models": ["claude-sonnet-4-6"]}

    class BranchHost(Host):
        def data_dir(self):
            return profile

        def lingnet_dir(self):
            return target

        def list_resources(self):
            return [supplier]

        def get_resource(self, resource_id):
            if resource_id == supplier["id"]:
                return {**supplier, "api_key": "claude-fixture"}
            return None

        def admin_dependency(self):
            def deny_admin():
                raise HTTPException(403)
            return deny_admin

    async def stop_price_catalog():
        pass

    ai = "claude-code"
    with patch.object(Path, "home", return_value=profile), patch.object(ClaudeChat, "executable", return_value=str(cli)):
        service = Service(target, host_adapter=BranchHost(), detached_chats=False)
        node = service.lingnet.node
        node.terminals.claude_dir = home
        node.price_catalog.start = lambda: None
        node.price_catalog.stop = stop_price_catalog
        assert node.store.is_embedded(ai, sid)
        if previously_bound:
            assert node.store.get_outbox(item) is None
            assert node.store.web_rollback_native_thread(ai, sid) == previously_bound
        with TestClient(service.app):
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                native = node.store.web_rollback_native_thread(ai, sid)
                if native != sid and node.store.get_outbox(item) is None:
                    text = node.sessions.chat_history_items(ai, sid)
                    if any(row.get("text") == expected for row in text):
                        break
                time.sleep(.1)
            else:
                row = node.store.get_outbox(item) or {}
                turn = node.store.chat_turn(ai, sid) or {}
                raise AssertionError(f"legacy terminal branch did not settle: "
                                     f"queue={row.get('state')} {row.get('error', '')}; "
                                     f"turn={turn.get('status')} {turn.get('error', '')}; bound={native != sid}")
            if previously_bound:
                assert native == previously_bound
                time.sleep(1)
            receipt = node.store.outbox_receipt(item)
            assert receipt and receipt["delivery"]["delivered"]
            print(json.dumps({"native": native, "receipt": receipt["id"]}), flush=True)
    raise SystemExit(0)


if sys.argv[1] == "--init-terminal-settings":
    from lingnet.migration_copy import stage_migration_copy

    target, copy = (Path(arg).resolve() for arg in sys.argv[2:4])
    target.mkdir()
    (target / "node.json").write_text(json.dumps({"node_id": "synthetic-old-node"}), encoding="utf-8")
    store = Store(target / "lingnet.db")
    Feedback(target / "feedback.db")
    ai = "claude-code"
    store.save_chat_session_settings(ai, "native-model-thread", {"model": "old-opus", "effort": "low", "resource": "old-supplier",
                                                                 "fixture_other_option": "preserved"})
    store.add_web_session(ai, "private-model-thread", "initial-web")
    store.save_chat_session_settings(ai, "private-model-thread", {"model": "private-model"})
    store.set_outbox_autoplan(ai, "native-model-thread", True, {"model": "old-opus", "resource": "old-supplier", "effort": "low"})
    store.set_outbox_autoplan(ai, "private-model-thread", True, {"model": "private"})
    print(json.dumps({"copy_id": stage_migration_copy(target, copy, mode="stopped-copy")["copy_id"]}))
    raise SystemExit(0)


if sys.argv[1] == "--init-terminal":
    from lingnet.migration_copy import stage_migration_copy

    target, copy = (Path(arg).resolve() for arg in sys.argv[2:4])
    target.mkdir()
    (target / "node.json").write_text(json.dumps({"node_id": "synthetic-old-node"}), encoding="utf-8")
    store = Store(target / "lingnet.db")
    feedback = Feedback(target / "feedback.db")
    ai, session = "claude-code", "old-terminal-original"
    image = target / "uploads" / "legacy-image.gif"
    image.parent.mkdir()
    image.write_bytes(base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"))
    attachment = {"path": str(image), "name": image.name, "size": image.stat().st_size,
                  "media_type": "image/gif", "tag": "[Image #3]"}
    for index, (identifier, text) in enumerate((("inherited-retired", "待派发后退休"), ("inherited-review", "正在输入 [Image #3]"),
                                                ("inherited-retry", "确认未送达"))):
        request_id = identifier + "-request"
        store.add_outbox(id=identifier, request_id=request_id, ai=ai, session_id=session, channel="terminal", pid=0,
                         text=text, position=float(index + 1), attachments=[attachment] if index == 1 else [])
        if index:
            store.update_outbox(identifier, state="sent", sent_at=1)
            store.claim_terminal_request(request_id, "b" * 64)
            store.finish_terminal_request(request_id, "uncertain")
        else:
            store.update_outbox(identifier, editing=True)
    store.add_outbox(id="inherited-pause", request_id="inherited-pause-request", ai=ai, session_id=session,
                     channel="terminal", pid=0, kind="pause", text="", control={"resume_at": 1}, position=4.0)
    feedback.queue_comment("inherited-review", ai, session, "正在输入 [Image #3]", "原待发批注")
    feedback.queue_comment("inherited-review", ai, session, "正在输入 [Image #3]", "准备删除的旧批注")
    store.save_chat_session_settings(ai, session, {"model": "sealed-terminal-model", "effort": "high"})
    store.pause_outbox(ai, session, True)
    print(json.dumps({"copy_id": stage_migration_copy(target, copy, mode="stopped-copy")["copy_id"]}))
    raise SystemExit(0)


if sys.argv[1] in ("--init-layout", "--init-folder-settings", "--init-folder-deletion", "--init-folder-access"):
    target = Path(sys.argv[2]).resolve()
    target.mkdir()
    store = Store(target / "lingnet.db")
    store.rename_web_folder("initial-web", "Web")
    if sys.argv[1] == "--init-folder-access":
        store.set_web_folder_permissions("initial-web", {"manage": ["legacy-owner"], "edit": ["legacy-editor"],
                                                        "read": ["legacy-reader"]}, "legacy-owner")
    defaults = sys.argv[1] == "--init-folder-settings"
    settings = {"harness": "codex", "configs": {"codex": {
        "model": "previous-model", "effort": "low", "resource": "fixed-source", "permission_mode": "read-only"},
        "claude-code": {"model": "other-model", "resource": "other-source", "permission_mode": "bypassPermissions"}},
        "limit": 7} if defaults else None
    folder = store.add_web_folder("Destination", settings=settings)
    if defaults:
        store.set_web_folder_cwd(folder, "C:/original")
        store.set_web_folder_sort(folder, "updated")
    if sys.argv[1] == "--init-folder-deletion":
        print(json.dumps([folder, store.add_web_folder("Surviving group")]))
    else:
        print(folder)
    raise SystemExit(0)

bundle_path = Path(sys.argv[1]).resolve()
target = Path(sys.argv[2]).resolve()
target.mkdir(exist_ok=True)
bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
(target / "node.json").write_text(json.dumps({"node_id": bundle["node"]}), encoding="utf-8")
store = Store(target / "lingnet.db")
terminal_legacy = bundle.get("terminalLegacyChanges", [])
terminal_new = bundle.get("terminalChanges", [])
terminal_order = {group["session"]: group["items"] for group in bundle.get("terminalQueueOrder", [])}
settled_comments = bundle.get("terminalCommentChanges", [])
terminal_models = bundle.get("terminalModelSettings", [])
terminal_autoplan = bundle.get("terminalAutoPlans", [])
automatic_branches = [session for session in bundle["sessions"] if session.get("automatic")]
if automatic_branches:
    Feedback(target / "feedback.db")
old_terminal_models = {}
for patch in terminal_models:
    original = store.chat_session_settings("claude-code", patch["session"])
    old_terminal_models[patch["session"]] = original
    assert all(original.get(key) == value for key, value in patch["expected"].items())
annotated = [item for item in terminal_new if item.get("comments")]
terminal_feedback = Feedback(target / "feedback.db") if annotated or settled_comments else None
if any(session.get("retired") for session in bundle["sessions"]):
    store.rename_web_folder("initial-web", "Web")
retained = {}
original_controls = {}
edited_legacy_control = None
original_layout = {}
for group in bundle.get("layout", []):
    for entry in group["expected"]:
        key = entry["ai"], entry["id"]
        parent = entry["parent"]
        store.add_web_session(*key, group["folder"], (parent["ai"], parent["id"]) if parent else None)
        original_layout[key] = group["folder"]


def check_files(files, entries):
    assert len(files) == len(entries)
    for file, entry in zip(files, entries):
        path = Path(file["path"])
        assert path.is_relative_to(target / "uploads")
        assert (file["name"], file["media_type"], file["size"], path.read_bytes()) == (
            entry["name"], entry["type"], entry["size"], base64.b64decode(entry["base64"])
        )


for session in bundle["sessions"]:
    ai, sid = session["ai"], session["id"]
    if session["base"] is not None and (ai, sid) not in original_layout:
        store.add_web_session(ai, sid, session["folder"])
    rename = session.get("nameChange")
    if rename and rename["expected"] is not None:
        store.rename_session(ai, sid, rename["expected"])
    runtime = session.get("runtime")
    if runtime and session["base"] is not None:
        store.save_chat_session_settings(ai, sid, {**runtime["expected"], "fixture_extra": "preserved"})
    if any("guide" in item for item in session["queue"]) and session["queuePause"]["expected"]:
        store.pause_outbox(ai, sid, True)
    for item in (*session["completed"], *session["queue"], *session.get("settledControls", []), *session.get("retired", []),
                 *session.get("cancelledTriggers", [])):
        if not (item["id"].startswith("old-outbox-") or item.get("guide") == "legacy" or
                "legacyTrigger" in item or "expectedNotBefore" in item):
            continue
        original = item["messages"][0] if "messages" in item else item
        files = []
        for index, entry in enumerate(original.get("attachments", [])):
            path = target / "uploads" / f'{item["id"]}-{index}'
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(base64.b64decode(entry["base64"]))
            files.append({"path": str(path), "name": entry["name"], "size": entry["size"], "media_type": entry["type"],
                          "kind": "image" if entry["type"] == "image/gif" else "file"})
        retained[item["id"]] = files
        control = item.get("control", {})
        options = control.get("options", {})
        initial_options = {"resume_at": 1} if control.get("kind") == "pause" and "expectedOptions" in control else options
        store.add_outbox(ai=ai, session_id=sid, channel="chat", id=item["id"], request_id=item["requestId"],
                         kind=control.get("kind", "message"), control=initial_options,
                         text=original["text"], attachments=files, created_at=original["createdAt"] / 1000,
                         options=item.get("legacyTrigger", {}), not_before=item.get("expectedNotBefore", 0) / 1000)
        if item.get("guide") == "legacy":
            store.update_outbox(item["id"], steer=True)
        if control:
            original_controls[item["id"]] = initial_options
        if "expectedOptions" in control:
            store.update_outbox(item["id"], control=control["expectedOptions"])
            edited_legacy_control = item

command = [sys.executable, "-B", "-m", "lingnet.web_session_rollback", "--data-dir", str(target),
           "--target-stopped", str(bundle_path)]
if len(sys.argv) > 3:
    command[-1:-1] = ["--native-manifest", str(Path(sys.argv[3]).resolve())]
if settled_comments:
    terminal_home = Path(os.environ["LINGNET_TEST_TERMINAL_TRANSCRIPTS"])
    # Exercise the production importer with the isolated Claude directory as its local terminal root.
    command[2:4] = ["-c", "import os; from pathlib import Path; from lingnet import terminals; "
                     "terminals.CLAUDE_DIR = Path(os.environ['LINGNET_TEST_TERMINAL_TRANSCRIPTS']); "
                     "from lingnet.web_session_rollback import main; main()"]


def terminal_feedback_check():
    if not terminal_feedback:
        return
    gc.collect()
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",)


legacy_guide = next((item for session in bundle["sessions"] for item in (*session["queue"], *session["completed"])
                     if item.get("guide") == "legacy"), None)
if legacy_guide:
    store.update_outbox(legacy_guide["id"], steer=False)
    before = store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback outbox ID conflict" in failure.stderr, failure.stderr
    assert store.list_outbox() == before and not store.web_rollback_entries()
    store.update_outbox(legacy_guide["id"], steer=True)
if trigger_changes := bundle.get("triggerChanges"):
    originals = [patch["expected"] for patch in trigger_changes if patch["expected"] is not None]
    for original in originals:
        store.save_maintenance_agent(original["name"], original)
    if originals:
        conflict = originals[-1]
        store.save_maintenance_agent(conflict["name"], {**conflict, "revision": conflict["revision"] + 1})
        before = store.maintenance_agents(), store.list_outbox()
        failure = subprocess.run(command, encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and "rollback trigger baseline conflict" in failure.stderr, failure.stderr
        assert (store.maintenance_agents(), store.list_outbox()) == before
        assert not store.web_rollback_entries()
        store.save_maintenance_agent(conflict["name"], conflict)
    changed = json.loads(bundle_path.read_text(encoding="utf-8"))
    pending_trigger = next((item for session in changed["sessions"]
                            for item in session["queue"] if "trigger" in item), None)
    if pending_trigger:
        pending_trigger["trigger"] = "unrelated-rule"
        tampered = target / "mismatched-trigger.json"
        tampered.write_text(json.dumps(changed), encoding="utf-8")
        before = store.maintenance_agents(), store.list_outbox()
        failure = subprocess.run([*command[:-1], str(tampered)], encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and "invalid queued trigger binding" in failure.stderr, failure.stderr
        assert (store.maintenance_agents(), store.list_outbox()) == before
        assert not store.web_rollback_entries()
    changed = json.loads(bundle_path.read_text(encoding="utf-8"))
    legacy_turn = next(((session, turn) for session in changed["sessions"]
                        for turn in session["completed"] if "legacyTrigger" in turn), None)
    if legacy_turn:
        session, turn = legacy_turn
        session["completed"].append({**turn, "id": "absent-legacy-trigger", "requestId": "absent-legacy-request",
                                     "messages": [{**message, "id": f"absent-legacy-message-{index}"}
                                                  for index, message in enumerate(turn["messages"])]})
        tampered = target / "absent-legacy-trigger.json"
        tampered.write_text(json.dumps(changed), encoding="utf-8")
        before = store.maintenance_agents(), store.list_outbox()
        failure = subprocess.run([*command[:-1], str(tampered)], encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and "rollback original trigger queue or receipt conflict" in failure.stderr, failure.stderr
        assert (store.maintenance_agents(), store.list_outbox()) == before
        assert not store.web_rollback_entries()
retired_count = sum(len(session.get("retired", [])) for session in bundle["sessions"])
cancelled_count = sum(len(session.get("cancelledTriggers", [])) for session in bundle["sessions"])
if retired_count:
    changed = json.loads(bundle_path.read_text(encoding="utf-8"))
    retired_item = next(item for session in changed["sessions"] for item in session.get("retired", []))
    retired_item["branch"]["item"] = "missing-dispatch"
    tampered = bundle_path.with_name("missing-planned-dispatch.json")
    tampered.write_text(json.dumps(changed), encoding="utf-8")
    failure = subprocess.run([*command[:-1], str(tampered)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "no matching planned branch" in failure.stderr, failure.stderr
    folder = bundle["sessions"][0]["folder"]
    cyclic = {"format": bundle["format"], "node": bundle["node"], "sessions": [
        {"id": sid, "ai": "codex", "folder": folder, "name": sid, "base": None, "queue": [], "completed": [],
         "retired": [{"id": sid, "requestId": sid, "text": "cycle", "createdAt": 1_800_000_000_000,
                      "settledAt": 1_800_000_000_001, "existing": False,
                      "branch": {"ai": "codex", "id": other, "item": other}}]}
        for sid, other in [("cycle-plan-one", "cycle-plan-two"), ("cycle-plan-two", "cycle-plan-one")]
    ]}
    tampered = bundle_path.with_name("cyclic-planned-dispatch.json")
    tampered.write_text(json.dumps(cyclic), encoding="utf-8")
    failure = subprocess.run([*command[:-1], str(tampered)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "planned branch cycle" in failure.stderr, failure.stderr
    pending = next(item for session in bundle["sessions"] for item in session.get("retired", []) if item["existing"])
    store.update_outbox(pending["id"], text="另一版旧队列")
    before = store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback outbox ID conflict" in failure.stderr, failure.stderr
    assert store.list_outbox() == before
    assert not store.web_rollback_entries()
    store.update_outbox(pending["id"], text=pending["text"])
if queue_comments := [patch for patch in bundle.get("queueCommentChanges", []) if "delivered" in patch]:
    feedback = Feedback(target / "feedback.db")
    with closing(sqlite3.connect(feedback.path)) as db, db:
        for patch in queue_comments:
            original = patch["expected"]
            db.execute("INSERT INTO queued_comments (id,outbox_id,ai,session_id,text,remark,tag,author,created_at) "
                       "VALUES (?,?,?,?,?,?,?,?,?)", (patch["commentId"], patch["item"], patch["ai"], patch["id"], patch["text"],
                       original["remark"], original["tag"], original["author"], original["createdAt"] / 1000))
    patch = queue_comments[0]
    tampered = json.loads(json.dumps(bundle))
    bound = next(patch for patch in tampered["queueCommentChanges"] if patch.get("delivered", {}).get("commentId"))
    bound["delivered"]["commentId"] = "0" * 32
    tampered_path = bundle_path.with_name("wrong-delivered-comment.json")
    tampered_path.write_text(json.dumps(tampered), encoding="utf-8")
    failure = subprocess.run([*command[:-1], str(tampered_path)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "no matching delivered comment" in failure.stderr, failure.stderr
    feedback.update_queued(patch["commentId"], "旧版并行改动", patch["expected"]["tag"])
    gc.collect()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback queue comment conflict" in failure.stderr, failure.stderr
    assert store.get_outbox(patch["item"])["state"] == "pending"
    feedback.update_queued(patch["commentId"], patch["expected"]["remark"], patch["expected"]["tag"])
    gc.collect()
    with closing(sqlite3.connect(feedback.path)) as db, db:
        db.execute("CREATE TRIGGER reject_queue_note_delete BEFORE DELETE ON queued_comments "
                   "BEGIN SELECT RAISE(ABORT, 'fixture queue comment delete failure'); END")
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "fixture queue comment delete failure" in failure.stderr, failure.stderr
    assert store.get_outbox(patch["item"])["state"] == "pending"
    assert store.web_rollback_history(patch["ai"], patch["id"]) is None
    assert not feedback.list_for(patch["ai"], patch["id"], patch["delivered"]["message"])
    with closing(sqlite3.connect(feedback.path)) as db, db:
        db.execute("DROP TRIGGER reject_queue_note_delete")
    gc.collect()
if layout := bundle.get("layout"):
    before = store.web_sessions(), store.list_outbox()
    for label, error in [("order", "rollback web layout conflict"), ("acl", "rollback web folder baseline conflict")]:
        changed = json.loads(bundle_path.read_text(encoding="utf-8"))
        group = next((group for group in changed["layout"] if
                      (label == "acl" and group["baseline"] is not None) or
                      (label == "order" and len(group["expected"]) > 1)), None)
        if group is None:
            continue
        if label == "order":
            group["expected"].reverse()
        else:
            group["baseline"]["configured"] = not group["baseline"]["configured"]
        path = bundle_path.with_name(f"wrong-layout-{label}.json")
        path.write_text(json.dumps(changed), encoding="utf-8")
        failure = subprocess.run([*command[:-1], str(path)], encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and error in failure.stderr, failure.stderr
        assert (store.web_sessions(), store.list_outbox()) == before
folder_changes = bundle.get("folderChanges", [])
folder_deletes = bundle.get("folderDeletes", [])
folder_access = bundle.get("folderAccess", [])
folder_creates = bundle.get("folderCreates", [])
folder_order = bundle.get("folderOrder")
if folder_creates:
    changed = json.loads(bundle_path.read_text(encoding="utf-8"))
    prior = changed["folderCreates"][0]
    old_id = prior["folder"]
    touched = {group["folder"] for group in changed["layout"]}
    existing = next(row["id"] for row in store.web_folders() if row["id"] not in touched)
    prior["folder"] = existing
    for record in (*changed["sessions"], *changed["layout"]):
        if record["folder"] == old_id:
            record["folder"] = existing
    changed.pop("folderOrder", None)
    path = bundle_path.with_name("folder-id-conflict.json")
    path.write_text(json.dumps(changed), encoding="utf-8")
    before = store.web_folders(), store.web_sessions(), store.list_outbox()
    failure = subprocess.run([*command[:-1], str(path)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback new web folder ID conflict" in failure.stderr, failure.stderr
    assert (store.web_folders(), store.web_sessions(), store.list_outbox()) == before
if folder_access:
    patch = folder_access[0]
    baseline = patch["baseline"]
    changed = {**baseline["grants"], "read": ["unrelated-old-account"]}
    store.set_web_folder_permissions(patch["folder"], changed, baseline["owner"])
    before = store.web_folders(), store.web_folder_permissions(), store.web_sessions(), store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback web folder baseline conflict" in failure.stderr, failure.stderr
    assert (store.web_folders(), store.web_folder_permissions(), store.web_sessions(), store.list_outbox()) == before
    store.set_web_folder_permissions(patch["folder"], baseline["grants"], baseline["owner"])
if folder_changes or folder_deletes:
    patch = (folder_changes + folder_deletes)[0]
    store.set_web_folder_cwd(patch["folder"], "C:/conflicting")
    before = store.web_folders(), store.web_sessions(), store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback web folder settings conflict" in failure.stderr, failure.stderr
    assert (store.web_folders(), store.web_sessions(), store.list_outbox()) == before
    store.set_web_folder_cwd(patch["folder"], patch["expected"]["cwd"] or "")
    if "displayLimit" in patch["expected"]:
        settings = next(row["settings"] for row in store.web_folders() if row["id"] == patch["folder"])
        store.set_web_folder_settings(patch["folder"], {**settings, "limit": 99})
        before = store.web_folders(), store.web_sessions(), store.list_outbox()
        failure = subprocess.run(command, encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and "rollback web folder settings conflict" in failure.stderr, failure.stderr
        assert (store.web_folders(), store.web_sessions(), store.list_outbox()) == before
        store.set_web_folder_settings(patch["folder"], settings)
if folder_order:
    # Unknown newly created IDs are ignored when simulating a stale order on the receiver.
    old_ids = folder_order["expected"]
    store.order_web_folders(list(reversed(old_ids)))
    before = store.web_folders(), store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback web folder order conflict" in failure.stderr, failure.stderr
    assert (store.web_folders(), store.list_outbox()) == before
    store.order_web_folders(folder_order["expected"])
if any("nameChange" in session for session in bundle["sessions"]):
    wrong = json.loads(bundle_path.read_text(encoding="utf-8"))
    renamed = next(session for session in wrong["sessions"] if "nameChange" in session)
    renamed["nameChange"]["expected"] = "错误的旧标题"
    wrong_path = bundle_path.with_name("wrong-name.json")
    wrong_path.write_text(json.dumps(wrong), encoding="utf-8")
    before = store.session_names(), store.list_outbox()
    failure = subprocess.run([*command[:-1], str(wrong_path)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback session name conflict" in failure.stderr, failure.stderr
    assert (store.session_names(), store.list_outbox()) == before
if edited_legacy_control:
    item_id = edited_legacy_control["id"]
    control = edited_legacy_control["control"]
    store.update_outbox(item_id, control={"resume_at": 42})
    before = store.list_outbox()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "rollback outbox ID conflict" in failure.stderr, failure.stderr
    assert store.list_outbox() == before
    store.update_outbox(item_id, control=control["expectedOptions"])
if any(retained.values()):
    def input_attachments(wire):
        for session in wire["sessions"]:
            for item in (*session["completed"], *session["queue"], *session.get("retired", [])):
                if item["id"] in retained:
                    original = item["messages"][0] if "messages" in item else item
                    yield original.get("attachments", [])

    tampered_path = bundle_path.with_name("tampered.json")
    original_queue = store.list_outbox()
    tampered_bytes = json.loads(bundle_path.read_text(encoding="utf-8"))
    attachment = next(file for files in input_attachments(tampered_bytes) for file in files if file["size"])
    corrupted = bytearray(base64.b64decode(attachment["base64"]))
    corrupted[0] ^= 1
    attachment["base64"] = base64.b64encode(corrupted).decode("ascii")
    tampered_order = json.loads(bundle_path.read_text(encoding="utf-8"))
    reordered = next((files for files in input_attachments(tampered_order) if len(files) > 1), None)
    cases = [(tampered_bytes, "sha256 mismatch")]
    if reordered is not None:
        reordered.reverse()
        cases.append((tampered_order, "outbox attachment conflict"))
    for tampered, error in cases:
        tampered_path.write_text(json.dumps(tampered), encoding="utf-8")
        gc.collect()
        terminal_feedback_check()
        failure = subprocess.run([*command[:-1], str(tampered_path)], encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and error in failure.stderr, failure.stderr
        assert store.list_outbox() == original_queue
        assert not list((target / "uploads").glob("web-rollback-*"))

for item in bundle.get("terminalLegacyChanges", []):
    evidence = item["expected"]
    captured = next((file for file, image in zip(evidence["row"]["attachments"], evidence["images"])
                     if image["status"] == "captured"), None)
    if captured and item["disposition"] != "retired":
        path = Path(captured["path"])
        content = path.read_bytes()
        path.write_bytes(bytes([content[0] ^ 1]) + content[1:])
        try:
            gc.collect()
            failure = subprocess.run(command, encoding="utf-8", capture_output=True)
            assert failure.returncode != 0 and "inherited terminal image conflict" in failure.stderr, failure.stderr
            assert store.get_outbox(item["id"]) == evidence["row"]
        finally:
            path.write_bytes(content)
if terminal_feedback and len(annotated) > 1:
    tampered = json.loads(json.dumps(bundle))
    first_note, second_note, *_ = [item["comments"][0] for item in tampered["terminalChanges"] if item.get("comments")]
    second_note["id"] = first_note["id"]
    conflict_bundle = bundle_path.with_name("terminal-comments-conflict.json")
    conflict_bundle.write_text(json.dumps(tampered), encoding="utf-8")
    ids = [item["id"] for item in annotated]
    before = store.list_outbox(), terminal_feedback.queued_comments(ids)
    terminal_feedback_check()
    failure = subprocess.run([*command[:-1], str(conflict_bundle)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "queued_comments.id" in failure.stderr, failure.stderr
    assert (store.list_outbox(), terminal_feedback.queued_comments(ids)) == before
if terminal_models:
    patch = terminal_models[0]
    session = patch["session"]
    original = old_terminal_models[session]
    different = {**original, next(iter(patch["settings"])): "changed-after-capture"}
    store.save_chat_session_settings("claude-code", session, different)
    gc.collect()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "terminal model settings baseline conflict" in failure.stderr, failure.stderr
    assert store.chat_session_settings("claude-code", session) == different
    assert all(store.outbox_receipt(item["id"]) is None for item in terminal_new)
    store.save_chat_session_settings("claude-code", session, original)
if terminal_autoplan:
    patch = terminal_autoplan[0]
    session = patch["session"]
    store.set_outbox_autoplan("claude-code", session, True, {"model": "changed-after-capture"})
    gc.collect()
    failure = subprocess.run(command, encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "terminal automatic planning baseline conflict" in failure.stderr, failure.stderr
    assert store.outbox_autoplan("claude-code", session) == {"model": "changed-after-capture"}
    store.set_outbox_autoplan("claude-code", session, patch["expected"] is not None, patch["expected"])
if settled_comments:
    tampered = json.loads(json.dumps(bundle))
    tampered["terminalCommentChanges"][-1]["sha256"] = "0" * 64
    missing = bundle_path.with_name("wrong-terminal-message.json")
    missing.write_text(json.dumps(tampered), encoding="utf-8")
    terminal_feedback_check()
    failure = subprocess.run([*command[:-1], str(missing)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "terminal comment transcript mismatch" in failure.stderr, failure.stderr
    assert terminal_feedback.query()["total"] == 0
    assert all(store.outbox_receipt(item["id"]) is None for item in terminal_new)
    thread = settled_comments[0]["thread"]
    path = next((terminal_home / "projects").glob(f"*/{thread}.jsonl"))
    original = path.read_bytes()
    path.write_bytes(original + original.splitlines()[1] + b"\n")
    try:
        terminal_feedback_check()
        failure = subprocess.run(command, encoding="utf-8", capture_output=True)
        assert failure.returncode != 0 and "no unique visible message" in failure.stderr, failure.stderr
        assert terminal_feedback.query()["total"] == 0
    finally:
        path.write_bytes(original)

gc.collect()
terminal_feedback_check()
if terminal_order:
    tampered = json.loads(json.dumps(bundle))
    tampered["terminalQueueOrder"][0]["items"].pop()
    invalid_order = bundle_path.with_name("incomplete-terminal-order.json")
    invalid_order.write_text(json.dumps(tampered), encoding="utf-8")
    previous = store.list_outbox()
    gc.collect()
    failure = subprocess.run([*command[:-1], str(invalid_order)], encoding="utf-8", capture_output=True)
    assert failure.returncode != 0 and "terminal queue order membership conflict" in failure.stderr, failure.stderr
    assert store.list_outbox() == previous
    gc.collect()
first = json.loads(subprocess.check_output(command, encoding="utf-8"))
second = json.loads(subprocess.check_output(command, encoding="utf-8"))
archived = [entry for group in (layout or []) for entry in group.get("archived", [])]
assert first == {"sessions": len(bundle["sessions"]), "completed": sum(len(s["completed"]) for s in bundle["sessions"]),
                 "queued": sum(len(s["queue"]) for s in bundle["sessions"]), "alreadyApplied": False,
                 **({"catalogFolders": len(layout)} if layout else {}),
                 **({"folderChanges": len(folder_changes)} if folder_changes else {}),
                 **({"deletedFolders": len(folder_deletes)} if folder_deletes else {}),
                 **({"folderAccessChanges": len(folder_access)} if folder_access else {}),
                 **({"createdFolders": len(folder_creates)} if folder_creates else {}),
                 **({"reorderedFolders": len(folder_order["current"])} if folder_order else {}),
                 **({"archivedSessions": len(archived)} if archived else {}),
                 **({key: len(bundle[key]) for key in ("queueCommentChanges", "commentChanges", "triggerChanges",
                                                       "terminalChanges", "terminalLegacyChanges", "terminalCommentChanges",
                                                       "terminalModelSettings", "terminalAutoPlans") if key in bundle}),
                 **({"retired": retired_count} if retired_count else {}),
                 **({"cancelledTriggers": cancelled_count} if cancelled_count else {})}, first
assert second == {**first, "alreadyApplied": True}, second
for patch in terminal_autoplan:
    assert store.outbox_autoplan("claude-code", patch["session"]) == patch["current"]
for patch in terminal_models:
    assert store.chat_session_settings("claude-code", patch["session"]) == {
        **old_terminal_models[patch["session"]], **patch["settings"]}
if settled_comments or automatic_branches:
    from fastapi import FastAPI, Header, HTTPException
    from fastapi.testclient import TestClient
    from lingnet import Lingnet
    from lingnet.host import Host
    from lingnet.platform import GenericPlatform

    class TerminalFixtureHost(Host):
        def data_dir(self):
            return target.parent

        def lingnet_dir(self):
            return target

        def admin_dependency(self):
            def require_admin(x_test_admin: str = Header(default="")):
                if x_test_admin not in {"terminal-fixture", "terminal-member"}:
                    raise HTTPException(403)
                return {"id": x_test_admin, "name": x_test_admin, "superuser": x_test_admin == "terminal-fixture"}
            return require_admin

        def describe_admin(self, admin):
            return admin

    legacy_app = Lingnet(TerminalFixtureHost(), GenericPlatform(), v1_alias=False)
    claude_home = terminal_home if settled_comments else Path(os.environ["CLAUDE_CONFIG_DIR"])
    legacy_app.node.terminals.claude_dir = claude_home
    legacy_app.node.feedback.claude_dir = claude_home
    app = FastAPI()
    for router in legacy_app.routers():
        app.include_router(router)
if automatic_branches:
    legacy_app.node.outbox.start = lambda: None
    restarted = legacy_app.node.store
    feedback = legacy_app.node.feedback
    terminal_by_id = {item["id"]: item for item in terminal_new}
    admin, member = ({"X-Test-Admin": "terminal-fixture"}, {"X-Test-Admin": "terminal-member"})
    with TestClient(app) as client:
        for branch in automatic_branches:
            ai, sid = branch["ai"], branch["id"]
            key = ai, sid
            assert restarted.is_embedded(*key)
            assert not any((row["ai"], row["session_id"]) == key for row in restarted.web_sessions())
            assert branch["folder"] not in {row["id"] for row in restarted.web_folders()}
            history = restarted.web_rollback_history(*key)
            assert history["automatic"] is True and history["planSources"] == branch["planSources"]
            for source in branch["planSources"]:
                original = terminal_by_id[source["id"]]
                assert original["disposition"] == "retired"
                assert restarted.get_outbox(source["id"]) is None
                assert restarted.terminal_browser_handoff(original["source"], source["id"], original["digest"]) == {"state": "retired"}

            queue_url = f"/api/lingnet/admin/outbox/{ai}/{sid}"
            history_url = f"/api/lingnet/admin/chat/{ai}/sessions/{sid}/messages"
            for url in (queue_url, history_url):
                assert client.get(url).status_code == 403
                assert client.get(url, headers=member).status_code == 404
            if branch["queue"]:
                response = client.get(queue_url, headers=admin)
                assert response.status_code == 200, response.text
                rows = response.json()["items"]
                assert [(row["id"], row["text"]) for row in rows] == [(row["id"], row["text"]) for row in branch["queue"]]
                for row in rows:
                    patches = [patch for patch in bundle["queueCommentChanges"] if patch["item"] == row["id"]]
                    assert [comment["remark"] for comment in row["comments"]] == [patch["current"]["remark"] for patch in patches]
            else:
                response = client.get(history_url, headers=admin)
                assert response.status_code == 200, response.text
                items = response.json()["items"]
                assert [row["text"] for row in items if row["kind"] in {"user", "text"}] == [
                    row["text"] for turn in branch["completed"] for row in turn["messages"]]
                if raw_proof := os.environ.get("LINGNET_TEST_ROLLBACK_TOOL_PROOF"):
                    import hashlib

                    proof = json.loads(raw_proof)
                    call, = [row for row in items if row.get("id") == proof["id"] and row["kind"] == "tool"]
                    assert (call["name"], call["input"]) == (proof["name"], proof["input"])
                    result, = [row for row in items if row.get("tool_use_id") == proof["id"]]
                    url = f"/api/lingnet/admin/chat/{ai}/sessions/{sid}/items/{result['index']}"
                    assert client.get(url, headers=member).status_code == 404
                    detail = client.get(url, headers=admin)
                    assert detail.status_code == 200, detail.text
                    full = detail.json()["content"]
                    assert result["is_error"] and result["truncated"] == len(full) and len(result["content"]) < len(full)
                    assert hashlib.sha256(full.encode()).hexdigest() == proof["sha256"]
                    native_id = restarted.web_rollback_native_thread(*key)
                    transcript, = claude_home.joinpath("projects").rglob(f"{native_id}.jsonl")
                    original = transcript.read_bytes()
                    try:
                        for before, after in (("原始尾部", "变更尾部"), ("隔离文件.txt", "另一文件.txt")):
                            changed = original.replace(before.encode(), after.encode())
                            assert changed != original
                            transcript.write_bytes(changed)
                            assert client.get(history_url, headers=admin).status_code == 409
                            assert client.get(url, headers=admin).status_code == 409
                    finally:
                        transcript.write_bytes(original)
                    assert client.get(url, headers=admin).json()["content"] == full
                for patch in bundle["commentChanges"]:
                    restored = feedback.get(patch["commentId"])
                    assert (restored["message_id"], restored["remark"]) == (patch["message"], patch["current"]["remark"])
if settled_comments:
    transcript_url = f"/api/lingnet/admin/terminals/{thread}/items"
    feedback_url = "/api/lingnet/admin/feedback"
    with TestClient(app) as client:
        assert client.get(transcript_url).status_code == 403
        assert client.get(feedback_url).status_code == 403
        headers = {"X-Test-Admin": "terminal-fixture"}
        response = client.get(transcript_url, headers=headers)
        assert response.status_code == 200
        transcript = response.json()["items"]
        response = client.get(feedback_url, headers=headers, params={"ai": "claude-code", "session_id": thread})
        assert response.status_code == 200
        assert {row["message_id"] for row in response.json()["items"]} == {"delivered-text#1", "delivered-image"}
    users = {item["mid"]: item for item in transcript if item["kind"] == "user" and item.get("mid")}
    assert [(item["kind"], item.get("mid")) for item in transcript] == [
        ("user", "earlier"), ("user", "delivered-text#1"), ("image", None),
        ("user", "delivered-image"), ("image", None),
    ]
    assert not terminal_feedback.list_for("claude-code", thread, "earlier")
    for patch, mid in zip(settled_comments, ("delivered-text#1", "delivered-image"), strict=True):
        actual = terminal_feedback.list_for("claude-code", patch["thread"], mid)
        assert mid in users and len(actual) == 1
        note, expected = actual[0], patch["comments"][0]
        assert (note["remark"], note["author"], note["tag"], note["created_at"], note["snapshot"]["text"]) == (
            expected["remark"], expected["author"], expected["tag"], expected["createdAt"] / 1000, users[mid]["text"])
    assert terminal_feedback.query()["total"] == 2
def check_terminal_comments(item, text, originals=()):
    actual = Feedback(target / "feedback.db").queued_comments([item["id"]]).get(item["id"], [])
    if "comments" not in item:
        assert actual == [{**entry, "session_id": item["session"]} for entry in originals]
        return
    previous = {entry["id"]: entry["created_at"] for entry in originals}
    expected = {comment["id"]: {"id": comment["id"], "outbox_id": item["id"], "ai": "claude-code",
                "session_id": item["session"], "text": text, "remark": comment["remark"], "tag": comment["tag"],
                "author": comment.get("author", ""), "created_at": previous.get(comment["id"], comment["createdAt"] / 1000)}
                for comment in item["comments"]}
    assert {entry["id"]: entry for entry in actual} == expected


for session in {item["session"] for item in [*terminal_legacy, *terminal_new]}:
    items = [item for item in terminal_new if item["session"] == session]
    pending = [item for item in items if item["disposition"] != "retired"]
    inherited = [item for item in terminal_legacy if item["session"] == session and item["disposition"] != "retired"]
    live_items = inherited + pending
    assert [row["id"] for row in store.list_outbox("claude-code", session)] == terminal_order.get(
        session, [item["id"] for item in live_items])
    if live_items:
        assert store.outbox_paused("claude-code", session) == any(item["paused"] or item["disposition"] == "review" for item in live_items)
    for item in items:
        state = {"pending": "pending", "review": "uncertain", "retired": "sent"}[item["disposition"]]
        receipt = store.outbox_receipt(item["id"])
        assert (receipt["state"], receipt["channel"], receipt["text"]) == (state, "terminal", item["text"])
        assert receipt["steer"] == item.get("steer", False)
        if state != "sent":
            assert store.get_outbox(item["id"])["editing"] == item.get("editing", False)
        check_files(receipt["attachments"], item.get("attachments", []))
        if "comments" in item:
            check_terminal_comments(item, item["text"])
        if item.get("native"):
            if "pauseAt" in item:
                assert (receipt["kind"], receipt["control"]) == ("pause", {"resume_at": item["pauseAt"] / 1000})
            elif "modelControl" in item:
                assert (receipt["kind"], receipt["control"]) == ("model", item["modelControl"])
            else:
                assert (receipt["kind"], receipt["control"]) == ("message", {})
        else:
            assert store.terminal_browser_handoff(item["source"], item["id"], item["digest"]) == {
                "state": "retired" if state == "sent" else "held"}
            assert store.terminal_browser_handoff(item["source"], item["id"], "0" * 64) == {"state": "conflict"}
for item in terminal_legacy:
    expected = item["expected"]
    actual = store.get_outbox(item["id"])
    assert store.outbox_receipt(item["id"]) == expected["receipt"]
    if item["disposition"] == "retired":
        assert actual is None
    else:
        edit = item.get("edit")
        assert actual["text"] == (edit or expected["row"])["text"]
        assert actual["session_id"] == item["session"]
        assert actual["state"] == ("uncertain" if item["disposition"] == "review" else "pending")
        assert actual["editing"] == item.get("editing", False)
        assert actual["steer"] == item.get("steer", expected["row"]["steer"])
        if edit:
            check_files(actual["attachments"], edit.get("attachments", []))
            assert actual["request_id"] != expected["row"]["request_id"]
        else:
            assert actual["attachments"] == expected["row"]["attachments"]
            for attachment in actual["attachments"]:
                assert Path(attachment["path"]).read_bytes().startswith(b"GIF")
        if "pauseAt" in item:
            assert actual["control"] == {"resume_at": item["pauseAt"] / 1000}
        if item["disposition"] == "pending" and expected["delivery"] and item["attempt"]:
            assert actual["request_id"] != expected["row"]["request_id"]
        check_terminal_comments(item, actual["text"], expected["comments"])
if queue_comments:
    assert feedback.queued_comments([patch["item"] for patch in queue_comments]) == {}
    for patch in bundle["commentChanges"]:
        restored = feedback.get(patch["commentId"])
        assert (restored["message_id"], restored["role"], restored["remark"], restored["author"]) == (
            patch["message"], patch["role"], patch["current"]["remark"], patch["current"]["author"])
for patch in folder_creates:
    folder = next(row for row in store.web_folders() if row["id"] == patch["folder"])
    current, access = patch["current"], patch["access"]
    assert folder["name"] == current["name"] and folder["owner"] == access["owner"]
    assert store.web_folder_permissions()[folder["id"]] == access["grants"]
    assert (folder["default_cwd"] or None) == current["cwd"]
    assert folder["settings"]["harness"] == current.get("preferredHarness", patch["harness"])
    if "displayLimit" in current:
        assert folder["settings"]["limit"] == current["displayLimit"]
    assert store.web_folder_sorts().get(folder["id"], "created-asc") == current["sort"]
    config = folder["settings"].get("configs", {}).get(patch["harness"], {})
    assert {key: config.get(key) for key in ("model", "effort")} == {key: current[key] for key in ("model", "effort")}
    for ai, options in current.get("runtimeDefaults", {}).items():
        actual = folder["settings"]["configs"][ai]
        assert {field: actual[field] for field in ("model", "effort") if field in actual} == options
    for ai, resource in current.get("resources", {}).items():
        assert folder["settings"]["configs"][ai]["resource"] == resource
    for ai, mode in current.get("permissionModes", {}).items():
        assert folder["settings"]["configs"][ai]["permission_mode"] == mode
for patch in folder_access:
    from lingnet.sessions import folder_access as access_role

    folder = next(row for row in store.web_folders() if row["id"] == patch["folder"])
    current = patch["current"]
    grants = store.web_folder_permissions()[patch["folder"]]
    assert folder["owner"] == current["owner"] and grants == current["grants"]
    for role, members in current["grants"].items():
        assert all(access_role(grants, {"id": member}) == role for member in members)
    assert access_role(grants, {"id": "legacy-reader"}) is None
for patch in folder_changes:
    expected = patch["current"]
    folder = next(row for row in store.web_folders() if row["id"] == patch["folder"])
    assert folder["name"] == expected["name"] and (folder["default_cwd"] or None) == expected["cwd"]
    if "preferredHarness" in expected:
        assert folder["settings"]["harness"] == expected["preferredHarness"]
    if "displayLimit" in expected:
        assert folder["settings"]["limit"] == expected["displayLimit"]
    for ai, mode in expected.get("permissionModes", {}).items():
        assert folder["settings"]["configs"][ai]["permission_mode"] == mode
    assert store.web_folder_sorts().get(folder["id"], "created-asc") == expected["sort"]
    config = folder["settings"].get("configs", {}).get(patch["harness"], {})
    assert {field: config.get(field) for field in ("model", "effort")} == {field: expected[field] for field in ("model", "effort")}
    if patch["expected"]["model"] == "previous-model":
        assert config["resource"] == "fixed-source" and config["permission_mode"] == "read-only"
        claude = folder["settings"]["configs"]["claude-code"]
        assert {field: claude[field] for field in ("model", "effort") if field in claude} == expected["runtimeDefaults"]["claude-code"]
        assert claude["resource"] == expected.get("resources", {}).get("claude-code", "other-source")
        assert folder["settings"]["limit"] == expected.get("displayLimit", 7)
if folder_order:
    assert [row["id"] for row in store.web_folders()] == folder_order["current"]
for patch in folder_deletes:
    assert not any(row["id"] == patch["folder"] for row in store.web_folders())
    assert patch["folder"] not in store.web_folder_sorts()
for group in layout or []:
    entries = [{"ai": row["ai"], "id": row["session_id"],
                "parent": {"ai": row["parent_ai"], "id": row["parent_session_id"]} if row["parent_ai"] else None}
               for row in store.web_sessions() if row["folder"] == group["folder"]]
    assert entries == group["current"]
for session in bundle["sessions"]:
    ai, sid = session["ai"], session["id"]
    if "nameChange" in session:
        assert store.session_names()[(ai, sid)] == session["name"]
    if runtime := session.get("runtime"):
        expected_runtime = {**runtime["expected"]}
        if session["base"] is not None:
            expected_runtime["fixture_extra"] = "preserved"
        for key, value in runtime["changes"].items():
            if key == "permission_mode" and value is None:
                expected_runtime.pop(key, None)
            else:
                expected_runtime[key] = "" if value is None else value
        assert store.chat_session_settings(ai, sid) == expected_runtime
    history = store.web_rollback_history(ai, sid)
    expected = [message for turn in session["completed"] for message in turn["messages"]]
    if session["base"] is not None and not expected and not session["queue"]:
        assert history is None
    recorded = history["items"] if history is not None else []
    assert [(item["mid"], item["text"]) for item in recorded] == [
        (message["id"], message["text"]) for message in expected
    ]
    for item, message in zip(recorded, expected):
        check_files(item.get("files", []), message.get("attachments", []))
    for turn in session["completed"]:
        receipt = store.outbox_receipt(turn["id"])
        assert receipt["request_id"] == turn["requestId"]
        assert receipt["delivery"]["delivered"] is True
        assert receipt["steer"] == (turn.get("guide") == "new")
        assert receipt["not_before"] == turn.get("submittedNotBefore", turn.get("expectedNotBefore", 0)) / 1000
        if "trigger" in turn:
            name = turn["trigger"]
            assert receipt["options"] == ({"session_trigger": name, "maintenance_agent": name} if name else {})
            assert store.get_outbox(turn["id"]) is None
        if "legacyTrigger" in turn:
            assert receipt["options"] == turn["legacyTrigger"]
            assert store.get_outbox(turn["id"]) is None
        check_files(receipt["attachments"], turn["messages"][0].get("attachments", []))
        if turn["id"] in retained:
            assert receipt["attachments"] == retained[turn["id"]]
    queue = store.list_outbox(ai, sid)
    assert [(item["id"], item["request_id"]) for item in queue] == [
        (item["id"], item["requestId"]) for item in session["queue"]
    ]
    for item, pending in zip(queue, session["queue"]):
        control = pending.get("control", {})
        assert (item["kind"], item["control"]) == (control.get("kind", "message"), control.get("options", {}))
        assert item["not_before"] == pending.get("notBefore", 0) / 1000
        receipt = store.outbox_receipt(item["id"])
        assert item["steer"] == ("guide" in pending)
        assert receipt["steer"] == (pending.get("guide") == "new")
        assert receipt["not_before"] == pending.get("submittedNotBefore", pending.get("expectedNotBefore", 0)) / 1000
        if control:
            original = original_controls.get(item["id"], control.get("submittedOptions", control["options"]))
            assert store.outbox_receipt(item["id"])["control"] == original
        if "trigger" in pending:
            name = pending["trigger"]
            assert item["options"] == {"session_trigger": name, "maintenance_agent": name}
            assert store.outbox_receipt(item["id"])["state"] == "pending"
        if "legacyTrigger" in pending:
            assert item["options"] == pending["legacyTrigger"]
            assert store.outbox_receipt(item["id"])["options"] == pending["legacyTrigger"]
        check_files(item["attachments"], pending.get("attachments", []))
        if item["id"] in retained:
            assert item["attachments"] == retained[item["id"]]
    for item in session.get("settledControls", []):
        assert store.get_outbox(item["id"]) is None
        receipt = store.outbox_receipt(item["id"])
        assert (receipt["state"], receipt["request_id"], receipt["kind"], receipt["control"]) == (
            "sent", item["requestId"], item["control"]["kind"],
            item["control"].get("expectedOptions", item["control"].get("submittedOptions", item["control"]["options"])))
    for item in session.get("retired", []):
        assert store.get_outbox(item["id"]) is None
        receipt = store.outbox_receipt(item["id"])
        assert (receipt["state"], receipt["request_id"], receipt["planned_branch"]) == ("sent", item["requestId"], item["branch"])
        assert store.web_rollback_request_reserved(item["requestId"])
        check_files(receipt["attachments"], item.get("attachments", []))
        repeated = store.add_outbox(id=item["id"], request_id=item["requestId"], ai=ai, session_id=sid, channel="chat",
                                    text=item["text"], attachments=receipt["attachments"])
        assert repeated["state"] == "sent" and store.get_outbox(item["id"]) is None
    for item in session.get("cancelledTriggers", []):
        receipt = store.outbox_receipt(item["id"])
        assert (receipt["state"], receipt["request_id"], receipt["cancelled_at"], receipt["sent_at"]) == (
            "cancelled", item["requestId"], item["cancelledAt"] / 1000, 0)
        assert not receipt.get("delivery") and store.get_outbox(item["id"]) is None
        assert store.web_rollback_request_reserved(item["requestId"])
        repeated = store.add_outbox(ai=ai, session_id=sid, channel="chat", id=item["id"], request_id=item["requestId"],
                                    text=item["text"], options=receipt["options"])
        assert repeated["id"] == item["id"] and store.get_outbox(item["id"]) is None
        assert store.outbox_receipt(item["id"]) == receipt
    assert store.outbox_paused(ai, sid) == session.get("queuePause", {}).get(
        "paused", bool(session["queue"]) and not session.get("automatic"))
if archived:
    from lingnet.outbox import Outbox
    from lingnet.terminals import Terminals

    restarted = Store(target / "lingnet.db")
    outbox = Outbox(restarted, Terminals(platform="snapshot"), {entry["ai"]: object() for entry in archived})
    for entry in archived:
        key = entry["ai"], entry["id"]
        assert restarted.session_archived(*key)
        assert not any((row["ai"], row["session_id"]) == key for row in restarted.web_sessions())
        restarted.pause_outbox(*key, False)
        pending = restarted.list_outbox(*key)
        assert not restarted.outbox_paused(*key)
        assert asyncio.run(outbox.dispatch(*key)) is None
        assert restarted.list_outbox(*key) == pending
if trigger_changes:
    assert {row["name"]: row for row in store.maintenance_agents()} == {
        patch["name"]: patch["current"] for patch in trigger_changes if patch["current"] is not None
    }
print(json.dumps(first))
