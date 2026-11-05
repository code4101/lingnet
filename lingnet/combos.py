"""AI 搭配：harness（本机装的 Claude Code、Codex……）× API 资源（各供应商的 Key）× 模型，按格子里排的供应顺序启动。

四个维度各管各的：
- 供应商、API 资源：全网共用，在资源宿主（CodeYun 的 AI 配置）统一管理，本机只读元数据，Key 只在启动那一刻取。
- harness：每台设备自己装的不一样，本机探测。
- 搭配：本机保存的“模型 × harness → 按顺序排的资源”，默认按家族（@Claude、@DeepSeek……）配，具体模型行只在要单配时加，
  空着的格子沿用家族；格子留空就是这台设备不提供；每个 harness 选一个模型作默认。“API”列不经 agent。
  启动时用排第一的资源、生成独立配置目录，不碰日常 ~/.claude、~/.codex，所以官方 GUI 照常用自己的登录，两边可以同时跑。
"""

from __future__ import annotations

import fnmatch
import json
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from lingnet.config import _read, _write_private
from lingnet.errors import LingnetError
from lingnet.platform import Platform

PROTOCOL_LABELS = {"anthropic": "Anthropic", "openai": "OpenAI", "gemini": "Gemini"}

#: 已知 harness：能说的协议按优先顺序排。
#: account：harness 自带的官方账号登录（订阅额度）也是一个供应，按模型名通配判断它给不给这个模型；
#: 只有本机真登录了（见 account_logged_in）才算有这个供应。
API = "api"
HARNESSES: dict[str, dict[str, Any]] = {
    "claude-code": {"label": "Claude Code", "executable": "claude", "protocols": ["anthropic"],
                    "account": {"label": "Claude 订阅账号", "models": ["claude-*"]}},
    "codex": {"label": "Codex", "executable": "codex", "protocols": ["openai"],
              "account": {"label": "ChatGPT 账号", "models": ["gpt-*", "codex-*"]}},
    "opencode": {"label": "OpenCode", "executable": "opencode", "protocols": ["anthropic", "openai", "gemini"]},
    "dsh": {"label": "DeepSeek Harness", "executable": "dsh", "protocols": ["openai"],
            "account": {"label": "dsh 自带 Key", "models": ["deepseek-*"]}},
    # API：不经 agent，脚本直接按协议调接口；combo run 把地址、Key、模型放进环境变量交给后面的命令
    API: {"label": "API", "executable": "", "protocols": ["openai", "anthropic", "gemini"], "group": "api"},
}

#: 本机要用 AI 的地方（应用）：每行默认 harness 和可选 harness；具体用哪个家族、模型、供应在「应用」卡片里按设备改。
#: 留空的级取默认：模型默认是应用自己的默认（如会话 cc 用本机 Claude Code 配置的模型，见 Combos.app_defaults），
#: 家族默认是那个模型的家族；应用没有默认模型才参考搭配表的默认模型。供应默认取搭配表那一格排第一的。
APPS: list[dict[str, Any]] = [
    # 别的设备发来的请求：harness 跟设备设置里的 AI 走（Combos.app_harness），这里只定家族、模型、供应
    {"id": "peer", "label": "别的设备的请求", "harness": "claude-code", "harnesses": ["claude-code", "codex"]},
    {"id": "codesync", "label": "代码同步解冲突", "harness": "claude-code", "harnesses": ["claude-code"]},
]

#: 灵网会话 cc / cx 不在「应用」里配：会话输入框自己选供应和模型，没选供应时取搭配表那格排第一的
SESSION_APPS = {"session-cc": "claude-code", "session-cx": "codex"}

#: 没勾选过显示哪些家族时，默认显示这几个。
COMMON_FAMILIES = ["Claude", "GPT", "DeepSeek", "Qwen"]

#: harness 自带账号也是供应表里的一行（没有 Key），id 为 account:<harness>，只能放进自己 harness 那列。
ACCOUNT_PREFIX = "account:"
ACCOUNT_PROVIDER = "account"


def account_id(hid: str) -> str:
    return ACCOUNT_PREFIX + hid


def is_account(rid: str) -> bool:
    return rid.startswith(ACCOUNT_PREFIX)

#: 已核对的网关：资源宿主只登记 OpenAI 兼容地址，其他协议的地址按这里推出。
#: (OpenAI 兼容地址, 供应商 id, 供应商名, {协议: 地址})
GATEWAYS: list[tuple[str, str, str, dict[str, str]]] = [
    ("https://hahamodel.com/v1", "hahamodel", "hahamodel",
     {"anthropic": "https://hahamodel.com", "gemini": "https://hahamodel.com"}),
    ("https://opencode.ai/inference/go/openai/v1", "opencode-go", "OpenCode Go",
     {"anthropic": "https://opencode.ai/inference/go/anthropic", "gemini": "https://opencode.ai/inference/go/google"}),
    ("https://api.deepseek.com/v1", "deepseek", "DeepSeek", {"anthropic": "https://api.deepseek.com/anthropic"}),
]


def _provider_of(item: dict[str, Any]) -> tuple[str, str, dict[str, str]]:
    """资源属于哪个供应商、各协议的地址。"""
    base = str(item.get("base_url") or "").rstrip("/")
    for openai, pid, label, others in GATEWAYS:
        if base == openai:
            return pid, label, {"openai": openai, **others}
    host = urlparse(base).hostname or "unknown"
    pid = re.sub(r"^(api|www)\.", "", host).split(".")[0] if not host.startswith(("127.", "localhost")) else "local"
    if item.get("kind") == "ollama":
        return pid, "Ollama", {"openai": base + "/v1"}
    label = str(item.get("label") or pid)
    if item.get("kind", "openai_compatible") == "openai_compatible":
        return pid, label, {"openai": base}
    return pid, label, {}


#: 模型家族：按名字前缀归（去掉 vendor/ 前缀），认不出的取第一段。
FAMILIES: list[tuple[str, str]] = [
    (r"claude", "Claude"), (r"(gpt|o\d|codex|chatgpt)", "GPT"), (r"(qwen|qwq)", "Qwen"), (r"(gemini|gemma)", "Gemini"),
    (r"deepseek", "DeepSeek"), (r"(glm|chatglm)", "GLM"), (r"(kimi|moonshot)", "Kimi"), (r"(minimax|abab)", "MiniMax"),
    (r"grok", "Grok"), (r"doubao", "豆包"), (r"llama", "Llama"), (r"mistral", "Mistral"),
]


def family_of(model: str) -> str:
    name = model.lower().rsplit("/", 1)[-1]
    for pattern, label in FAMILIES:
        if re.match(pattern, name):
            return label
    head = re.split(r"[-_:.\d]", name)[0] or name
    return head[:1].upper() + head[1:]


#: 家族行在 routes 里的键：@家族名。模型那格空着就沿用家族那格。
FAMILY_PREFIX = "@"


def family_key(model: str) -> str:
    return FAMILY_PREFIX + family_of(model)


