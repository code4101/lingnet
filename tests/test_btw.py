import pytest

from lingnet import btw


def test_command_forks_without_persisting_or_tools():
    cmd = btw.command("claude", "abc")
    assert cmd[:3] == ["claude", "-p", "--resume"] and "abc" in cmd
    for flag in ("--fork-session", "--no-session-persistence", "--strict-mcp-config"):
        assert flag in cmd
    assert cmd[cmd.index("--tools") + 1] == ""


def test_parse_takes_last_json_line_after_cli_notice():
    out = 'some notice text\n{"result": " 答案 ", "duration_ms": 12, "usage": {"input_tokens": 3, "output_tokens": 4}}\n'
    got = btw.parse(out)
    assert got["answer"] == "答案" and got["duration_ms"] == 12
    assert got["usage"]["input_tokens"] == 3 and got["usage"]["cache_read_input_tokens"] == 0


def test_parse_errors():
    with pytest.raises(btw.BtwError, match="No conversation found"):
        btw.parse("", "No conversation found with session ID: x", 1)
    with pytest.raises(btw.BtwError, match="额度"):
        btw.parse('{"is_error": true, "result": "额度不足"}')


def test_session_cwd_from_transcript(tmp_path):
    folder = tmp_path / "-Users-x-proj"
    folder.mkdir()
    (folder / "sid.jsonl").write_text('{"type":"summary"}\n{"type":"user","cwd":"/Users/x/proj"}\n', encoding="utf-8")
    assert btw.session_cwd("sid", tmp_path) == "/Users/x/proj"
    assert btw.session_cwd("missing", tmp_path) == ""


def test_command_uses_stream_json_input():
    cmd = btw.command("claude", "abc")
    assert cmd[cmd.index("--input-format") + 1] == "stream-json"
    assert cmd[cmd.index("--output-format") + 1] == "stream-json" and "--verbose" in cmd


def test_user_message_puts_images_before_text():
    import json
    msg = json.loads(btw.user_message("这是什么", [{"media_type": "image/png", "data": "QUJD"}]))
    content = msg["message"]["content"]
    assert msg["type"] == "user" and content[0]["source"] == {"type": "base64", "media_type": "image/png", "data": "QUJD"}
    assert content[1]["type"] == "text" and content[1]["text"].endswith("这是什么")
    with pytest.raises(btw.BtwError, match="不支持"):
        btw.user_message("x", [{"media_type": "image/bmp", "data": ""}])
