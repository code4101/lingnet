"""Codex 会话的服务商：记录第一行 session_meta 的 model_provider。"""
import json

from lingnet.chat.codex import thread_provider


def test_thread_provider(tmp_path):
    day = tmp_path / "sessions" / "2026" / "11" / "04"
    day.mkdir(parents=True)
    meta = {"type": "session_meta", "payload": {"id": "abc-1", "model_provider": "openai"}}
    (day / "rollout-2026-11-04T10-00-00-abc-1.jsonl").write_text(json.dumps(meta) + "\n{}\n")
    assert thread_provider("abc-1", tmp_path) == "openai"
    assert thread_provider("nope", tmp_path) == ""
    assert thread_provider(None, tmp_path) == ""
