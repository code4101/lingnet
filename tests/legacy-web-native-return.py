"""Dispatch the restored queue through the real legacy runtime."""

import asyncio
import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

from lingnet import Lingnet, ServiceHost
from lingnet.platform import GenericPlatform


async def main():
    directory, session_id, native_id, executable, *runtime = sys.argv[1:]
    ai = runtime[0] if runtime else "codex"

    class LocalPlatform(GenericPlatform):
        def find_executable(self, name):
            return executable if name == ai else None

        def resolve_command(self, command):
            if Path(command[0]).suffix.lower() in {".js", ".mjs", ".cjs"}:
                return ["node", *command]
            return super().resolve_command(command)

    node = Lingnet(ServiceHost(Path(directory)), LocalPlatform()).node
    node.execution = None
    node.combos = SimpleNamespace(session_options=lambda _ai: [], resolve_session_channel=lambda *args: None)
    node.mcp_servers = lambda _trace: {}
    outbox = node.outbox
    history = node.sessions.chat_history_items(ai, session_id)
    outbox.pause(ai, session_id, False)
    run = await outbox.dispatch(ai, session_id)
    assert run is not None, "restored queue did not start the original thread"
    await asyncio.wait_for(run.task, 35)
    assert run.light == "green", run.last_error
    assert run.session_id == native_id
    assert run.summary()["session_id"] == session_id
    assert {event["session_id"] for event in run.events if event.get("session_id")} == {session_id}
    assert {row["session_id"] for row in node.store.web_sessions()} == {session_id}
    try:
        node.sessions.require_session(ai, native_id, None, "read")
    except LookupError:
        assert native_id != session_id
    else:
        assert native_id == session_id
    print(json.dumps({"resumed": run.session_id, "webSession": run.visible_session_id,
                      "history": [item.get("mid") for item in history],
                      "files": [{"name": file["name"], "sha256": hashlib.sha256(Path(file["path"]).read_bytes()).hexdigest()}
                                for item in history for file in item.get("files", [])],
                      "delivered": run.delivered}))


asyncio.run(main())
