import json
import tomllib

import pytest

from lingnet.errors import LingnetError
from lingnet.memories import OFF_DIR, Memories


@pytest.fixture
def home(tmp_path):
    project = tmp_path / ".claude" / "projects" / "-repo"
    memory = project / "memory"
    memory.mkdir(parents=True)
    (project / "s1.jsonl").write_text(json.dumps({"type": "user", "cwd": str(tmp_path / "repo")}) + "\n")
    (memory / "reply-zh.md").write_text("---\nname: reply-zh\ndescription: 用中文回复\nmetadata:\n  type: feedback\n---\n\n所有回复用中文\n")
    (memory / "tables.md").write_text("---\nname: tables\ndescription: 表格复用\nmetadata:\n  type: feedback\n---\n\n正文\n")
    (memory / "MEMORY.md").write_text("- [用中文回复](reply-zh.md) — 所有回复都用中文\n- [表格复用](tables.md) — SheetGrid\n")
    (tmp_path / ".claude" / "CLAUDE.md").write_text("# 全局指令\n")
    (tmp_path / "repo").mkdir()
    (tmp_path / "repo" / "AGENTS.md").write_text("# 项目指令\n")
    (tmp_path / ".codex" / "memories").mkdir(parents=True)
    (tmp_path / ".codex" / "memories" / "MEMORY.md").write_text("v1\n")
    (tmp_path / ".codex" / "config.toml").write_text('model = "gpt"\n')
    return tmp_path


def find(data, agent, name):
    groups = next(a for a in data["agents"] if a["key"] == agent)["groups"]
    return next(i for g in groups for i in g["items"] if i["name"] == name)


def test_lists_memories_instructions_and_switches(home):
    data = Memories(home, projects=lambda: [str(home / "repo")]).list()
    claude, codex = data["agents"]
    assert [g["label"] for g in claude["groups"]] == ["常驻指令", "repo"]
    item = find(data, "claude", "用中文回复")
    assert item["type"] == "feedback" and item["toggle"] and item["enabled"] and item["description"] == "用中文回复"
    assert find(data, "claude", "AGENTS.md（repo）") and find(data, "codex", "AGENTS.md（repo）")
    assert find(data, "codex", "MEMORY.md")
    assert [(s["key"], s["enabled"]) for s in codex["switches"]] == [
        ("features.memories", False), ("memories.use_memories", True), ("memories.generate_memories", True)]


def test_toggle_moves_file_and_index_line_and_back(home):
    memories = Memories(home)
    project = home / ".claude" / "projects" / "-repo"
    original = (project / "memory" / "MEMORY.md").read_text()
    item = find(memories.list(), "claude", "用中文回复")
    data = memories.set_enabled(item["id"], False)
    assert not (project / "memory" / "reply-zh.md").exists() and (project / OFF_DIR / "reply-zh.md").exists()
    assert (project / "memory" / "MEMORY.md").read_text() == "- [表格复用](tables.md) — SheetGrid\n"
    assert (project / OFF_DIR / "MEMORY.md").read_text() == "- [用中文回复](reply-zh.md) — 所有回复都用中文\n"
    off = find(data, "claude", "用中文回复")
    assert off["enabled"] is False and off["id"] == item["id"]  # 开关前后 id 不变，页面保持选中
    memories.set_enabled(off["id"], True)
    assert (project / "memory" / "reply-zh.md").exists()
    assert sorted((project / "memory" / "MEMORY.md").read_text().splitlines()) == sorted(original.splitlines())
    assert (project / OFF_DIR / "MEMORY.md").read_text() == ""


def test_switches_write_native_config(home):
    memories = Memories(home)
    memories.set_switch("autoMemoryEnabled", False)
    assert json.loads((home / ".claude" / "settings.json").read_text()) == {"autoMemoryEnabled": False}
    memories.set_switch("autoMemoryEnabled", True)
    assert json.loads((home / ".claude" / "settings.json").read_text()) == {}
    memories.set_switch("features.memories", True)
    memories.set_switch("memories.use_memories", False)
    config = tomllib.loads((home / ".codex" / "config.toml").read_text())
    assert config == {"model": "gpt", "features": {"memories": True}, "memories": {"use_memories": False}}
    memories.set_switch("features.memories", False)
    assert tomllib.loads((home / ".codex" / "config.toml").read_text())["features"] == {"memories": False}
    with pytest.raises(LingnetError):
        memories.set_switch("model", True)


def test_edit_guards_concurrent_change(home):
    memories = Memories(home)
    item = find(memories.list(), "claude", "表格复用")
    opened = memories.read(item["id"])
    assert memories.write(item["id"], "改过", opened["mtime"])["text"] == "改过"
    with pytest.raises(LingnetError, match="被别处改过"):
        memories.write(item["id"], "旧", opened["mtime"] - 10)
