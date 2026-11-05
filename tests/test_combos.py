import json
import sys

import pytest

from lingnet.combos import Combos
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
def combos(tmp_path, monkeypatch):
    monkeypatch.setattr("lingnet.combos.account_logged_in", lambda hid: True)
    secrets = {r["id"]: {**r, "api_key": "sk-secret-" + r["id"]} for r in RESOURCES}
    return Combos(tmp_path, Installed(), resources=lambda: RESOURCES, secret=secrets.__getitem__,
                  remote=True, source_label="CodeYun")


def status(view, model, harness):
    return {o["resource"]: o["status"] for o in view["options"][model][harness]}


def test_options_follow_protocols_and_account(combos):
    combos.set_route("claude-opus-5-5", {})
    combos.set_route("m", {})
    view = combos.view()
    # Claude Code 自带订阅账号给 claude-*；hahamodel 推得出 Anthropic 地址，也能接
    assert status(view, "claude-opus-5-5", "claude-code") == {"account:claude-code": "ok", "custom-hahamodel-claude": "ok"}
    assert status(view, "claude-opus-5-5", "codex") == {"custom-hahamodel-claude": "ok"}
    assert status(view, "m", "claude-code") == {"302ai": "no-protocol"}
    assert status(view, "m", "codex") == {"302ai": "ok"}  # 不设黑名单，能不能真用靠试跑


def test_route_order_and_default(combos):
    route = combos.set_route("claude-opus-5-5", {"claude-code": ["custom-hahamodel-claude", "account:claude-code"], "codex": []})
    assert route == {"cells": {"claude-code": ["custom-hahamodel-claude", "account:claude-code"]}}
    assert combos.pick("claude-opus-5-5") == ("claude-opus-5-5", "claude-code", "custom-hahamodel-claude")
    assert combos.pick(harness="claude-code") == ("claude-opus-5-5", "claude-code", "custom-hahamodel-claude")
    combos.set_route("deepseek-v4-flash", {"claude-code": ["deepseek"]})
    combos.set_default("claude-code", "deepseek-v4-flash")
    assert combos.pick(harness="claude-code")[0] == "deepseek-v4-flash"
    combos.set_route("deepseek-v4-flash", {})  # 默认那格清空，默认回到这列还配着的模型
    assert combos.view()["defaults"] == {"claude-code": "claude-opus-5-5"}
    with pytest.raises(LingnetError, match="先配供应"):
        combos.set_default("codex", "claude-opus-5-5")
    with pytest.raises(LingnetError, match="ChatGPT 账号 不提供"):
        combos.set_route("deepseek-v4-flash", {"codex": ["account:codex"]})


def test_family_row_is_inherited(combos):
    combos.set_route("claude-opus-5-5", {})
    assert status(combos.view(), "@Claude", "claude-code") == {"account:claude-code": "ok", "custom-hahamodel-claude": "ok"}
    combos.set_route("@Claude", {"claude-code": ["account:claude-code", "custom-hahamodel-claude"]})
    # 模型那格空着就沿用家族那格，也能当默认
    assert combos.pick("claude-opus-5-5") == ("claude-opus-5-5", "claude-code", "account:claude-code")
    assert combos.view()["defaults"] == {"claude-code": "claude-opus-5-5"}
    combos.set_route("claude-opus-5-5", {"claude-code": ["custom-hahamodel-claude"]})  # 单独配了就以模型行为准
    assert combos.pick("claude-opus-5-5")[2] == "custom-hahamodel-claude"
    with pytest.raises(LingnetError, match="不提供"):
        combos.set_route("@Claude", {"codex": ["deepseek"]})


