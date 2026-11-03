"""AI 搭配：harness（本机装的 Claude Code、Codex……）× API 资源（各供应商的 Key）× 模型，按黑名单禁掉不能用的组合。

四个维度各管各的：
- 供应商、API 资源：全网共用，在资源宿主（CodeYun 的 AI 配置）统一管理，本机只读元数据，Key 只在启动那一刻取。
- harness：每台设备自己装的不一样，本机探测。
- 黑名单：资源宿主上的那份全网共用，各设备另可加本机的。规则里留空的字段匹配任意值。
- 搭配：本机保存的“harness + 资源 + 模型”，启动时生成独立配置目录，不碰日常 ~/.claude、~/.codex，
  所以官方 GUI 照常用自己的登录，两边可以同时跑。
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
HARNESSES: dict[str, dict[str, Any]] = {
    "claude-code": {"label": "Claude Code", "executable": "claude", "protocols": ["anthropic"]},
    "codex": {"label": "Codex", "executable": "codex", "protocols": ["openai"]},
    "opencode": {"label": "OpenCode", "executable": "opencode", "protocols": ["anthropic", "openai", "gemini"]},
    "gemini-cli": {"label": "Gemini CLI", "executable": "gemini", "protocols": ["gemini"]},
}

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


def _version(executable: str) -> str:
    try:
        out = subprocess.run([executable, "--version"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    match = re.search(r"\d+\.\d+[\w.\-]*", out or "")
    return match.group(0) if match else ""


def rule_matches(rule: dict[str, Any], provider: str, resource: str, harness: str, model: str = "") -> bool:
    return all([
        not rule.get("provider") or rule["provider"] == provider,
        not rule.get("resource") or rule["resource"] == resource,
        not rule.get("harness") or rule["harness"] == harness,
        not rule.get("model") or not model or fnmatch.fnmatch(model, rule["model"]),
    ])


class Combos:
    """resources：返回资源元数据列表（不含 Key）；secret：按资源 id 取含 api_key 的完整条目；
    shared_rules：资源宿主上那份黑名单（本机就是资源宿主时为 None，本机规则即全网规则）。"""

    def __init__(self, directory: Path, platform: Platform, *, resources: Callable[[], list[dict[str, Any]]],
                 secret: Callable[[str], dict[str, Any]], shared_rules: Callable[[], list[dict[str, Any]]] | None,
                 source_label: str = ""):
        self.dir = Path(directory).resolve()
        self.path = self.dir / "combos.json"
        self.platform = platform
        self._resources, self._secret, self._shared = resources, secret, shared_rules
        self.source_label = source_label
        self._lock = threading.Lock()
        self._versions: dict[str, tuple[float, str]] = {}

    # ---------- 存储 ----------

    def _data(self) -> dict[str, Any]:
        data = _read(self.path, {})
        data = data if isinstance(data, dict) else {}
        data.setdefault("rules", [])
        data.setdefault("combos", [])
        return data

    def _save(self, data: dict[str, Any]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        _write_private(self.path, data)

    def local_rules(self) -> list[dict[str, Any]]:
        return self._data()["rules"]

    # ---------- 各维度 ----------

    def harnesses(self) -> list[dict[str, Any]]:
        rows = []
        for hid, spec in HARNESSES.items():
            path = self.platform.find_executable(spec["executable"]) or ""
            version = ""
            if path:
                cached = self._versions.get(path)
                if not cached or time.time() - cached[0] > 600:
                    cached = (time.time(), _version(path))
                    self._versions[path] = cached
                version = cached[1]
            rows.append({"id": hid, "label": spec["label"], "protocols": spec["protocols"],
                         "installed": bool(path), "path": path, "version": version})
        return rows

    def resources(self) -> tuple[list[dict[str, Any]], str]:
        try:
            items = self._resources()
        except Exception as exc:  # noqa: BLE001 — 资源宿主连不上时页面照常显示 harness 和本机规则
            return [], f"取不到资源：{exc}"
        rows = []
        for item in items:
            pid, plabel, endpoints = _provider_of(item)
            if self._shared is not None and urlparse(str(item.get("base_url") or "")).hostname in ("127.0.0.1", "localhost"):
                # 资源宿主本机上的服务（如它的 Ollama），别的设备连不到
                endpoints, plabel = {}, f"{plabel}（仅 {self.source_label or '资源宿主'} 本机）"
            rows.append({"id": item["id"], "label": item.get("label") or item["id"], "provider": pid,
                         "provider_label": plabel, "protocols": [p for p in PROTOCOL_LABELS if p in endpoints],
                         "models": item.get("models") or [], "default_model": item.get("default_model") or "",
                         "key_hint": item.get("key_hint") or ""})
        return rows, ""

    def rules(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
        """（全网规则, 本机规则, 错误）。本机就是资源宿主时，本机规则就是全网规则。"""
        local = self.local_rules()
        if self._shared is None:
            return local, [], ""
        try:
            return self._shared(), local, ""
        except Exception as exc:  # noqa: BLE001
            return [], local, f"取不到全网黑名单：{exc}"

    # ---------- 判定 ----------

    def check(self, resource: dict[str, Any], harness: dict[str, Any], model: str = "",
              rules: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        """一格的状态：ok 可用（protocol 走哪种协议）/ blocked 黑名单 / no-protocol 协议对不上。"""
        if rules is None:
            shared, local, _ = self.rules()
            rules = [*shared, *local]
        hit = next((r for r in rules if rule_matches(r, resource["provider"], resource["id"], harness["id"], model)), None)
        if hit:
            return {"status": "blocked", "rule": hit}
        protocol = next((p for p in harness["protocols"] if p in resource["protocols"]), "")
        return {"status": "ok", "protocol": protocol} if protocol else {"status": "no-protocol"}

    def view(self) -> dict[str, Any]:
        harnesses = self.harnesses()
        resources, resource_error = self.resources()
        shared, local, rule_error = self.rules()
        everything = [*shared, *local]
        cells = {f"{r['id']}|{h['id']}": self.check(r, h, rules=everything) for r in resources for h in harnesses}
        combos = []
        by_id = {r["id"]: r for r in resources}
        by_h = {h["id"]: h for h in harnesses}
        for combo in self._data()["combos"]:
            resource, harness = by_id.get(combo["resource"]), by_h.get(combo["harness"])
            state = self.check(resource, harness, combo.get("model", ""), everything) if resource and harness else \
                {"status": "missing"}
            combos.append({**combo, **{"check": state}})
        return {"harnesses": harnesses, "resources": resources, "cells": cells,
                "rules": {"shared": shared, "local": local, "local_is_shared": self._shared is None},
                "combos": combos, "source": self.source_label,
                "cli": f"{sys.executable} -m lingnet --data-dir {self.dir}", "errors": [e for e in (resource_error, rule_error) if e]}

    # ---------- 黑名单 ----------

    def add_rule(self, provider: str = "", resource: str = "", harness: str = "", model: str = "", note: str = "") -> dict:
        if not (provider or resource or harness or model):
            raise LingnetError("黑名单规则至少要限定一项")
        rule = {"id": uuid.uuid4().hex[:8], "provider": provider, "resource": resource, "harness": harness,
                "model": model, "note": note.strip(), "created_at": time.time()}
        with self._lock:
            data = self._data()
            data["rules"].append(rule)
            self._save(data)
        return rule

    def delete_rule(self, rule_id: str) -> None:
        with self._lock:
            data = self._data()
            data["rules"] = [r for r in data["rules"] if r["id"] != rule_id]
            self._save(data)

    # ---------- 搭配 ----------

    def _combo(self, combo_id: str) -> dict[str, Any]:
        combo = next((c for c in self._data()["combos"] if c["id"] == combo_id or c["name"] == combo_id), None)
        if not combo:
            raise LookupError(f"没有搭配 {combo_id}")
        return combo

    def save_combo(self, harness: str, resource: str, model: str, name: str = "", combo_id: str = "") -> dict:
        resources, error = self.resources()
        target = next((r for r in resources if r["id"] == resource), None)
        if not target:
            raise LingnetError(error or f"没有资源 {resource}")
        spec = next((h for h in self.harnesses() if h["id"] == harness), None)
        if not spec:
            raise LingnetError(f"不认识的 harness {harness}")
        state = self.check(target, spec, model)
        if state["status"] == "blocked":
            raise LingnetError("这个搭配在黑名单里" + (f"：{state['rule']['note']}" if state["rule"].get("note") else ""))
        if state["status"] != "ok":
            raise LingnetError(f"{spec['label']} 不支持 {target['label']} 的协议")
        name = (name or f"{spec['label']} + {target['label']} + {model}").strip()
        with self._lock:
            data = self._data()
            if any(c["name"] == name and c["id"] != combo_id for c in data["combos"]):
                raise LingnetError(f"已有同名搭配 {name}")
            combo = next((c for c in data["combos"] if c["id"] == combo_id), None)
            if combo is None:
                combo = {"id": uuid.uuid4().hex[:8], "created_at": time.time()}
                data["combos"].append(combo)
            combo.update(name=name, harness=harness, resource=resource, model=model)
            self._save(data)
        return combo

    def delete_combo(self, combo_id: str) -> None:
        with self._lock:
            data = self._data()
            data["combos"] = [c for c in data["combos"] if c["id"] != combo_id]
            self._save(data)

    def _record_try(self, combo_id: str, result: dict[str, Any]) -> None:
        with self._lock:
            data = self._data()
            for combo in data["combos"]:
                if combo["id"] == combo_id:
                    combo["last_try"] = result
            self._save(data)

    # ---------- 启动 ----------

    def home(self, combo: dict[str, Any]) -> Path:
        return self.dir / "combos" / combo["id"]

    def launch(self, combo_id: str, args: list[str] | None = None) -> tuple[list[str], dict[str, str]]:
        """生成独立配置目录，返回 (命令, 环境)。环境里有 Key，调用方只交给子进程，不打印。"""
        combo = self._combo(combo_id)
        resources, error = self.resources()
        resource = next((r for r in resources if r["id"] == combo["resource"]), None)
        harness = next((h for h in self.harnesses() if h["id"] == combo["harness"]), None)
        if not resource or not harness:
            raise LingnetError(error or "搭配里的资源或 harness 已不存在")
        if not harness["installed"]:
            raise LingnetError(f"本机没装 {harness['label']}")
        state = self.check(resource, harness, combo["model"])
        if state["status"] != "ok":
            raise LingnetError("这个搭配现在不可用（黑名单或协议不符）")
        protocol = state["protocol"]
        secret = self._secret(resource["id"])
        key = secret.get("api_key") or ""
        if not key:
            raise LingnetError(f"资源 {resource['id']} 没有 Key")
        _, _, endpoints = _provider_of(secret)
        base = endpoints.get(protocol, "")
        home = self.home(combo)
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
        env = {k: v for k, v in os.environ.items() if not k.startswith(
            ("ANTHROPIC_", "OPENAI_", "CODEX_", "CLAUDE_", "GEMINI_", "GOOGLE_", "OPENCODE_"))}
        model = combo["model"]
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
        else:
            env |= {"HOME": str(home), "GEMINI_API_KEY": key, "GOOGLE_GEMINI_BASE_URL": base, "GEMINI_MODEL": model}
        return command, env

    def try_combo(self, combo_id: str, timeout: int = 180) -> dict[str, Any]:
        """真跑一句话：确认这个搭配不只是协议对得上，而是 harness 真能用这个模型答话。"""
        combo = self._combo(combo_id)
        prompt = "只回复两个字母：OK"
        flags = {"claude-code": ["-p", prompt, "--max-turns", "1"],
                 "codex": ["exec", "--skip-git-repo-check", "--sandbox", "read-only", prompt],
                 "opencode": ["run", prompt], "gemini-cli": ["-p", prompt]}[combo["harness"]]
        command, env = self.launch(combo_id, flags)
        started = time.time()
        try:
            done = subprocess.run(command, env=env, capture_output=True, text=True, timeout=timeout,
                                  cwd=str(self.home(combo)), stdin=subprocess.DEVNULL)
            output = (done.stdout or "").strip()
            ok = done.returncode == 0 and "OK" in output.upper()
            detail = output[-300:] if ok else ((done.stderr or "").strip() or output)[-600:]
        except subprocess.TimeoutExpired:
            ok, detail = False, f"{timeout} 秒没有答完"
        key = self._secret(combo["resource"]).get("api_key") or ""
        if key:
            detail = detail.replace(key, "***")
        result = {"ok": ok, "detail": detail, "seconds": round(time.time() - started, 1), "at": time.time()}
        self._record_try(combo["id"], result)
        return result


def for_node(directory: Path, platform: Platform, host: Any, config_store: Any) -> Combos:
    """资源从哪来：本宿主自己管资源（CodeYun）就用本机的；否则找提供资源的对端（node.json 的 resource_peer，缺省取第一个）。"""
    if host.list_resources() is not None:
        return Combos(directory, platform, resources=host.list_resources,
                      secret=lambda rid: host.get_resource(rid) or {}, shared_rules=None, source_label=host.name)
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

    def shared() -> list[dict[str, Any]]:
        from lingnet.errors import PeerError

        try:
            return client()[0].request("GET", "/combo-rules")["items"]
        except PeerError as exc:
            if "404" in str(exc):  # 对端灵网还没更新到有黑名单的版本
                return []
            raise

    combos = Combos(directory, platform, resources=resources, secret=lambda rid: client()[0].get_resource(rid),
                    shared_rules=shared)
    try:
        combos.source_label = client()[1]
    except LingnetError:
        pass
    return combos
