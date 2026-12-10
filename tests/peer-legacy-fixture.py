import json
import gc
import os
import socket
import sys
import threading
import time
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from urllib.parse import urlsplit


def serve(directory, admin_token=None, history_id=None, terminal_demo=False):
    from fastapi import FastAPI, HTTPException, Request
    from lingnet import Lingnet, ServiceHost
    import uvicorn

    class FixtureHost(ServiceHost):
        name = "legacy-fixture"
        legacy_default_folder_audience = "codeyun" if os.environ.get("LINGNET_FIXTURE_HOST_ISSUER") == "codeyun" else None
        acl_accounts = [
            {"id": "old-" + role, "name": role, "superuser": False}
            for role in ("manager", "editor", "reader")
        ]

        def node_id(self):
            return "ln-legacy-fixture"

        def node_defaults(self):
            config = {"enabled": False, "display_name": "Legacy fixture", "notify": False,
                      "remote_control": os.environ.get("LINGNET_FIXTURE_REMOTE_TRASH") == "1"}
            if sys.argv[1] == "serve-tasks":
                claude = bool(os.environ.get("LINGNET_FIXTURE_TASK_CLAUDE"))
                config.update(enabled=True, runtime="claude-code" if claude else "codex",
                              model="claude-sonnet-4-6" if claude else "gpt-5.5",
                              cwd=os.environ.get("LINGNET_FIXTURE_TASK_WORKDIR", str(directory.parent)),
                              permission_mode="default", timeout_seconds=30)
            return config

        def list_resources(self):
            if sys.argv[1] != "serve-combinations":
                return None
            return [{"id": name, "label": name, "kind": "openai_compatible",
                     "base_url": "https://fixture.invalid/v1", "disabled": name == "legacy-disabled",
                     "models": ["gpt-legacy-main", "gpt-legacy-other", "gpt-legacy-hidden"]}
                    for name in ("legacy-a", "legacy-b", "legacy-disabled")]

        def get_resource(self, resource_id):
            if sys.argv[1] == "serve-combinations":
                raise AssertionError("combination stage must not read supplier keys")
            return super().get_resource(resource_id)

        def resource_quota(self, resource_id):
            if sys.argv[1] != "serve-combinations" or resource_id not in ("legacy-quota-a", "legacy-quota-b"):
                return None
            return {"resource": resource_id, "provider": "fixture", "label": resource_id,
                    "scope": "供应账户", "stale": False,
                    "data": {"observed_at": time.time(), "balance": 0 if resource_id == "legacy-quota-a" else 0.01}}

        def verify_peer_token(self, token):
            return token == os.environ["LINGNET_FIXTURE_TOKEN"]

        def admin_dependency(self):
            verifier_file = os.environ.get("LINGNET_FIXTURE_HOST_IDENTITY_FILE")
            if verifier_file:
                def verify_fixture_host(request: Request):
                    import httpx
                    migration_token = os.environ.get("LINGNET_FIXTURE_ACL_EXPORT_TOKEN")
                    authorization = request.headers.get("authorization", "")
                    if migration_token and authorization == "Bearer " + migration_token:
                        return self.acl_accounts[0]
                    target = Path(verifier_file).read_text(encoding="utf-8").strip()
                    url = urlsplit(target)
                    if url.scheme != "http" or not url.port or url.netloc != f"127.0.0.1:{url.port}" or (
                        url.path != "/api/lingnet-host/preview-identity" or url.query or url.fragment
                    ):
                        raise HTTPException(503)
                    with httpx.Client(trust_env=False, timeout=3) as client:
                        result = client.get(target, headers={"Authorization": authorization})
                    if result.status_code != 200:
                        raise HTTPException(result.status_code)
                    viewer = result.json()
                    if viewer.get("issuer") == "codehub" and not viewer.get("superuser"):
                        raise HTTPException(403)
                    return viewer
                return verify_fixture_host
            if os.environ.get("LINGNET_FIXTURE_DOCUMENT_USERS") == "1":
                def describe_fixture_request(request: Request):
                    credential = request.headers.get("authorization", "").removeprefix("Bearer ")
                    if credential == admin_token:
                        return None
                    if credential in ("legacy-doc-admin-a", "legacy-doc-admin-b", "legacy-doc-member"):
                        return {"id": credential, "name": credential, "superuser": credential != "legacy-doc-member"}
                    raise HTTPException(401)
                return describe_fixture_request
            if admin_token is None:
                return super().admin_dependency()
            from lingnet.auth import admin_guard
            return admin_guard(lambda: admin_token, None, self.limiter)

        def describe_admin(self, admin):
            if os.environ.get("LINGNET_FIXTURE_DOCUMENT_USERS") == "1" or os.environ.get("LINGNET_FIXTURE_ACL_EXPORT_TOKEN"):
                return admin
            return super().describe_admin(admin)

        def list_users(self):
            if os.environ.get("LINGNET_FIXTURE_ACL_EXPORT_TOKEN"):
                return self.acl_accounts
            if os.environ.get("LINGNET_FIXTURE_DOCUMENT_USERS") == "1":
                return [{"id": account, "name": account} for account in
                        ("legacy-doc-admin-a", "legacy-doc-admin-b", "legacy-doc-member")]
            return super().list_users()

    host = FixtureHost(directory)
    hold = os.environ.get("LINGNET_FIXTURE_MIGRATION_HOLD")
    service = None
    if hold:
        from lingnet.server import Service
        service = Service(directory, host_adapter=host, detached_chats=False, migration_hold=Path(hold))
    legacy = service.lingnet if service else Lingnet(host)
    task_snapshot = os.environ.get("LINGNET_FIXTURE_TASK_SNAPSHOT")
    if task_snapshot and sys.argv[1] == "serve":
        store = legacy.node.store
        for group in json.loads(task_snapshot):
            store.create_session(**group["session"])
            for turn in group["turns"]:
                store.create_turn(**turn)
    if sys.argv[1] == "serve-tasks" and os.environ.get("LINGNET_FIXTURE_TASK_EXPORT") == "1":
        store = legacy.node.store
        for i in range(205):
            stamp = 1795000000 + i
            session = store.create_session(title=f"历史任务 {i}", status="completed",
                                           runtime_thread_id=f"fixture-native-{i}", runtime_threads={"codex": f"fixture-native-{i}"},
                                           created_at=stamp, updated_at=stamp)
            turn = store.create_turn(session_id=session["id"], instruction=f"旧版输入 {i}", status="completed",
                                     stage="completed", result_report={"final_message": f"旧版答复 {i}"}, created_at=stamp, updated_at=stamp)
            store.update_session(session["id"], last_turn_id=turn["id"], updated_at=stamp)
    if sys.argv[1] == "serve-combinations":
        combos = legacy.node.combos
        combos.set_route("@GPT", {"codex": ["legacy-b", "legacy-disabled", "legacy-a"], "opencode": ["legacy-b"], "api": ["legacy-a"]})
        combos.set_route("gpt-legacy-other", {"codex": ["legacy-a", "legacy-b"]})
        combos.set_family_models("GPT", ["gpt-legacy-other", "gpt-legacy-main", "gpt-legacy-hidden"],
                                 enabled=["gpt-legacy-other", "gpt-legacy-main"])
        if history_id:
            legacy.node.sessions.save_chat_settings("codex", history_id, {"model": "gpt-legacy-main"})
            combos.activate_combination("codex", "gpt-legacy-main", history_id, "legacy-b")
            combos.activate_combination("codex", "gpt-legacy-main", history_id, "legacy-a", deferred=True)
            legacy.node.sessions.save_chat_settings("codex", "44444444-5555-6666-7777-888888888888",
                                                   {"model": "gpt-legacy-other", "resource": "legacy-b"})
    if terminal_demo:
        class FixtureTerminal:
            label = "iTerm2 终端"

            def decorate(self, items):
                return [{**item, "control": "fixture-tab"} if item["name"] == "真实目录终端" else item for item in items]

        legacy.node.terminals.backend = FixtureTerminal()
    if admin_token is not None:
        legacy.node.outbox.gate = lambda *_: True
    if history_id and sys.argv[1] != "serve-combinations" and not os.environ.get("LINGNET_FIXTURE_HISTORY_RESTART"):
        legacy.node.store.save_chat_turn("codex", history_id, {
            "run_id": "fixture-stopped-run", "native_session_id": history_id, "status": "interrupted",
            "started_at": 1795581000, "delivered": True, "resume_requested": False,
            "prompt": "旧版暂停任务", "attachments": [], "options": {},
        }, begin=True)
    app = service.app if service else FastAPI()
    if service is None:
        for router in legacy.routers():
            app.include_router(router)
    if os.environ.get("LINGNET_FIXTURE_TASK_RESUME") == "1":
        legacy.node.reconcile()
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", access_log=False, log_level="warning"))

    def close_on_eof():
        sys.stdin.buffer.read()
        server.should_exit = True

    with socket.socket() as listener:
        if os.environ.get("LINGNET_FIXTURE_HISTORY_DATA"):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", int(os.environ.get("LINGNET_FIXTURE_HISTORY_PORT", "0"))))
        listener.listen()
        threading.Thread(target=close_on_eof, daemon=True).start()
        print(f"127.0.0.1:{listener.getsockname()[1]}", flush=True)
        server.run(sockets=[listener])