def effective_cell(routes: dict[str, Any], model: str, harness: str) -> tuple[list[str], bool]:
    """(这格实际用的供应, 是否沿用家族)。"""
    own = routes.get(model, {}).get("cells", {}).get(harness) or []
    if own or model.startswith(FAMILY_PREFIX):
        return own, False
    inherited = routes.get(family_key(model), {}).get("cells", {}).get(harness) or []
    return inherited, bool(inherited)


def _version(executable: str) -> str:
    try:
        out = subprocess.run([executable, "--version"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    match = re.search(r"\d+\.\d+[\w.\-]*", out or "")
    return match.group(0) if match else ""


def account_logged_in(hid: str) -> bool:
    """本机这个 harness 有没有登录官方账号：只看登录凭据在不在，不读内容里的令牌。
    API Key 方式（Codex auth.json 里只有 OPENAI_API_KEY）不算账号。"""
    home = Path.home()
    if hid == "claude-code":
        if os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") or (home / ".claude" / ".credentials.json").is_file():
            return True
        if sys.platform == "darwin":
            try:
                return subprocess.run(["security", "find-generic-password", "-s", "Claude Code-credentials"],
                                      capture_output=True, timeout=5).returncode == 0
            except (OSError, subprocess.SubprocessError):
                return False
        return False
    if hid == "codex":
        path = Path(os.environ.get("CODEX_HOME") or home / ".codex") / "auth.json"
        try:
            auth = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        return bool(auth.get("tokens")) and auth.get("auth_mode") != "apikey"
    if hid == "dsh":  # dsh 自己存的服务商 Key（DeepSeek 官方等）
        return (Path(os.environ.get("DSH_HOME") or home / ".dsh") / ".credentials.yaml").is_file()
    return False


def claude_last(harness: str, model: str) -> bool:
    """排序键：Claude Code 以外的 harness 里，Claude 家族的模型默认排到最后。"""
    return harness != "claude-code" and family_of(model) == "Claude"


class Combos:
    """resources：返回资源元数据列表（不含 Key）；secret：按资源 id 取含 api_key 的完整条目；remote：资源宿主不是本机。"""

    def __init__(self, directory: Path, platform: Platform, *, resources: Callable[[], list[dict[str, Any]]],
                 secret: Callable[[str], dict[str, Any]], remote: bool = False, source_label: str = "",
                 save: Callable[[str, dict[str, Any]], dict[str, Any] | None] | None = None,
                 delete: Callable[[str], Any] | None = None, reorder: Callable[[list[str]], Any] | None = None,
                 host_apps: Callable[[], list[dict[str, Any]] | None] | None = None,
                 save_host_app: Callable[[str, dict[str, str]], Any] | None = None):
        self.dir = Path(directory).resolve()
        self.path = self.dir / "combos.json"
        self.platform = platform
        self._resources, self._secret = resources, secret
        self._save_resource, self._delete_resource, self._reorder = save, delete, reorder
        #: 宿主自己的业务（如 CodeYun 的笔记分类、AI 提交）：设置存在宿主，这里只看和改
        self._host_apps, self._save_host_app = host_apps, save_host_app
        self.remote = remote  # 资源从别的设备（资源宿主）取
        self.source_label = source_label
        #: 应用自己的默认模型：应用 id → 取值函数（灵网节点登记会话 cc / cx 读本机配置）
        self.app_defaults: dict[str, Callable[[], str]] = {}
        #: harness 由别处决定的应用：应用 id → 取值函数（别的设备的请求跟设备设置的 AI）
        self.app_harness: dict[str, Callable[[], str]] = {}
        self._lock = threading.Lock()
        self._versions: dict[str, tuple[float, str]] = {}
        self._logins: dict[str, tuple[float, bool]] = {}

    # ---------- 存储 ----------

    def _data(self) -> dict[str, Any]:
        data = _read(self.path, {})
        data = data if isinstance(data, dict) else {}
        data.setdefault("routes", {})
        data.setdefault("tries", {})
        data.setdefault("defaults", {})
        for old in data.pop("combos", []):  # 旧版逐条存的搭配并进格子
            data["defaults"].setdefault(old["harness"], old["model"])
            route = data["routes"].setdefault(old["model"], {"cells": {}})
            cell = route["cells"].setdefault(old["harness"], [])
            if old["resource"] not in cell:
                cell.append(old["resource"])
            if old.get("last_try"):
                data["tries"][f"{old['model']}|{old['harness']}|{old['resource']}"] = old["last_try"]
        for model, route in data["routes"].items():  # 上一版默认按模型记，改成按 harness 记
            old_default = route.pop("default", "")
            if old_default:
                data["defaults"].setdefault(old_default, model)
            for hid, cell in route.get("cells", {}).items():  # 旧版格子里的自带账号记作 account
                cell[:] = [account_id(hid) if rid == "account" else rid for rid in cell]
        for key in [k for k in data["tries"] if k.endswith("|account")]:
            hid = key.split("|")[1]
            data["tries"][key[:-len("account")] + account_id(hid)] = data["tries"].pop(key)
        return data

    def _save(self, data: dict[str, Any]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        _write_private(self.path, data)


    # ---------- 各维度 ----------

    def harnesses(self) -> list[dict[str, Any]]:
        rows = []
        for hid, spec in HARNESSES.items():
            if hid == API:
                rows.append({"id": hid, "label": spec["label"], "protocols": spec["protocols"], "account": None,
                             "installed": True, "path": "", "version": "", "group": "api"})
                continue
            path = self.platform.find_executable(spec["executable"]) or ""
            version = ""
            if path:
                cached = self._versions.get(path)
                if not cached or time.time() - cached[0] > 600:
                    cached = (time.time(), _version(path))
                    self._versions[path] = cached
                version = cached[1]
            account = None
            if path and spec.get("account"):
                login = self._logins.get(hid)
                if not login or time.time() - login[0] > 60:
                    login = (time.time(), account_logged_in(hid))
                    self._logins[hid] = login
                account = spec["account"] if login[1] else None
            rows.append({"id": hid, "label": spec["label"], "protocols": spec["protocols"], "account": account,
                         "installed": bool(path), "path": path, "version": version, "group": "agent"})
        return rows

    def resources(self) -> tuple[list[dict[str, Any]], str]:
        try:
            items, error = self._resources(), ""
        except Exception as exc:  # noqa: BLE001 — 资源宿主连不上时页面照常显示 harness 和本机规则
            items, error = [], f"取不到资源：{exc}"
        rows = []
        for item in items:
            pid, plabel, endpoints = _provider_of(item)
            if self.remote and urlparse(str(item.get("base_url") or "")).hostname in ("127.0.0.1", "localhost"):
                # 资源宿主本机上的服务（如它的 Ollama），别的设备连不到
                endpoints, plabel = {}, f"{plabel}（{(self.source_label or '资源宿主').split('@')[-1]}）"
            rows.append({"id": item["id"], "label": item.get("label") or item["id"], "provider": pid,
                         "provider_label": plabel, "protocols": [p for p in PROTOCOL_LABELS if p in endpoints],
                         "models": item.get("models") or [], "default_model": item.get("default_model") or "",
                         "key_hint": item.get("key_hint") or "", "base_url": item.get("base_url") or "",
                         "kind": item.get("kind") or "openai_compatible",
                         # 宿主停用的供应（如须用户同意才可用）：照常显示，但不取 Key、不同步模型
                         "disabled": bool(item.get("disabled")),
                         "disabled_reason": str(item.get("disabled_reason") or ""),
                         # 资源宿主定时采的余额（每天至少一次），没有就不显示：{text, observed_at(秒), url?, low?}
                         "balance": item.get("balance") or None})
        return self._place_accounts(rows, self._account_rows(rows)), error

    def _place_accounts(self, rows: list[dict[str, Any]], accounts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """账号行插到拖动时记下的位置（紧跟在哪个供应后面，空串为最前）；没记过或那个供应已不在就排最后。"""
        after = self._data().get("layout", {}).get("account_after") or {}
        out = list(rows)
        tail = []
        for account in accounts:
            anchor = after.get(account["id"])
            if anchor == "":
                out.insert(0, account)
            elif anchor and any(r["id"] == anchor for r in out):
                out.insert(next(i for i, r in enumerate(out) if r["id"] == anchor) + 1, account)
            else:
                tail.append(account)
        return [*out, *tail]

    def _account_rows(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """本机登录了的 harness 自带账号：供应表里的一行，没有 Key、不经资源宿主；
        模型取已知模型里合它通配的（各供应登记的，加上配过的模型行）。"""
        known = {m for r in rows for m in r["models"]} | {
            m for m in self._data()["routes"] if not m.startswith(FAMILY_PREFIX)}
        accounts = []
        for h in self.harnesses():
            if not h["account"]:
                continue
            models = sorted(m for m in known if self.account_serves(h, m))
            accounts.append({"id": account_id(h["id"]), "label": h["account"]["label"], "provider": ACCOUNT_PROVIDER,
                             "provider_label": "官方账号", "protocols": [], "models": models, "default_model": "",
                             "key_hint": "", "base_url": "", "kind": "account", "harness": h["id"],
                             "patterns": h["account"]["models"]})
        return accounts

    # ---------- 改供应：写到资源宿主（CodeYun），再取回 ----------

    CHANNEL_FIELDS = ("label", "base_url", "kind", "models", "default_model", "api_key", "disabled", "sibling")

    def save_channel(self, rid: str, fields: dict[str, Any]) -> dict[str, Any]:
        if not self._save_resource:
            raise LingnetError("资源宿主不支持修改供应")
        clean = {k: v for k, v in fields.items() if k in self.CHANNEL_FIELDS}
        if not clean.get("api_key"):
            clean.pop("api_key", None)
        if not rid and clean.get("sibling"):
            if not clean.get("api_key"):
                raise LingnetError("新 Key 要填 Key")
        elif not rid and not (clean.get("base_url") and clean.get("label")):
            raise LingnetError("新供应要填名称和地址")
        else:
            clean.pop("sibling", None)
        item = self._save_resource(rid, clean)
        if item is None:
            raise LingnetError("资源宿主不支持修改供应")
        return item

    def delete_channel(self, rid: str) -> None:
        if not self._delete_resource:
            raise LingnetError("资源宿主不支持修改供应")
        self._delete_resource(rid)

    def sync_models(self, only: str = "") -> list[dict[str, Any]]:
        """问每个供应自己的模型列表接口取全量，跟登记的不一样就写回资源宿主。返回每个供应的结果。"""
        results = []
        for item in self.resources()[0]:
            if only and item["id"] != only:
                continue
            row: dict[str, Any] = {"id": item["id"], "label": item["label"], "before": len(item["models"])}
            if not item["protocols"] or item.get("disabled"):  # 本机上的服务这里连不到；停用的不碰
                continue
            try:
                secret = self._secret(item["id"]) or {}
                _, _, endpoints = _provider_of({**item, **secret})
                models = list_models(endpoints, str(secret.get("api_key") or ""))
                row["after"] = len(models)
                if models and set(models) != set(item["models"]):
                    self.save_channel(item["id"], {"models": models})
                    row["saved"] = True
            except Exception as exc:  # noqa: BLE001 — 一个供应取不到不影响其他
                row["error"] = str(exc)[:200]
            results.append(row)
        return results

    def channel_key(self, rid: str) -> str:
        return str((self._secret(rid) or {}).get("api_key") or "")

    # ---------- 判定 ----------

    @staticmethod
    def check(resource: dict[str, Any], harness: dict[str, Any], model: str = "") -> dict[str, Any]:
        """一格的状态：ok 可用（protocol 走哪种协议）/ no-protocol 协议对不上 / other-harness 别的 harness 的自带账号。
        能不能真用由用户自己配、试跑确认。"""
        if resource.get("harness"):
            return {"status": "ok", "protocol": ""} if resource["harness"] == harness["id"] else {"status": "other-harness"}
        protocol = next((p for p in harness["protocols"] if p in resource["protocols"]), "")
        return {"status": "ok", "protocol": protocol} if protocol else {"status": "no-protocol"}

    @staticmethod
    def _fits(resource: dict[str, Any], harness: dict[str, Any]) -> bool:
        """自带账号只出现在自己 harness 那列。"""
        return resource.get("harness") in (None, harness["id"])

    @staticmethod
    def account_serves(harness: dict[str, Any], model: str) -> bool:
        account = harness.get("account") or {}
        return any(fnmatch.fnmatch(model, p) for p in account.get("models", []))

    def view(self) -> dict[str, Any]:
        """行是模型，列是 harness；每格是这个模型在这个 harness 下按顺序用的供应，options 是能放进这格的全部供应；
        @家族 那行是全族共用的格子，模型那格空着就沿用；defaults 是每个 harness 默认用的模型。"""
        harnesses = self.harnesses()
        resources, resource_error = self.resources()
        data = self._data()
        models = sorted({m for r in resources for m in r["models"]})
        rows = [m for m in data["routes"] if not m.startswith(FAMILY_PREFIX)]
        shown = self.shown_families(data)
        families = ({k[1:] for k in data["routes"] if k.startswith(FAMILY_PREFIX)} | {family_of(m) for m in rows}
                    | set(shown))
        options = {
            model: {h["id"]: [{"resource": r["id"], **self.check(r, h, model)}
                              for r in resources if model in r["models"] and self._fits(r, h)] for h in harnesses}
            for model in rows}
        for family in families:  # 家族行：族里任一模型能用的供应都可选
            members = [m for m in {*models, *rows} if family_of(m) == family]
            options[FAMILY_PREFIX + family] = {
                h["id"]: [{"resource": r["id"], **self.check(r, h)}
                          for r in resources if self._fits(r, h) and any(m in r["models"] for m in members)]
                for h in harnesses}
        served = {h["id"]: [m for m in sorted({*models, *rows}) if self._usable(data["routes"], m, h, resources)]
                  for h in harnesses}
        return {"harnesses": harnesses, "resources": resources, "models": models, "families": sorted(families), "apps": self.apps(harnesses, resources),
                "shown_families": shown, "all_families": sorted({family_of(m) for m in models} | families),
                "served": served, "routes": data["routes"], "defaults": data["defaults"], "options": options, "tries": data["tries"],
                "source": self.source_label, "cli": f"{sys.executable} -m lingnet --data-dir {self.dir}",
                "layout": {k: v for k, v in (data.get("layout") or {}).items() if k in self.LAYOUTS}, "editable": bool(self._save_resource), "errors": [resource_error] if resource_error else []}

    # ---------- 搭配 ----------

    def set_route(self, model: str, cells: dict[str, list[str]]) -> dict[str, Any]:
        """整行保存：这个模型在每个 harness 下的供应顺序，空列表就是不提供。"""
        model = model.strip()
        if not model:
            raise LingnetError("缺少模型")
        resources, error = self.resources()
        by_id = {r["id"]: r for r in resources}
        by_h = {h["id"]: h for h in self.harnesses()}
        family = model[len(FAMILY_PREFIX):] if model.startswith(FAMILY_PREFIX) else ""
        if family:  # 家族行：族里任一模型能用就行
            members = [m for m in {*(m for r in resources for m in r["models"]), *self._data()["routes"]}
                       if not m.startswith(FAMILY_PREFIX) and family_of(m) == family]
        clean: dict[str, list[str]] = {}
        for hid, ids in cells.items():
            if hid not in by_h:
                raise LingnetError(f"不认识的 harness {hid}")
            ids = list(dict.fromkeys(ids))
            for rid in ids:
                if rid not in by_id and is_account(rid):
                    raise LingnetError(f"本机 {rid[len(ACCOUNT_PREFIX):]} 没有登录官方账号")
                if rid not in by_id:
                    raise LingnetError(error or f"没有资源 {rid}")
                if not self._fits(by_id[rid], by_h[hid]):
                    raise LingnetError(f"{by_id[rid]['label']} 只能给 {by_h[by_id[rid]['harness']]['label']} 用")
                if family and not any(m in by_id[rid]["models"] for m in members):
                    raise LingnetError(f"{by_id[rid]['label']} 不提供 {family} 家族的模型")
                state = self.check(by_id[rid], by_h[hid], "" if family else model)
                if not family and is_account(rid) and model not in by_id[rid]["models"]:
                    raise LingnetError(f"{by_id[rid]['label']} 不提供 {model}")
                if state["status"] != "ok":
                    raise LingnetError(f"{by_h[hid]['label']} 不支持 {by_id[rid]['label']} 的协议")
            if ids:
                clean[hid] = ids
        route = {"cells": clean}
        with self._lock:
            data = self._data()
            data["routes"][model] = route
            self._fix_defaults(data)
            for hid in clean:  # 只配了家族行的列也给个默认：优先供应自己的默认模型
                if data["defaults"].get(hid):
                    continue
                picks = [m for r in resources for m in [r["default_model"], *r["models"]]
                         if m and self._usable(data["routes"], m, by_h[hid], resources)]
                if picks:
                    data["defaults"][hid] = sorted(picks, key=lambda m: claude_last(hid, m))[0]
            self._save(data)
        return route

    @staticmethod
    def _fix_defaults(data: dict[str, Any]) -> None:
        """默认模型那格被清空就换成这列里第一个配了供应的模型；一列只要有配了的格子就一定有默认。"""
        routes = data["routes"]
        harnesses = {h for route in routes.values() for h in route["cells"]} | set(data["defaults"])
        models = [m for m in routes if not m.startswith(FAMILY_PREFIX)]
        for hid in harnesses:
            current = data["defaults"].get(hid, "")
            if current and not current.startswith(FAMILY_PREFIX) and effective_cell(routes, current, hid)[0]:
                continue
            first = next((m for m in sorted(models, key=lambda m: claude_last(hid, m)) if effective_cell(routes, m, hid)[0]), "")
            if first:
                data["defaults"][hid] = first
            else:
                data["defaults"].pop(hid, None)

    def set_default(self, harness: str, model: str) -> None:
        with self._lock:
            data = self._data()
            if model.startswith(FAMILY_PREFIX) or not effective_cell(data["routes"], model, harness)[0]:
                raise LingnetError("这一格要先配供应才能设为默认")
            data["defaults"][harness] = model
            self._save(data)

    def delete_route(self, model: str) -> None:
        with self._lock:
            data = self._data()
            data["routes"].pop(model, None)
            self._fix_defaults(data)
            self._save(data)

    @staticmethod
    def shown_families(data: dict[str, Any]) -> list[str]:
        """勾选显示的家族：搭配表的家族行、供应表的家族列都只显示这些（配过的家族行照显示）。没勾过用常用家族。"""
        shown = data.get("shown_families")
        return list(COMMON_FAMILIES) if shown is None else list(shown)

    def set_shown_families(self, families: list[str]) -> None:
        with self._lock:
            data = self._data()
            data["shown_families"] = list(dict.fromkeys(str(f) for f in families if str(f).strip()))
            self._save(data)

    # ---------- 应用：本机各个用 AI 的地方，顺序 harness → 家族 → 模型 → 供应，每级留空取默认 ----------

    def _family_models(self, family: str, harness: dict[str, Any], data: dict[str, Any],
                       resources: list[dict[str, Any]]) -> list[str]:
        """这个家族在这个 harness 下能用的模型：默认模型排第一，其余按名字。"""
        names = sorted({m for r in resources for m in r["models"]} | {m for m in data["routes"] if not m.startswith(FAMILY_PREFIX)})
        usable = [m for m in names if family_of(m) == family and self._usable(data["routes"], m, harness, resources)]
        default = data["defaults"].get(harness["id"], "")
        return sorted(usable, key=lambda m: m != default)

    def apps(self, harnesses: list[dict[str, Any]] | None = None,
             resources: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        """每个应用：设置（chosen，留空的取默认）、实际生效的 harness/家族/模型/供应，以及每级的可选项。"""
        data = self._data()
        harnesses = {h["id"]: h for h in (harnesses if harnesses is not None else self.harnesses())}
        resources = resources if resources is not None else self.resources()[0]
        rows = []
        for app in APPS:
            chosen = {k: v for k, v in (data.get("apps", {}).get(app["id"]) or {}).items() if v}
            row = {**app, "chosen": chosen, "options": {}}
            fixed = self.app_harness.get(app["id"], lambda: "")()
            if fixed:  # harness 由别处定（如设备设置），这里不能改
                chosen.pop("harness", None)
                row["harness"] = fixed
            hid = chosen.get("harness") or row["harness"]
            harness = harnesses.get(hid)
            row["options"]["harness"] = [fixed] if fixed else [h for h in app["harnesses"] if h in harnesses]
            row["harness"] = hid
            if not harness:
                rows.append(row | {"family": "", "model": "", "resource": "", "error": f"本机没有 {hid}"})
                continue
            usable = self._usable_models(harness, data, resources)
            families = sorted({family_of(m) for m in usable})
            own = self.app_defaults.get(app["id"], lambda: "")() if hid == row["harness"] else ""
            default_model = own or data["defaults"].get(hid, "")
            family = (family_of(chosen["model"]) if chosen.get("model") else chosen.get("family")) \
                or (family_of(default_model) if default_model else (families[0] if families else ""))
            models = self._family_models(family, harness, data, resources)
            if own and family_of(own) == family and own not in models:
                models.insert(0, own)
            elif own in models:
                models.insert(0, models.pop(models.index(own)))
            model = chosen.get("model") or (models[0] if models else "")
            # 页面上家族不单列：模型下拉列全部能用的模型（按家族分组），选了模型家族随之定
            row["options"]["models"] = sorted({*usable, *([own] if own else [])})
            cell = self._usable(data["routes"], model, harness, resources) if model else []
            resource = chosen.get("resource") if chosen.get("resource") in cell else (cell[0] if cell else "")
            row["default_model"] = own
            row["options"] |= {"family": families, "model": models, "resource": cell}
            row |= {"family": family, "model": model, "resource": resource,
                    "error": "" if resource else f"{family or '没选家族'}{(' · ' + model) if model else ''} 在 {harness['label']} 下没配供应"}
            rows.append(row)
        return rows + self._host_app_rows(data, harnesses, resources)

    def host_apps(self) -> list[dict[str, Any]]:
        try:
            return (self._host_apps() if self._host_apps else None) or []
        except Exception:  # noqa: BLE001 — 宿主业务取不到时只少这几行
            return []

    def _host_app_rows(self, data: dict[str, Any], harnesses: dict[str, dict[str, Any]],
                       resources: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """宿主业务：现值以宿主为准；API 的模型、供应可选项按搭配表 API 那列（加上现值）。
        harness 不是 API 时用本机 harness 自己的配置（local），不再选模型和供应。"""
        rows = []
        for app in self.host_apps():
            hid, model, resource = app.get("harness") or API, app.get("model") or "", app.get("resource") or ""
            row = {"id": app["id"], "label": app.get("label") or app["id"], "group": app.get("group") or "",
                   "note": app.get("note") or "", "host": True, "harness": hid, "family": family_of(model) if model else "",
                   "model": model, "resource": resource, "local": hid != API, "error": "",
                   "chosen": {"harness": hid, "model": model, "resource": resource} if app.get("custom") else {},
                   "options": {"harness": [h for h in app.get("harnesses") or [hid] if h in harnesses]}}
            if hid == API:
                api = harnesses[API]
                models = sorted({*self._usable_models(api, data, resources), *([model] if model else [])})
                cell = self._usable(data["routes"], model, api, resources) if model else []
                row["options"] |= {"models": models, "model": models,
                                   "resource": list(dict.fromkeys([*cell, *([resource] if resource else [])]))}
                if not resource:
                    row["error"] = f"{model or '没选模型'} 在 API 下没配供应"
            rows.append(row)
        return rows

    def _set_host_app(self, app: dict[str, Any], chosen: dict[str, str]) -> None:
        """补全再交宿主：选 API 没给模型取 API 列默认模型（或第一个能用的），没给供应取那格排第一的。"""
        if not self._save_host_app:
            raise LingnetError("宿主不支持改业务设置")
        if not chosen:
            return self._save_host_app(app["id"], {})
        hid = chosen.get("harness") or app.get("harness") or API
        if hid not in (app.get("harnesses") or [hid]):
            raise LingnetError(f"{app.get('label')} 不能用 {hid}")
        if hid != API:
            return self._save_host_app(app["id"], {"harness": hid, "model": chosen.get("model") or "", "resource": ""})
        data, resources = self._data(), self.resources()[0]
        api = next(h for h in self.harnesses() if h["id"] == API)
        usable = self._usable_models(api, data, resources)
        model = chosen.get("model") or (app.get("model") if app.get("harness") == API else "") \
            or (data["defaults"].get(API) if data["defaults"].get(API) in usable else "") or (sorted(usable)[0] if usable else "")
        if not model:
            raise LingnetError("搭配表 API 那列还没配模型")
        cell = self._usable(data["routes"], model, api, resources)
        resource = chosen.get("resource") or ""
        if resource not in cell:
            resource = cell[0] if cell else resource
        if not resource:
            raise LingnetError(f"{model} 在 API 下没配供应")
        self._save_host_app(app["id"], {"harness": API, "model": model, "resource": resource})

    def _usable_models(self, harness: dict[str, Any], data: dict[str, Any], resources: list[dict[str, Any]]) -> list[str]:
        names = {m for r in resources for m in r["models"]} | {m for m in data["routes"] if not m.startswith(FAMILY_PREFIX)}
        return [m for m in names if self._usable(data["routes"], m, harness, resources)]

    def set_app(self, app_id: str, chosen: dict[str, str]) -> None:
        """改一个应用的设置。改上一级时，下面几级若不再适用由调用方清空（页面按 harness → 家族 → 模型 → 供应 逐级清）。"""
        if not any(a["id"] == app_id for a in APPS):
            host_app = next((a for a in self.host_apps() if a["id"] == app_id), None)
            if not host_app:
                raise LookupError(f"没有应用 {app_id}")
            return self._set_host_app(host_app, chosen)
        with self._lock:
            data = self._data()
            clean = {k: str(chosen.get(k) or "") for k in ("harness", "family", "model", "resource") if chosen.get(k)}
            apps = data.setdefault("apps", {})
            if clean:
                apps[app_id] = clean
            else:
                apps.pop(app_id, None)
            self._save(data)

    def app(self, app_id: str) -> dict[str, Any]:
        row = next((r for r in self.apps() if r["id"] == app_id), None)
        if not row:
            raise LookupError(f"没有应用 {app_id}")
        return row

    def launch_app(self, app_id: str, args: list[str] | None = None) -> tuple[list[str], dict[str, str], str, str]:
        """按应用的设置启动，返回 (命令, 环境, 供应, 模型)。"""
        row = self.app(app_id)
        if row["error"]:
            raise LingnetError(f"{row['label']}：{row['error']}")
        command, env, rid = self.launch(row["model"], row["harness"], row["resource"], args)
        return command, env, rid, row["model"]

    LAYOUTS = ("rows", "harnesses", "families")

    def reorder_channels(self, ids: list[str]) -> None:
        """供应的顺序以资源宿主为准（CodeYun「AI 配置」页左栏）：拖动后写回宿主；自带账号的位置记在本机。"""
        # 自带账号是本机登录的，不在资源宿主里：位置记在本机，按「紧跟在哪个供应后面」存
        after, previous = {}, ""
        for rid in ids:
            if rid.startswith(ACCOUNT_PREFIX):
                after[rid] = previous
            else:
                previous = rid
        if after:
            with self._lock:
                data = self._data()
                data.setdefault("layout", {})["account_after"] = after
                self._save(data)
        resources = [i for i in ids if not i.startswith(ACCOUNT_PREFIX)]
        if not self._reorder:
            if after:
                return
            raise LingnetError("资源宿主不支持调整顺序")
        self._reorder(resources)

    def set_layout(self, name: str, order: list[str]) -> None:
        """页面上拖出来的本机行列顺序：rows 家族行、harnesses 列、families 供应表的家族列。供应的顺序见 reorder_channels。"""
        if name not in self.LAYOUTS:
            raise LookupError(f"没有 {name} 这种排序")
        with self._lock:
            data = self._data()
            data.setdefault("layout", {})[name] = [str(x) for x in order]
            self._save(data)

    def pick(self, model: str = "", harness: str = "", resource: str = "") -> tuple[str, str, str]:
        """按格子取 (模型, harness, 供应)：不指定模型用这个 harness 的默认模型；不指定 harness 用把这个模型设为默认的、
        否则第一个配了供应的 harness；不指定供应用格子里排第一的。"""
        data = self._data()
        if not model:
            model = data["defaults"].get(harness, "")
            if not model:
                raise LookupError(f"{harness or '没指定 harness'}，也没有默认模型")
        routes = data["routes"]
        if model.startswith(FAMILY_PREFIX):
            raise LookupError("要指定具体模型，不能只给家族")
        hids = list(dict.fromkeys([*routes.get(model, {}).get("cells", {}), *routes.get(family_key(model), {}).get("cells", {})]))
        if not hids:
            raise LookupError(f"没配过模型 {model}，它的家族也没配")
        if not harness:
            harness = next((h for h, m in data["defaults"].items() if m == model), "") or hids[0]
        harness_row = next((h for h in self.harnesses() if h["id"] == harness), {"id": harness})
        cell = self._usable(routes, model, harness_row, self.resources()[0])
        if not cell:
            raise LookupError(f"{model} 在 {harness or '默认 harness'} 下没配资源")
        if resource and resource not in cell:
            raise LookupError(f"{resource} 不在 {model} + {harness} 这格里")
        return model, harness, resource or cell[0]

    def _usable(self, routes: dict[str, Any], model: str, harness: dict[str, Any],
                resources: list[dict[str, Any]]) -> list[str]:
        """这格实际能用的供应：自己配的照用；沿用家族的只留提供这个模型的。"""
        cell, inherited = effective_cell(routes, model, harness["id"])
        accounts = {r["id"] for r in resources if r.get("harness") == harness["id"] and model in r["models"]}
        if not inherited:  # 自己配的照用，只是账号退出登录后不再用它
            return [c for c in cell if not is_account(c) or c in accounts]
        served = {r["id"] for r in resources if model in r["models"] and self._fits(r, harness)}
        return [c for c in cell if c in served]

    def _try_api(self, model: str, rid: str, prompt: str, timeout: int) -> dict[str, Any]:
        _, env, _ = self.launch(model, API, rid)
        key = env["LINGNET_COMBO_API_KEY"]
        started = time.time()
        try:
            output = _api_request(env["LINGNET_COMBO_PROTOCOL"], env["LINGNET_COMBO_BASE_URL"], key, model, prompt, timeout)
            ok, detail = "OK" in output.upper(), output.strip()[-300:]
        except Exception as exc:  # noqa: BLE001 — HTTP 错误、超时、格式不符都算这格不能用
            body = exc.read().decode(errors="replace")[:400] if hasattr(exc, "read") else ""
            ok, detail = False, f"{exc} {body}".strip().replace(key, "***")
        result = {"ok": ok, "detail": detail, "seconds": round(time.time() - started, 1), "at": time.time()}
        self._record_try(f"{model}|{API}|{rid}", result)
        return result

    def _record_try(self, key: str, result: dict[str, Any]) -> None:
        with self._lock:
            data = self._data()
            data["tries"][key] = result
            self._save(data)

    # ---------- 启动 ----------

    def home(self, harness: str, model: str) -> Path:
        return self.dir / "combos" / harness / re.sub(r"[^\w.\-]+", "_", model)

    def launch(self, model: str = "", harness: str = "", resource: str = "",
               args: list[str] | None = None) -> tuple[list[str], dict[str, str], str]:
        """按格子生成启动方式，返回 (命令, 环境, 用的供应)。环境里有 Key，调用方只交给子进程，不打印。"""
        model, hid, rid = self.pick(model, harness, resource)
        harness = next((h for h in self.harnesses() if h["id"] == hid), None)
        if not harness:
            raise LingnetError(f"不认识的 harness {hid}")
        if not harness["installed"]:
            raise LingnetError(f"本机没装 {harness['label']}")
        if is_account(rid):
            if rid != account_id(hid) or not harness["account"]:
                raise LingnetError(f"本机 {harness['label']} 没有登录官方账号")
            # 自带账号：就用日常配置目录里的官方登录，只指定模型
            flag = {"claude-code": ["--model", model], "codex": ["-c", f"model={json.dumps(model)}"]}.get(hid, [])
            return [harness["path"], *flag, *(args or [])], dict(os.environ), rid
        resource, protocol, base, key = self._endpoint(rid, harness, model)
        if hid == API:
            env = dict(os.environ) | {"LINGNET_COMBO_PROTOCOL": protocol, "LINGNET_COMBO_BASE_URL": base,
                                      "LINGNET_COMBO_API_KEY": key, "LINGNET_COMBO_MODEL": model}
            return list(args or []), env, rid
        home = self.home(hid, model)
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
        env = {k: v for k, v in os.environ.items() if not k.startswith(
            ("ANTHROPIC_", "OPENAI_", "CODEX_", "CLAUDE_", "GEMINI_", "GOOGLE_", "OPENCODE_", "DEEPSEEK_", "DSH_"))}
        command = [harness["path"], *(args or [])]
        if harness["id"] == "claude-code":
            env |= {"CLAUDE_CONFIG_DIR": str(home / "claude"), "ANTHROPIC_BASE_URL": base,
                    "ANTHROPIC_AUTH_TOKEN": key, "ANTHROPIC_MODEL": model, "ANTHROPIC_SMALL_FAST_MODEL": model,
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
            if resource["provider"] == "opencode-go":
                env["ANTHROPIC_CUSTOM_HEADERS"] = f"x-opencode-session: {uuid.uuid4()}"
        elif harness["id"] == "codex":
            codex_home = home / "codex"
            codex_home.mkdir(exist_ok=True, mode=0o700)
            (codex_home / "config.toml").write_text(
                f'model_provider = "combo"\nmodel = {json.dumps(model)}\n\n[model_providers.combo]\n'
                f'name = {json.dumps(resource["label"])}\nbase_url = {json.dumps(base)}\n'
                'env_key = "LINGNET_COMBO_API_KEY"\nwire_api = "responses"\n', encoding="utf-8")
            env |= {"CODEX_HOME": str(codex_home), "LINGNET_COMBO_API_KEY": key}
        elif harness["id"] == "opencode":
            npm = {"anthropic": "@ai-sdk/anthropic", "openai": "@ai-sdk/openai-compatible", "gemini": "@ai-sdk/google"}
            config = {"$schema": "https://opencode.ai/config.json", "model": f"combo/{model}",
                      "provider": {"combo": {"npm": npm[protocol], "name": resource["label"],
                                             "options": {"baseURL": base, "apiKey": "{env:LINGNET_COMBO_API_KEY}"},
                                             "models": {model: {}}}}}
            (home / "opencode.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
            env |= {"OPENCODE_CONFIG": str(home / "opencode.json"), "XDG_DATA_HOME": str(home / "data"),
                    "XDG_CONFIG_HOME": str(home / "config"), "LINGNET_COMBO_API_KEY": key}
        elif harness["id"] == "dsh":
            # DeepSeek Harness：独立 DSH_HOME，settings.yaml 指定默认模型；原生适配器走 OpenAI 兼容接口
            dsh_home = home / "dsh"
            dsh_home.mkdir(exist_ok=True, mode=0o700)
            (dsh_home / "settings.yaml").write_text(
                f"agent-default-model:\n  provider: deepseek-official\n  model: {json.dumps(model)}\n"
                f"llm-deepseek:\n  models:\n    - id: {json.dumps(model)}\n", encoding="utf-8")
            env |= {"DSH_HOME": str(dsh_home), "DEEPSEEK_API_KEY": key, "DEEPSEEK_BASE_URL": base,
                    "DSH_TELEMETRY_DISABLED": "1"}
        return command, env, rid

    def _endpoint(self, rid: str, harness: dict[str, Any], model: str) -> tuple[dict[str, Any], str, str, str]:
        """供应 rid 给这个 harness 用：(供应, 协议, 地址, Key)。Key 只交给子进程，不打印。"""
        resources, error = self.resources()
        resource = next((r for r in resources if r["id"] == rid), None)
        if not resource:
            raise LingnetError(error or f"资源 {rid} 已不存在")
        state = self.check(resource, harness, model)
        if state["status"] != "ok":
            raise LingnetError("这一格的协议对不上")
        protocol = state["protocol"]
        secret = self._secret(resource["id"])
        key = secret.get("api_key") or ""
        if not key:
            raise LingnetError(f"资源 {resource['id']} 没有 Key")
        _, _, endpoints = _provider_of(secret)
        return resource, protocol, endpoints.get(protocol, ""), key

    def session_options(self, hid: str) -> list[dict[str, Any]]:
        """会话输入框的选项：供应 → 家族 → 模型。只列搭配表里这个 harness 那格配了这个供应的模型，
        顺序同供应表；harness 自带账号即使没配模型也列出（只能用「默认」，即账号自己配的模型）。"""
        harness = next((h for h in self.harnesses() if h["id"] == hid), None)
        if not harness:
            return []
        data = self._data()
        resources = self.resources()[0]
        tree: dict[str, dict[str, list[str]]] = {}
        for model in sorted(self._usable_models(harness, data, resources)):
            for rid in self._usable(data["routes"], model, harness, resources):
                tree.setdefault(rid, {}).setdefault(family_of(model), []).append(model)
        rows = []
        for r in resources:
            account = is_account(r["id"])
            if r["id"] not in tree and not (account and r.get("harness") == hid):
                continue
            families = tree.get(r["id"], {})
            rows.append({"resource": r["id"], "label": r["label"], "account": account,
                         "families": [{"family": f, "models": families[f]} for f in sorted(families)]})
        return rows

    def session_channel(self, app_id: str, model: str = "", harness: str = "",
                        resource: str = "") -> dict[str, Any] | None:
        """沿用日常配置目录的会话（灵网会话 cc / cx、旁问）只换渠道。resource 是会话里显式选的供应
        （账号可以不指定模型，用账号自己配的）；没选就用搭配表里这个模型那格排第一的。
        model 为空取这个 harness 自己的默认模型，再不行取搭配表的「默认模型」。account 为真表示走 harness 自带登录。
        取不到供应时返回 None，由调用方照 harness 自己的配置跑。"""
        hid = harness or SESSION_APPS.get(app_id, "")
        if not hid:
            try:
                row = self.app(app_id)
            except Exception:  # noqa: BLE001 — 资源宿主连不上等，照 harness 自己的配置跑
                return None
            hid = row["harness"]
            if not resource and not model:
                model, resource = row["model"], row["resource"]
        if resource:
            return self._channel(hid, model, resource)
        model = model or self._session_model(app_id, hid)
        rid = self._first_resource(model, hid)
        return self._channel(hid, model, rid) if rid else None

    def api_channel(self, app_id: str, model: str = "") -> dict[str, Any] | None:
        """会话只能走 API 渠道时（例如 Codex 用 AI 搭配渠道开的会话，不许中途换成自带账号）：
        这个模型那格里排第一个不是自带账号的供应；model 为空用会话默认模型。没有返回 None。"""
        hid = SESSION_APPS.get(app_id, "")
        model = model or self._session_model(app_id, hid)
        if not hid or not model:
            return None
        try:
            self.pick(model, hid)  # 校验这格配过
            routes = self._data()["routes"]
            harness_row = next((h for h in self.harnesses() if h["id"] == hid), {"id": hid})
            cell = self._usable(routes, model, harness_row, self.resources()[0])
        except LookupError:
            return None
        rid = next((r for r in cell if not is_account(r)), "")
        return self._channel(hid, model, rid) if rid else None

    def _session_model(self, app_id: str, hid: str) -> str:
        own = self.app_defaults.get(app_id, lambda: "")()
        return own or self._data()["defaults"].get(hid, "")

    def _first_resource(self, model: str, hid: str) -> str:
        if not model:
            return ""
        try:
            return self.pick(model, hid)[2]
        except LookupError:
            return ""

    def auto_resources(self, app_id: str, models: list[str]) -> dict[str, str]:
        """会话输入框显示用：这些模型没显式选供应时各会走哪个供应（空串即 harness 自己的配置）。"""
        hid = SESSION_APPS.get(app_id, "")
        return {m: self._first_resource(m or self._session_model(app_id, hid), hid) for m in models} if hid else {}

    def _channel(self, hid: str, model: str, rid: str) -> dict[str, Any]:
        if is_account(rid):
            channel = {"model": model, "resource": rid, "account": True}
        else:
            harness_row = next(h for h in self.harnesses() if h["id"] == hid)
            resource, protocol, base, key = self._endpoint(rid, harness_row, model)
            channel = {"model": model, "resource": rid, "account": False, "label": resource["label"],
                       "provider": resource["provider"], "protocol": protocol, "base_url": base, "key": key}
        if hid == "claude-code":
            channel["settings"] = str(self.claude_settings(channel))
        return channel

    def claude_settings(self, channel: dict[str, Any]) -> Path:
        """沿用日常 ~/.claude 的 Claude Code 会话换渠道：写一份只含 env 的设置文件交给 --settings，
        它比用户设置优先，日常配置（钩子、技能、记忆）照用。自带账号就把日常配置里的接口地址和令牌清空。"""
        if channel["account"]:
            env = {"ANTHROPIC_BASE_URL": "", "ANTHROPIC_AUTH_TOKEN": "", "ANTHROPIC_API_KEY": ""}
        else:
            env = {"ANTHROPIC_BASE_URL": channel["base_url"], "ANTHROPIC_AUTH_TOKEN": channel["key"]}
            if channel["provider"] == "opencode-go":
                env["ANTHROPIC_CUSTOM_HEADERS"] = f"x-opencode-session: {uuid.uuid4()}"
        path = self.dir / "combos" / "sessions" / (re.sub(r"[^\w.\-]+", "_", channel["resource"]) + ".json")
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        _write_private(path, {"env": env})
        return path

    def try_combo(self, model: str = "", harness: str = "", resource: str = "", timeout: int = 180) -> dict[str, Any]:
        """真跑一句话：确认这一格不只是协议对得上，而是 harness 真能用这个供应答话。"""
        model, hid, rid = self.pick(model, harness, resource)
        prompt = "只回复两个字母：OK"
        if hid == API:
            return self._try_api(model, rid, prompt, timeout)
        flags = {"claude-code": ["-p", prompt, "--max-turns", "1"],
                 "codex": ["exec", "--skip-git-repo-check", "--sandbox", "read-only", prompt],
                 "opencode": ["run", prompt], "dsh": ["--profile", "headless", prompt]}[hid]
        command, env, _ = self.launch(model, hid, rid, flags)
        home = self.home(hid, model)
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
        started = time.time()
        try:
            done = subprocess.run(command, env=env, capture_output=True, text=True, timeout=timeout,
                                  cwd=str(home), stdin=subprocess.DEVNULL)
            output = (done.stdout or "").strip()
            ok = done.returncode == 0 and "OK" in output.upper()
            detail = output[-300:] if ok else ((done.stderr or "").strip() or output)[-600:]
        except subprocess.TimeoutExpired:
            ok, detail = False, f"{timeout} 秒没有答完"
        key = self._secret(rid).get("api_key") or "" if not is_account(rid) else ""
        if key:
            detail = detail.replace(key, "***")
        result = {"ok": ok, "detail": detail, "seconds": round(time.time() - started, 1), "at": time.time()}
        self._record_try(f"{model}|{hid}|{rid}", result)
        return result


def list_models(endpoints: dict[str, str], key: str, timeout: int = 30) -> list[str]:
    """按供应支持的协议取模型列表（优先 OpenAI 兼容的 /models）。"""
    import urllib.request

    def get(url: str, headers: dict[str, str]) -> dict[str, Any]:
        request = urllib.request.Request(url, headers={"user-agent": "lingnet/0.1", "accept": "application/json", **headers})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read())

    if "openai" in endpoints:
        data = get(f"{endpoints['openai']}/models", {"authorization": f"Bearer {key}"} if key else {})
        items = data.get("data") if isinstance(data, dict) else data
        names = [str(m.get("id") or m.get("name") or "") for m in items or [] if isinstance(m, dict)]
        if not names and isinstance(data, dict) and data.get("models"):  # Ollama 原生格式
            names = [str(m.get("name") or "") for m in data["models"]]
    elif "anthropic" in endpoints:
        data = get(f"{endpoints['anthropic']}/v1/models?limit=1000", {"x-api-key": key, "anthropic-version": "2023-06-01"})
        names = [str(m.get("id") or "") for m in data.get("data") or []]
    elif "gemini" in endpoints:
        data = get(f"{endpoints['gemini']}/v1beta/models?pageSize=1000", {"x-goog-api-key": key})
        names = [str(m.get("name") or "").removeprefix("models/") for m in data.get("models") or []]
    else:
        raise LingnetError("不知道这个供应怎么取模型列表")
    return sorted({n for n in names if n})


def _api_request(protocol: str, base: str, key: str, model: str, prompt: str, timeout: int) -> str:
    """按协议发一句话，返回回答文本。"""
    import urllib.request

    if protocol == "anthropic":
        url, headers = f"{base}/v1/messages", {"x-api-key": key, "authorization": f"Bearer {key}",
                                                "anthropic-version": "2023-06-01"}
        body = {"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": prompt}]}
    elif protocol == "gemini":
        url, headers = f"{base}/v1beta/models/{model}:generateContent", {"x-goog-api-key": key}
        body = {"contents": [{"parts": [{"text": prompt}]}]}
    else:
        url, headers = f"{base}/chat/completions", {"authorization": f"Bearer {key}"}
        body = {"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": prompt}]}
    request = urllib.request.Request(url, json.dumps(body).encode(), {"content-type": "application/json", **headers})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.loads(response.read())
    if protocol == "anthropic":
        return "".join(b.get("text", "") for b in data.get("content", []))
    if protocol == "gemini":
        return "".join(p.get("text", "") for c in data.get("candidates") or [] for p in (c.get("content") or {}).get("parts", []))
    choices = data.get("choices") or [{}]
    return (choices[0].get("message") or {}).get("content") or ""


def for_node(directory: Path, platform: Platform, host: Any, config_store: Any) -> Combos:
    """资源从哪来：本宿主自己管资源（CodeYun）就用本机的；否则找提供资源的对端（node.json 的 resource_peer，缺省取第一个）。"""
    if host.list_resources() is not None:
        return Combos(directory, platform, resources=host.list_resources,
                      secret=lambda rid: host.get_resource(rid) or {}, source_label=host.name,
                      save=host.save_resource, delete=host.delete_resource, reorder=host.reorder_resources,
                      host_apps=host.list_apps, save_host_app=host.save_app)
    from lingnet.peers import PeerClient

    cache: dict[str, Any] = {}

    def client() -> tuple[PeerClient, str]:
        wanted = config_store.local_setting("resource_peer") or ""
        peers = config_store.peers()
        peer = config_store.peer(wanted) if wanted else (peers[0] if peers else None)
        if not peer:
            raise LingnetError("没有连上提供资源的设备")
        return PeerClient(peer["url"], peer["token"], retry_seconds=0), peer.get("name") or peer["id"]

    def resources() -> list[dict[str, Any]]:
        if cache.get("at", 0) > time.time() - 60:
            return cache["items"]
        peer, name = client()
        cache.update(items=peer.list_resources(), at=time.time(), name=name)
        return cache["items"]

    def save(rid: str, fields: dict[str, Any]) -> dict[str, Any]:
        cache.clear()  # 改完立即重新取回，页面显示宿主上的最新内容
        return client()[0].save_resource(rid, fields)

    def delete(rid: str) -> None:
        cache.clear()
        client()[0].delete_resource(rid)

    def reorder(ids: list[str]) -> None:
        cache.clear()
        client()[0].reorder_resources(ids)

    combos = Combos(directory, platform, resources=resources, secret=lambda rid: client()[0].get_resource(rid),
                    remote=True, save=save, delete=delete, reorder=reorder)
    try:
        combos.source_label = client()[1]
    except LingnetError:
        pass
    return combos
