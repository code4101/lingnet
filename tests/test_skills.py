import json
import tomllib
from pathlib import Path

import pytest

from lingnet.errors import LingnetError
from lingnet.skills import Skills


def skill(root, name, description="做某件事", body="正文"):
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: >\n  {description}\n  第二行\n---\n\n{body}\n")
    return folder


@pytest.fixture
def home(tmp_path):
    skill(tmp_path / ".claude" / "skills", "pgraph")
    plugin = tmp_path / "plugin-cache" / "fd"
    skill(plugin / "skills", "frontend-design")
    (tmp_path / ".claude" / "plugins").mkdir(parents=True)
    (tmp_path / ".claude" / "plugins" / "installed_plugins.json").write_text(json.dumps(
        {"plugins": {"frontend-design@official": [{"installPath": str(plugin)}]}}))
    skill(tmp_path / ".codex" / "skills", "notes")
    skill(tmp_path / ".codex" / "skills" / ".system", "imagegen")
    (tmp_path / ".codex" / "config.toml").write_text('model = "gpt"\n\n[plugins."x@y"]\nenabled = true\n')
    project = tmp_path / "repo"
    skill(project / ".claude" / "skills", "deploy")
    return tmp_path


def by_name(items, agent, name):
    return next(i for i in items if i["agent"] == agent and i["name"] == name)


def test_lists_all_sources_with_frontmatter(home):
    items = Skills(home, projects=lambda: [str(home / "repo" / "src")]).list()
    assert {(i["agent"], i["source"], i["name"]) for i in items} == {
        ("claude", "user", "pgraph"), ("claude", "plugin", "frontend-design:frontend-design"),
        ("claude", "project", "deploy"), ("codex", "user", "notes"), ("codex", "system", "imagegen"),
    }
    pgraph = by_name(items, "claude", "pgraph")
    assert pgraph["description"] == "做某件事 第二行" and pgraph["enabled"] and pgraph["editable"]
    assert not by_name(items, "claude", "frontend-design:frontend-design")["editable"]


def test_toggle_uses_native_settings(home):
    skills = Skills(home)
    items = skills.list()
    # Claude Code：skillOverrides 写 off / 去掉；原有其他设置保留
    (home / ".claude" / "settings.json").write_text(json.dumps({"model": "opus", "skillOverrides": {"x": "name-only"}}))
    pgraph = by_name(items, "claude", "pgraph")
    assert skills.set_enabled(pgraph["id"], False)["enabled"] is False
    settings = json.loads((home / ".claude" / "settings.json").read_text())
    assert settings == {"model": "opus", "skillOverrides": {"x": "name-only", "pgraph": "off"}}
    skills.set_enabled(pgraph["id"], True)
    assert json.loads((home / ".claude" / "settings.json").read_text())["skillOverrides"] == {"x": "name-only"}
    # Codex：[[skills.config]] 按路径写 enabled = false，再开就删掉那一段，其余内容不动
    notes = by_name(items, "codex", "notes")
    assert skills.set_enabled(notes["id"], False)["enabled"] is False
    config = tomllib.loads((home / ".codex" / "config.toml").read_text())
    assert config["model"] == "gpt" and config["plugins"]["x@y"]["enabled"] is True
    assert config["skills"]["config"] == [{"path": str(home / ".codex" / "skills" / "notes" / "SKILL.md"), "enabled": False}]
    skills.set_enabled(by_name(items, "codex", "imagegen")["id"], False)
    skills.set_enabled(notes["id"], True)
    config = tomllib.loads((home / ".codex" / "config.toml").read_text())
    assert [Path(c["path"]).parent.name for c in config["skills"]["config"]] == ["imagegen"]
    assert by_name(skills.list(), "codex", "notes")["enabled"]
    skills.set_enabled(by_name(items, "codex", "imagegen")["id"], True)
    assert (home / ".codex" / "config.toml").read_text() == 'model = "gpt"\n\n[plugins."x@y"]\nenabled = true\n'


def test_read_write_markdown_with_guards(home):
    skills = Skills(home)
    items = skills.list()
    pgraph = by_name(items, "claude", "pgraph")
    (home / ".claude" / "skills" / "pgraph" / "refs").mkdir()
    (home / ".claude" / "skills" / "pgraph" / "refs" / "a.md").write_text("# 参考")
    assert skills.files(pgraph["id"]) == ["SKILL.md", "refs/a.md"]
    opened = skills.read(pgraph["id"], "SKILL.md")
    saved = skills.write(pgraph["id"], "SKILL.md", "新内容", opened["mtime"])
    assert saved["text"] == "新内容"
    with pytest.raises(LingnetError, match="被别处改过"):
        skills.write(pgraph["id"], "SKILL.md", "旧窗口", opened["mtime"] - 10)
    with pytest.raises(LingnetError):
        skills.read(pgraph["id"], "../../settings.json")
    with pytest.raises(LingnetError, match="插件"):
        plugin = by_name(items, "claude", "frontend-design:frontend-design")
        skills.write(plugin["id"], "SKILL.md", "x")