def probe(origin):
    from lingnet.peers import PeerClient

    token = os.environ["LINGNET_FIXTURE_TOKEN"]
    aliases = ["/api/lingnet", "/api/device-agent"]
    items = [PeerClient(origin + alias, token, timeout=5, retry_seconds=0).manifest() for alias in aliases]
    assert items[0] == items[1]
    device = items[0]
    payload = {"id": "legacy-note", "sender": {"kind": "device", "id": "ln-legacy-fixture", "display_name": "Legacy fixture"},
               "kind": "text", "text": "Isolated legacy note"}
    receipts = [PeerClient(origin + alias, token, timeout=5, retry_seconds=0).request("POST", "/messages", payload)
                for alias in aliases]
    assert receipts[0] == receipts[1] and receipts[0]["status"] == "received"
    print(json.dumps({
        "id": device["device_id"], "capabilities": device["capabilities"],
        "version": device["agent"]["version"], "status": device["status"], "receipt": receipts[0]["id"],
    }))


def probe_trash(origin, path):
    from lingnet.peers import PeerClient

    token = os.environ["LINGNET_FIXTURE_TOKEN"]
    legacy = PeerClient(origin + "/api/device-agent", token, timeout=5, retry_seconds=0)
    node = PeerClient(origin + "/api/lingnet", token, timeout=5, retry_seconds=0)
    record = legacy.request("POST", "/files/delete", {"path": path})
    assert node.request("GET", "/trash")["items"] == [record]
    result = node.request("POST", f"/trash/{record['id']}/restore", {})
    assert result["id"] == record["id"] and result.get("restored_at")
    assert legacy.request("GET", "/trash")["items"] == []
    print(json.dumps({"name": result["name"], "restored": True}))