def test_api_column_and_common_families(combos):
    view = combos.view()
    assert {"Claude", "GPT", "DeepSeek", "Qwen"} <= set(view["families"])
    assert status(view, "@DeepSeek", "api") == {"deepseek": "ok"}
    combos.set_route("@DeepSeek", {"api": ["deepseek"]})
    assert combos.view()["served"]["api"] == ["deepseek-v4-flash"]
    command, env, rid = combos.launch("deepseek-v4-flash", "api", args=["python", "x.py"])
    assert command == ["python", "x.py"] and rid == "deepseek"
    assert env["LINGNET_COMBO_BASE_URL"] == "https://api.deepseek.com/v1" and env["LINGNET_COMBO_PROTOCOL"] == "openai"
    assert env["LINGNET_COMBO_API_KEY"] == "sk-secret-deepseek"


def test_old_combos_migrate(combos, tmp_path):
    (tmp_path / "combos.json").write_text(json.dumps({"rules": [], "combos": [
        {"id": "a", "name": "x", "harness": "codex", "resource": "deepseek", "model": "deepseek-v4-flash",
         "last_try": {"ok": True}}]}))
    view = combos.view()
    assert view["routes"] == {"deepseek-v4-flash": {"cells": {"codex": ["deepseek"]}}}
    assert view["defaults"] == {"codex": "deepseek-v4-flash"}
    assert view["tries"] == {"deepseek-v4-flash|codex|deepseek": {"ok": True}}


def test_launch_isolates_config(combos, tmp_path):
    combos.set_route("claude-opus-5-5", {"codex": ["custom-hahamodel-claude"],
                                         "claude-code": ["custom-hahamodel-claude", "account:claude-code"]})
    command, env, channel = combos.launch(harness="codex", args=["exec", "hi"])
    assert command[1:] == ["exec", "hi"] and channel == "custom-hahamodel-claude"
    home = tmp_path / "combos" / "codex" / "claude-opus-5-5" / "codex"
    assert env["CODEX_HOME"] == str(home) and env["LINGNET_COMBO_API_KEY"].startswith("sk-secret")
    config = (home / "config.toml").read_text()
    assert 'base_url = "https://hahamodel.com/v1"' in config and "sk-secret" not in config
    _, env, _ = combos.launch("claude-opus-5-5", "claude-code")
    assert env["ANTHROPIC_BASE_URL"] == "https://hahamodel.com"
    assert env["CLAUDE_CONFIG_DIR"].startswith(str(tmp_path))
    command, env, channel = combos.launch("claude-opus-5-5", "claude-code", "account:claude-code")
    assert command[1:3] == ["--model", "claude-opus-5-5"]
    assert "sk-secret" not in json.dumps(combos.view())


def test_account_needs_login(combos, monkeypatch):
    """官方账号渠道只在本机登录了才有：没登录就不列出、不能保存，已配的也不再用。"""
    combos.set_route("@Claude", {"claude-code": ["custom-hahamodel-claude", "account:claude-code"]})
    monkeypatch.setattr("lingnet.combos.account_logged_in", lambda hid: False)
    combos._logins.clear()
    assert status(combos.view(), "@Claude", "claude-code") == {"custom-hahamodel-claude": "ok"}
    assert combos.view()["harnesses"][0]["account"] is None
    with pytest.raises(LingnetError, match="没有登录"):
        combos.set_route("claude-opus-5-5", {"claude-code": ["account:claude-code"]})
    assert combos.pick("claude-opus-5-5") == ("claude-opus-5-5", "claude-code", "custom-hahamodel-claude")


def test_accounts_are_rows_in_supply_table(combos):
    accounts = {r["id"]: r for r in combos.view()["resources"] if r["kind"] == "account"}
    assert set(accounts) == {"account:claude-code", "account:codex"}
    assert accounts["account:claude-code"]["models"] == ["claude-opus-5-5"]
    assert accounts["account:claude-code"]["key_hint"] == "" and accounts["account:codex"]["harness"] == "codex"
    with pytest.raises(LingnetError, match="只能给 Codex 用"):
        combos.set_route("@GPT", {"claude-code": ["account:codex"]})


def test_old_account_cells_migrate(combos):
    combos.path.write_text(json.dumps({"routes": {"@Claude": {"cells": {"claude-code": ["account", "deepseek"]}}},
                                       "tries": {"@Claude|claude-code|account": {"ok": True}}}))
    view = combos.view()
    assert view["routes"]["@Claude"]["cells"]["claude-code"] == ["account:claude-code", "deepseek"]
    assert "@Claude|claude-code|account:claude-code" in view["tries"]


