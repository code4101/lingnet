import json
import sys

import pytest

from lingnet.combos import Combos, rule_matches
from lingnet.errors import LingnetError
from lingnet.platform import GenericPlatform

RESOURCES = [
    {"id": "custom-hahamodel-claude", "label": "hahamodel · claude", "kind": "openai_compatible",
     "base_url": "https://hahamodel.com/v1", "models": ["claude-opus-5-5"], "default_model": "claude-opus-5-5"},
    {"id": "deepseek", "label": "deepseek", "kind": "openai_compatible", "base_url": "https://api.deepseek.com/v1",
     "models": ["deepseek-v4-flash"]},
    {"id": "302ai", "label": "302AI", "kind": "openai_compatible", "base_url": "https://api.302.ai/v1", "models": ["m"]},
]


class Installed(GenericPlatform):
    def find_executable(self, name):
        return sys.executable if name in ("claude", "codex") else None


@pytest.fixture
def combos(tmp_path):
    secrets = {r["id"]: {**r, "api_key": "sk-secret-" + r["id"]} for r in RESOURCES}
    shared = [{"id": "s1", "provider": "", "resource": "302ai", "harness": "codex", "model": "", "note": "测过不行"}]
    return Combos(tmp_path, Installed(), resources=lambda: RESOURCES, secret=secrets.__getitem__,
                  shared_rules=lambda: shared, source_label="CodeYun")


def test_cells_follow_protocols_and_rules(combos):
    cells = combos.view()["cells"]
    # hahamodel 推得出 Anthropic 地址，Claude Code 能接；302AI 只有 OpenAI 兼容，Claude Code 接不了
    assert cells["custom-hahamodel-claude|claude-code"] == {"status": "ok", "protocol": "anthropic"}
    assert cells["302ai|claude-code"]["status"] == "no-protocol"
    assert cells["302ai|codex"]["status"] == "blocked"
    assert cells["deepseek|codex"] == {"status": "ok", "protocol": "openai"}


def test_provider_and_model_rules(combos):
    combos.add_rule(provider="hahamodel", harness="codex", note="只给 cc")
    assert combos.view()["cells"]["custom-hahamodel-claude|codex"]["status"] == "blocked"
    combos.add_rule(model="deepseek-*", harness="claude-code")
    with pytest.raises(LingnetError, match="黑名单"):
        combos.save_combo("claude-code", "deepseek", "deepseek-v4-flash")
    assert rule_matches({"model": "qwen*"}, "p", "r", "h", "qwen3.8-max")
    with pytest.raises(LingnetError):
        combos.add_rule()


def test_launch_isolates_config(combos, tmp_path):
    combo = combos.save_combo("codex", "custom-hahamodel-claude", "claude-opus-5-5")
    command, env = combos.launch(combo["id"], ["exec", "hi"])
    assert command[1:] == ["exec", "hi"]
    home = tmp_path / "combos" / combo["id"] / "codex"
    assert env["CODEX_HOME"] == str(home) and env["LINGNET_COMBO_API_KEY"].startswith("sk-secret")
    config = (home / "config.toml").read_text()
    assert 'base_url = "https://hahamodel.com/v1"' in config and "sk-secret" not in config
    combo = combos.save_combo("claude-code", "custom-hahamodel-claude", "claude-opus-5-5")
    _, env = combos.launch(combo["id"])
    assert env["ANTHROPIC_BASE_URL"] == "https://hahamodel.com"
    assert env["CLAUDE_CONFIG_DIR"].startswith(str(tmp_path))
    view = combos.view()
    assert "sk-secret" not in json.dumps(view)
    assert {c["check"]["status"] for c in view["combos"]} == {"ok"}