def history_fixture(root, sid="11111111-2222-3333-4444-555555555555"):
    folder = root / ".codex" / "sessions" / "2026" / "11" / "01"
    folder.mkdir(parents=True, exist_ok=True)
    stamp = "2026-11-01T01:00:00Z"
    events = [{"type": "session_meta", "payload": {"id": sid, "cwd": str(root), "timestamp": stamp, "source": "cli"}}]
    for kind, mid, text in (("UserMessage", "fixture-question", "旧问题"), ("AgentMessage", "fixture-answer", "旧回答")):
        item = {"type": kind, "id": mid, "content": [{"type": "text", "text": text}]}
        events.append({"type": "event_msg", "payload": {"type": "item_completed", "item": item}})
    with (folder / f"rollout-2026-11-01T01-00-00-{sid}.jsonl").open("w", encoding="utf-8") as output:
        for event in events:
            output.write(json.dumps({**event, "timestamp": stamp}, ensure_ascii=False) + "\n")
    return sid


def terminal_fixture(root):
    projects = root / ".claude" / "projects" / "fixture"
    sessions = root / ".claude" / "sessions"
    projects.mkdir(parents=True)
    sessions.mkdir(parents=True)
    cases = (
        ("22222222-3333-4444-5555-666666666666", "真实目录终端"),
        ("33333333-4444-5555-6666-777777777777", "真实目录自动"),
    )
    for sid, name in cases:
        (sessions / f"{sid}.json").write_text(json.dumps({
            "pid": os.getpid(), "kind": "interactive", "sessionId": sid, "name": name, "cwd": str(root),
            "status": "idle", "startedAt": 1795581000000,
        }), encoding="utf-8")
        events = (
            {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "旧终端提问"}]}},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "旧终端答复"}]}},
        )
        with (projects / f"{sid}.jsonl").open("w", encoding="utf-8") as output:
            for index, event in enumerate(events):
                output.write(json.dumps({**event, "uuid": f"{sid}-{index}", "parentUuid": f"{sid}-{index - 1}" if index else None,
                                         "timestamp": "2026-11-01T01:00:00Z",
                                         "sessionId": sid, "cwd": str(root)}, ensure_ascii=False) + "\n")