def test_shown_families_switch(combos):
    view = combos.view()
    assert view["shown_families"] == ["Claude", "GPT", "DeepSeek", "Qwen"]
    combos.set_shown_families(["GPT", "GPT", "Kimi"])
    view = combos.view()
    assert view["shown_families"] == ["GPT", "Kimi"]
    assert "Claude" not in view["families"] and {"GPT", "Kimi"} <= set(view["families"])
    assert set(view["families"]) <= set(view["all_families"])
    combos.set_shown_families([])
    assert combos.view()["shown_families"] == []


def test_apps_follow_combos_and_overrides(combos):
    combos.set_route("@Claude", {"claude-code": ["custom-hahamodel-claude", "account:claude-code"]})
    combos.set_default("claude-code", "claude-opus-5-5")
    cc = combos.app("codesync")
    assert (cc["harness"], cc["family"], cc["model"], cc["resource"]) == (
        "claude-code", "Claude", "claude-opus-5-5", "custom-hahamodel-claude")
    assert cc["options"]["resource"] == ["custom-hahamodel-claude", "account:claude-code"] and not cc["chosen"]
    combos.set_app("codesync", {"resource": "account:claude-code"})
    assert combos.app("codesync")["resource"] == "account:claude-code"
    command, env, rid, model = combos.launch_app("codesync", ["-p", "hi"])
    assert rid == "account:claude-code" and model == "claude-opus-5-5" and "--model" in command
    combos.set_app("codesync", {})
    assert combos.app("codesync")["chosen"] == {}
    # 灵网会话 cc / cx 由会话输入框自己选，不在「应用」里
    assert not {a["id"] for a in combos.apps()} & {"session-cc", "session-cx"}


def test_session_channel_keeps_daily_config(combos):
    assert combos.session_channel("session-cc") is None  # 没配：照 Claude Code 自己的配置
    combos.app_defaults["session-cc"] = lambda: "claude-opus-5-5"
    combos.set_route("@Claude", {"claude-code": ["custom-hahamodel-claude"]})
    channel = combos.session_channel("session-cc")
    assert channel["model"] == "claude-opus-5-5" and channel["resource"] == "custom-hahamodel-claude"
    settings = json.loads(combos.claude_settings(channel).read_text())
    assert settings == {"env": {"ANTHROPIC_BASE_URL": channel["base_url"], "ANTHROPIC_AUTH_TOKEN": "sk-secret-custom-hahamodel-claude"}}
    # 没有自己的默认模型时取搭配表的「默认模型」
    combos.app_defaults.pop("session-cc")
    combos.set_default("claude-code", "claude-opus-5-5")
    assert combos.session_channel("session-cc")["model"] == "claude-opus-5-5"
    assert combos.auto_resources("session-cc", ["", "claude-opus-5-5", "m"]) == {
        "": "custom-hahamodel-claude", "claude-opus-5-5": "custom-hahamodel-claude", "m": ""}


def test_session_options_tree_and_explicit_resource(combos):
    combos.set_route("@Claude", {"claude-code": ["custom-hahamodel-claude", "account:claude-code"]})
    tree = {r["resource"]: r for r in combos.session_options("claude-code")}
    # 搭配表里这格配了的供应才列出，按家族归类；自带账号总在
    assert "claude-opus-5-5" in tree["custom-hahamodel-claude"]["families"][0]["models"]
    assert tree["account:claude-code"]["account"] and "302ai" not in tree
    # 会话里显式选供应：不管应用设置，账号可以不指定模型
    channel = combos.session_channel("session-cc", "", "", "account:claude-code")
    assert channel["account"] and channel["model"] == ""
    channel = combos.session_channel("session-cc", "claude-opus-5-5", "", "custom-hahamodel-claude")
    assert channel["resource"] == "custom-hahamodel-claude" and channel["base_url"]


