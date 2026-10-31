"""技能清单：本机 Claude Code 与 Codex 能用的全部 skill，可开关、查看和编辑其中的 Markdown。

- 来源（各自按目录扫 <名字>/SKILL.md）：
  - Claude Code：用户 ~/.claude/skills；项目 <项目>/.claude/skills；已装插件 <插件目录>/skills（来自 installed_plugins.json）。
    内置在 Claude Code 程序里的 skill 没有文件，不在清单里。
  - Codex：用户 ~/.codex/skills（含系统自带的 .system）；项目 <项目>/.codex/skills 与 <项目>/.agents/skills；插件缓存 ~/.codex/plugins/cache。
  - 项目：本节点工作目录，加上正在运行的 Claude Code 会话所在目录（往上找到含 .claude/.codex/.agents 的那一层）。
- 开关用各自的原生配置，不挪文件：
  - Claude Code：~/.claude/settings.json 的 skillOverrides（按名字，插件 skill 为「插件:名字」），关 = "off"，开 = 去掉这一项；
    原本设成 name-only / user-invocable-only 的算开着，照样显示。
  - Codex：~/.codex/config.toml 的 [[skills.config]]（按 SKILL.md 路径），关 = 写一条 enabled = false，开 = 删掉这一条。
- 编辑只允许用户和项目 skill 目录里的 .md 文件；插件、系统自带的会被更新覆盖，只能看。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tomllib
from pathlib import Path
from typing import Any

from lingnet.errors import LingnetError

#: 一个 skill 目录里列出的 Markdown 文件上限（参考资料多的 skill 也够用）
MAX_FILES = 200
SOURCE_LABELS = {"user": "用户", "project": "项目", "plugin": "插件", "system": "系统自带"}


def _frontmatter(text: str) -> dict[str, str]:
    """SKILL.md 开头 --- 之间的简单 YAML：key: value，支持 | > 块和缩进续行、引号。"""
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end < 0:
        return {}
    meta: dict[str, str] = {}
    key = ""
    for line in text[3:end].splitlines():
        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if match:
            key, value = match.group(1), match.group(2).strip()
            meta[key] = "" if value in ("|", ">", "|-", ">-") else value.strip("'\"")
        elif key and line.startswith((" ", "\t")):
            meta[key] = f"{meta[key]} {line.strip()}".strip()
    return meta


def _skill_dirs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    return sorted(p for p in root.iterdir() if (p / "SKILL.md").is_file())


def _skill_id(path: Path) -> str:
    return hashlib.sha1(str(path).encode()).hexdigest()[:12]


class Skills:
    def __init__(self, home: Path | None = None, projects: Any = None):
        """projects：返回项目目录列表的函数（节点工作目录、运行中会话的目录）。"""
        self.home = home or Path.home()
        self._projects = projects or (lambda: [])
        self._index: dict[str, dict[str, Any]] = {}

    # ---------- 配置文件 ----------

    @property
    def claude_settings(self) -> Path:
        return self.home / ".claude" / "settings.json"

    @property
    def codex_config(self) -> Path:
        return self.home / ".codex" / "config.toml"

    def _claude_overrides(self) -> dict[str, str]:
        try:
            data = json.loads(self.claude_settings.read_text("utf-8"))
        except (OSError, ValueError):
            return {}
        overrides = data.get("skillOverrides") if isinstance(data, dict) else None
        return overrides if isinstance(overrides, dict) else {}

    def _codex_disabled(self) -> set[str]:
        try:
            data = tomllib.loads(self.codex_config.read_text("utf-8"))
        except (OSError, ValueError):
            return set()
        entries = (data.get("skills") or {}).get("config") or []
        return {_norm(entry["path"]) for entry in entries
                if isinstance(entry, dict) and entry.get("path") and entry.get("enabled") is False}

    # ---------- 清单 ----------

    def _project_roots(self) -> list[Path]:
        roots: list[Path] = []
        for raw in self._projects():
            path = Path(raw).expanduser()
            for candidate in [path, *path.parents]:
                if candidate == self.home or candidate.parent == candidate:
                    break
                if any((candidate / name).is_dir() for name in (".claude", ".codex", ".agents")):
                    if candidate not in roots:
                        roots.append(candidate)
                    break
        return roots

    def _sources(self) -> list[tuple[str, str, str, Path, str]]:
        """(agent, source, 归属说明, skills 目录, 名字前缀)。"""
        found = [("claude", "user", "~/.claude/skills", self.home / ".claude" / "skills", "")]
        try:
            plugins = json.loads((self.home / ".claude" / "plugins" / "installed_plugins.json").read_text("utf-8"))
        except (OSError, ValueError):
            plugins = {}
        for key, installs in (plugins.get("plugins") or {}).items():
            for install in installs if isinstance(installs, list) else []:
                path = Path(install.get("installPath") or "")
                found.append(("claude", "plugin", key, path / "skills", key.split("@")[0] + ":"))
        found += [("codex", "user", "~/.codex/skills", self.home / ".codex" / "skills", ""),
                  ("codex", "system", "~/.codex/skills/.system", self.home / ".codex" / "skills" / ".system", "")]
        cache = self.home / ".codex" / "plugins" / "cache"
        if cache.is_dir():
            for skills_dir in sorted(cache.glob("*/*/*/skills")) + sorted(cache.glob("*/*/skills")):
                parts = skills_dir.parent.relative_to(cache).parts  # 市场/插件/版本
                found.append(("codex", "plugin", parts[1] if len(parts) > 1 else parts[0], skills_dir, ""))
        for root in self._project_roots():
            found.append(("claude", "project", str(root), root / ".claude" / "skills", ""))
            found.append(("codex", "project", str(root), root / ".codex" / "skills", ""))
            found.append(("codex", "project", str(root), root / ".agents" / "skills", ""))
        return found

    def list(self) -> list[dict[str, Any]]:
        overrides, disabled = self._claude_overrides(), self._codex_disabled()
        items, index = [], {}
        for agent, source, owner, root, prefix in self._sources():
            for folder in _skill_dirs(root):
                skill_md = folder / "SKILL.md"
                try:
                    meta = _frontmatter(skill_md.read_text("utf-8"))
                except OSError:
                    continue
                name = meta.get("name") or folder.name
                key = prefix + name
                if agent == "claude":
                    override = overrides.get(key, "on")
                    enabled = override != "off"
                else:
                    override = ""
                    enabled = _norm(skill_md) not in disabled
                item = {
                    "id": _skill_id(skill_md), "agent": agent, "source": source, "source_label": SOURCE_LABELS[source],
                    "owner": owner, "name": key, "description": meta.get("description", ""),
                    "path": str(folder), "link": str(folder.resolve()) if folder.is_symlink() else "",
                    "enabled": enabled, "override": override if override not in ("on", "off") else "",
                    "editable": source in ("user", "project"),
                }
                index[item["id"]] = item
                items.append(item)
        self._index = index
        return items

    def _find(self, skill_id: str) -> dict[str, Any]:
        if skill_id not in self._index:
            self.list()
        try:
            return self._index[skill_id]
        except KeyError:
            raise LookupError("找不到这个 skill（可能已删除或改名）") from None

    # ---------- 开关 ----------

    def set_enabled(self, skill_id: str, enabled: bool) -> dict[str, Any]:
        item = self._find(skill_id)
        if item["agent"] == "claude":
            self._write_claude_override(item["name"], enabled)
        else:
            self._write_codex_toggle(Path(item["path"]) / "SKILL.md", enabled)
        return next(i for i in self.list() if i["id"] == skill_id)

    def _write_claude_override(self, name: str, enabled: bool) -> None:
        def change(data: dict[str, Any]) -> None:
            overrides = data.get("skillOverrides") if isinstance(data.get("skillOverrides"), dict) else {}
            if enabled:
                overrides.pop(name, None)
            else:
                overrides[name] = "off"
            if overrides:
                data["skillOverrides"] = overrides
            else:
                data.pop("skillOverrides", None)

        edit_json(self.claude_settings, change)

    def _write_codex_toggle(self, skill_md: Path, enabled: bool) -> None:
        """只改 [[skills.config]] 里这个路径的那一段，文件其余部分原样保留。"""
        path = self.codex_config
        text = path.read_text("utf-8") if path.exists() else ""
        target = _norm(skill_md)
        kept, block = [], None
        for line in text.splitlines(keepends=True):
            header = line.strip().startswith("[")
            if block is not None and header:
                _keep(kept, block, target)
                block = None
            if line.strip() == "[[skills.config]]":
                block = [line]
            elif block is not None:
                block.append(line)
            else:
                kept.append(line)
        if block is not None:
            _keep(kept, block, target)
        text = "".join(kept)
        if not enabled:
            text = text.rstrip("\n") + ("\n\n" if text.strip() else "")
            text += f"[[skills.config]]\npath = {json.dumps(str(skill_md), ensure_ascii=False)}\nenabled = false\n"
        try:
            tomllib.loads(text)
        except ValueError as exc:
            raise LingnetError(f"改完的 {path} 解析不了，没有写入：{exc}") from exc
        path.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(path, text)

    # ---------- 文件 ----------

    def files(self, skill_id: str) -> list[str]:
        """skill 目录里的 Markdown 文件（相对路径），SKILL.md 排第一。"""
        root = Path(self._find(skill_id)["path"])
        found = sorted(p.relative_to(root).as_posix() for p in root.rglob("*.md")
                       if p.is_file() and not any(part.startswith(".") for part in p.relative_to(root).parts))
        found.sort(key=lambda name: name != "SKILL.md")
        return found[:MAX_FILES]

    def _file(self, skill_id: str, name: str) -> tuple[dict[str, Any], Path]:
        item = self._find(skill_id)
        root = Path(item["path"]).resolve()
        path = (root / name).resolve()
        if path.suffix.lower() != ".md" or not path.is_relative_to(root):
            raise LingnetError("只能读写这个 skill 目录里的 .md 文件")
        return item, path

    def read(self, skill_id: str, name: str) -> dict[str, Any]:
        item, path = self._file(skill_id, name)
        try:
            text = path.read_text("utf-8")
        except OSError as exc:
            raise LookupError(f"读不到 {name}") from exc
        return {"name": name, "text": text, "mtime": path.stat().st_mtime, "editable": item["editable"]}

    def write(self, skill_id: str, name: str, text: str, mtime: float | None = None) -> dict[str, Any]:
        """mtime 为读取时的修改时间：文件在这期间被别处改过就拒绝覆盖。"""
        item, path = self._file(skill_id, name)
        if not item["editable"]:
            raise LingnetError(f"{item['source_label']} skill 会被更新覆盖，不在这里改")
        if mtime is not None and path.exists() and abs(path.stat().st_mtime - mtime) > 1e-3:
            raise LingnetError("文件在你编辑期间被别处改过了，重新打开再改")
        write_atomic(path, text)
        return self.read(skill_id, name)


def edit_json(path: Path, change: Any) -> None:
    """改 JSON 配置里的几项（change 原地修改 dict），其余内容和写法（两格缩进、末尾换行）照旧。"""
    original = path.read_text("utf-8") if path.exists() else ""
    try:
        data = json.loads(original) if original.strip() else {}
    except ValueError as exc:
        raise LingnetError(f"{path} 不是合法的 JSON，先手动修好再改") from exc
    change(data)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(path, json.dumps(data, ensure_ascii=False, indent=2) + ("\n" if original.endswith("\n") or not original else ""))


def edit_toml_key(path: Path, table: str, key: str, value: bool) -> None:
    """设置 TOML 里 [table] 下的一个布尔项：有就改那一行，没有就加到表头下，表不存在就在末尾新建；其余内容原样保留。"""
    text = path.read_text("utf-8") if path.exists() else ""
    lines = text.splitlines(keepends=True)
    line = f"{key} = {'true' if value else 'false'}\n"
    start = next((i for i, raw in enumerate(lines) if raw.strip() == f"[{table}]"), None)
    if start is None:
        text = text.rstrip("\n") + ("\n\n" if text.strip() else "") + f"[{table}]\n{line}"
    else:
        end = next((i for i in range(start + 1, len(lines)) if lines[i].lstrip().startswith("[")), len(lines))
        at = next((i for i in range(start + 1, end) if re.match(rf"^\s*{re.escape(key)}\s*=", lines[i])), None)
        if at is None:
            lines.insert(start + 1, line)
        else:
            lines[at] = line
        text = "".join(lines)
    try:
        tomllib.loads(text)
    except ValueError as exc:
        raise LingnetError(f"改完的 {path} 解析不了，没有写入：{exc}") from exc
    path.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(path, text)


def _norm(path: Any) -> str:
    return os.path.normcase(os.path.abspath(os.path.expanduser(str(path))))


def _keep(kept: list[str], block: list[str], target: str) -> None:
    """保留别的 [[skills.config]] 段；要删的那段连同它前面的一个空行一起去掉（加的时候就是空一行再写的）。"""
    if _block_path(block) != target:
        kept += block
    elif kept and not kept[-1].strip():
        kept.pop()


def _block_path(lines: list[str]) -> str:
    try:
        entry = tomllib.loads("".join(lines[1:]))
    except ValueError:
        return ""
    return _norm(entry["path"]) if entry.get("path") else ""


def write_atomic(path: Path, text: str) -> None:
    path = path.resolve()  # 配置文件或 skill 是软链接时改链接指向的那份
    tmp = path.with_name(f".{path.name}.lingnet-tmp")
    tmp.write_text(text, "utf-8", newline="")
    os.replace(tmp, path)