if sys.argv[1] in ("serve", "serve-history", "serve-terminals", "serve-combinations", "serve-tasks"):
    history_data = os.environ.get("LINGNET_FIXTURE_HISTORY_DATA") if sys.argv[1] == "serve-history" else None
    history_home = Path(history_data).with_name("legacy-runner-home") if history_data else None
    if history_home:
        history_home.mkdir(exist_ok=True)
    with (nullcontext(history_home) if history_home else TemporaryDirectory(prefix="lingnet-v1-peer-fixture-")) as scratch:
        root = Path(scratch)
        os.environ["CODEX_HOME"] = str(root / ".codex")
        os.environ["CLAUDE_CONFIG_DIR"] = str(root / ".claude")
        os.environ["DSH_HOME"] = str(root / ".dsh")
        history_id = history_fixture(root) if sys.argv[1] in ("serve-history", "serve-combinations") else None
        if sys.argv[1] == "serve-combinations":
            history_fixture(root, "44444444-5555-6666-7777-888888888888")
        terminal_demo = sys.argv[1] == "serve-terminals"
        if terminal_demo:
            terminal_fixture(root)
        with patch.object(Path, "home", return_value=root):
            if sys.argv[1] == "serve-tasks":
                provider = urlsplit(os.environ["LINGNET_FIXTURE_TASK_MODEL_ORIGIN"])
                assert provider.scheme == "http" and provider.port and provider.netloc == f"127.0.0.1:{provider.port}"
                assert not (provider.path or provider.query or provider.fragment)
                node = Path(os.environ["LINGNET_FIXTURE_TASK_DATA"]) if os.environ.get("LINGNET_FIXTURE_TASK_DATA") else root / "node"
                if claude := os.environ.get("LINGNET_FIXTURE_TASK_CLAUDE"):
                    from lingnet.runtime.claude_code import ClaudeCodeRuntime

                    home = Path(os.environ["LINGNET_FIXTURE_TASK_HOME"])
                    assert home.is_dir()
                    for name in ("ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
                        os.environ.pop(name, None)
                    os.environ.update(CLAUDE_CONFIG_DIR=str(home), HOME=str(home.parent), USERPROFILE=str(home.parent),
                                      ANTHROPIC_BASE_URL=f"http://127.0.0.1:{provider.port}", ANTHROPIC_API_KEY="claude-fixture",
                                      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
                    with patch.object(ClaudeCodeRuntime, "executable", return_value=claude):
                        serve(node, os.environ.get("LINGNET_FIXTURE_ADMIN_TOKEN"))
                    sys.exit(0)

                from lingnet.runtime.codex import CodexRuntime
                home = Path(os.environ.get("LINGNET_FIXTURE_TASK_HOME", str(root / ".codex")))
                os.environ["CODEX_HOME"] = str(home)
                home.mkdir(exist_ok=True)
                (home / "config.toml").write_text(
                    'model_provider = "fixture"\nmodel = "gpt-5.5"\ncheck_for_update_on_startup = false\n'
                    '[features]\nplugins = false\nplugin_discovery_prefetch = false\n'
                    '[model_providers.fixture]\nname = "Isolated fixture"\nwire_api = "responses"\n'
                    f'base_url = "http://127.0.0.1:{provider.port}/v1"\nenv_key = "LINGNET_FIXTURE_TASK_MODEL_KEY"\n',
                    encoding="utf-8")
                os.environ["LINGNET_FIXTURE_TASK_MODEL_KEY"] = "synthetic"
                with patch.object(CodexRuntime, "executable", return_value=os.environ["LINGNET_FIXTURE_TASK_CODEX"]):
                    serve(node, os.environ.get("LINGNET_FIXTURE_ADMIN_TOKEN"))
            else:
                data = history_data or os.environ.get("LINGNET_FIXTURE_TASK_DATA")
                node = Path(data) if data else root / "node"
                serve(node, os.environ.get("LINGNET_FIXTURE_ADMIN_TOKEN"), history_id, terminal_demo)
        gc.collect()
elif sys.argv[1] == "probe-trash":
    probe_trash(sys.argv[2], sys.argv[3])
elif sys.argv[1] == "probe-task-history":
    from lingnet.peers import PeerClient
    client = PeerClient(sys.argv[2], os.environ["LINGNET_FIXTURE_TOKEN"], retry_seconds=0)
    print(json.dumps({"items": client.list_sessions(limit=1), "session": client.get_session(sys.argv[3]),
                      "turn": client.get_turn(sys.argv[4], wait=1)}, ensure_ascii=False))
elif sys.argv[1] == "probe-task-intake":
    from lingnet.peers import PeerClient
    client = PeerClient(sys.argv[2], os.environ["LINGNET_FIXTURE_TOKEN"], retry_seconds=0)
    phase = sys.argv[3]
    session = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "-" else None
    runtime = sys.argv[5] if len(sys.argv) > 5 else "codex"
    model = sys.argv[6] if len(sys.argv) > 6 else "gpt-5.5"
    mode = sys.argv[7] if len(sys.argv) > 7 else "wait"
    context = json.loads(sys.argv[8]) if len(sys.argv) > 8 else {}
    body = {"requester": {"id": "legacy-caller", "display_name": "隔离旧客户端"}, "instruction": f"fixture receiver {phase}",
            "context": {**context, "request_id": "receiver-" + phase}}
    if runtime != "-":
        body["runtime"] = runtime
    if model != "-":
        body["model"] = model
    if mode == "steer":
        body["steer"] = True
    sent = client.send(body, session)
    repeated = client.send(body, session)
    assert sent["id"] == repeated["id"]
    observed = sent
    if mode == "wait":
        observed = client.wait(sent, timeout=20, interval=0.1)
    print(json.dumps({"turn": observed, "session": client.get_session(observed["session_id"])}, ensure_ascii=False))
elif sys.argv[1] == "probe-task-cancel":
    from lingnet.peers import PeerClient
    client = PeerClient(sys.argv[2], os.environ["LINGNET_FIXTURE_TOKEN"], retry_seconds=0)
    cancelled = client.cancel_turn(sys.argv[3])
    print(json.dumps(client.wait(cancelled, timeout=15, interval=0.1), ensure_ascii=False))
else:
    probe(sys.argv[2])