def test_account_row_position_kept_locally(combos):
    # 自带账号不在资源宿主里：拖动后的位置记在本机，资源顺序照常写回宿主
    sent = []
    combos._reorder = sent.append
    ids = [r["id"] for r in combos.resources()[0]]
    accounts = [i for i in ids if i.startswith("account:")]
    others = [i for i in ids if not i.startswith("account:")]
    combos.reorder_channels([accounts[0], *others, *accounts[1:]])
    assert sent == [others]
    assert combos.resources()[0][0]["id"] == accounts[0]
    combos.reorder_channels([others[0], accounts[0], *others[1:], *accounts[1:]])
    assert [r["id"] for r in combos.resources()[0]][:2] == [others[0], accounts[0]]


def test_api_channel_skips_accounts(combos):
    """API 渠道开的会话不能换成自带账号：在模型那格里跳过账号，取第一个 API 供应；只有账号时为 None。"""
    combos.set_route("@Claude", {"claude-code": ["account:claude-code", "custom-hahamodel-claude"]})
    channel = combos.api_channel("session-cc", "claude-opus-5-5")
    assert channel["resource"] == "custom-hahamodel-claude" and not channel["account"] and channel["model"] == "claude-opus-5-5"
    combos.set_route("@Claude", {"claude-code": ["account:claude-code"]})
    assert combos.api_channel("session-cc", "claude-opus-5-5") is None
    assert combos.api_channel("session-cc", "没配过的模型") is None


def test_host_apps_listed_and_completed(tmp_path, monkeypatch):
    monkeypatch.setattr("lingnet.combos.account_logged_in", lambda hid: True)
    secrets = {r["id"]: {**r, "api_key": "k"} for r in RESOURCES}
    saved = {}
    host_apps = [
        {"id": "note-taxonomy", "label": "笔记分类", "group": "星图笔记", "harnesses": ["api", "codex"],
         "harness": "codex", "model": "", "resource": "", "custom": False},
        {"id": "precheck", "label": "问卷预检", "group": "考勤", "harnesses": ["claude-code"],
         "harness": "claude-code", "model": "", "resource": "", "custom": False},
    ]
    combos = Combos(tmp_path, Installed(), resources=lambda: RESOURCES, secret=secrets.__getitem__,
                    host_apps=lambda: host_apps, save_host_app=lambda i, c: saved.__setitem__(i, c))
    rows = {a["id"]: a for a in combos.apps()}
    assert rows["note-taxonomy"]["local"] and rows["note-taxonomy"]["group"] == "星图笔记"
    assert rows["precheck"]["options"]["harness"] == ["claude-code"]
    combos.set_route("deepseek-v4-flash", {"api": ["deepseek"]})
    # 只换到 API：模型取 API 列能用的，供应取那格排第一的
    combos.set_app("note-taxonomy", {"harness": "api"})
    assert saved["note-taxonomy"] == {"harness": "api", "model": "deepseek-v4-flash", "resource": "deepseek"}
    combos.set_app("note-taxonomy", {})
    assert saved["note-taxonomy"] == {}
    with pytest.raises(LingnetError, match="不能用"):
        combos.set_app("precheck", {"harness": "api"})


def test_sibling_key_and_disable_pass_through(tmp_path):
    calls = []
    combos = Combos(tmp_path, Installed(), resources=lambda: RESOURCES, secret=lambda r: {},
                    save=lambda rid, f: calls.append((rid, f)) or {"id": rid or "new"})
    combos.save_channel("", {"sibling": "custom-hahamodel-claude", "label": "gpt", "api_key": "sk", "models": ["gpt-5"]})
    combos.save_channel("deepseek", {"disabled": True, "sibling": "x"})
    assert calls[0] == ("", {"sibling": "custom-hahamodel-claude", "label": "gpt", "api_key": "sk", "models": ["gpt-5"]})
    assert calls[1] == ("deepseek", {"disabled": True})
    with pytest.raises(LingnetError, match="要填 Key"):
        combos.save_channel("", {"sibling": "deepseek", "label": "b"})
