"""记忆：本机 Claude Code 与 Codex 的记忆和常驻指令文件，可开关、查看和编辑。

- Claude Code
  - 总开关：~/.claude/settings.json 的 autoMemoryEnabled（关 = false，开 = 去掉这一项，默认开）。
  - 自动记忆：~/.claude/projects/<项目>/memory/ 下每个 .md 一条（MEMORY.md 是每次开场都读的索引）。
    Claude Code 会递归扫这个目录挑记忆，所以关掉一条 = 把文件移到同级的 memory.off/、并把索引里指向它的那行
    一起挪过去；打开 = 原样放回。不删任何内容。
  - 常驻指令：~/.claude/CLAUDE.md，以及各项目根目录的 CLAUDE.md / AGENTS.md / CLAUDE.local.md。
- Codex
  - 开关：~/.codex/config.toml 的 [features] memories（记忆功能总开关，实验性，默认关）、
    [memories] use_memories（回答时用记忆）、generate_memories（从对话生成新记忆）。
  - 记忆文件：~/.codex/memories/ 下 Codex 自己汇总的 MEMORY.md、memory_summary.md 等，是整份文件不是一条条，
    只能看和改；常驻指令 ~/.codex/AGENTS.md 与各项目的 AGENTS.md。
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import tomllib
from pathlib import Path
from typing import Any

from lingnet.errors import LingnetError
from lingnet.skills import _frontmatter, edit_json, edit_toml_key, write_atomic

OFF_DIR = "memory.off"
INDEX = "MEMORY.md"
PROJECT_FILES = ("CLAUDE.md", "CLAUDE.local.md", "AGENTS.md")
#: 每个开关：(agent, key, 名称, 说明, 默认值)
SWITCHES = [
    ("claude", "autoMemoryEnabled", "自动记忆", "关掉后 Claude Code 不再读写自动记忆（所有项目）", True),
    ("codex", "features.memories", "记忆功能", "Codex 的记忆总开关（实验功能）", False),
    ("codex", "memories.use_memories", "回答时用记忆", "", True),
    ("codex", "memories.generate_memories", "从对话生成记忆", "", True),
]
TYPE_LABELS = {"user": "用户", "feedback": "反馈", "project": "项目", "reference": "参考"}


def _id(path: Path) -> str:
    return hashlib.sha1(str(path).encode()).hexdigest()[:12]


def _memory_type(text: str) -> str:
    """frontmatter 里的 type（顶层或 metadata 下一层）。"""
    match = re.search(r"^---\n.*?^\s*type:\s*(\w+).*?^---", text, re.S | re.M)
    return match.group(1) if match else ""


def _index_titles(*indexes: Path) -> dict[str, str]:
    """索引里「- [标题](文件.md) — 说明」的 文件 → 标题。"""
    titles: dict[str, str] = {}
    for index in indexes:
        if index.is_file():
            for match in re.finditer(r"^\s*[-*]\s*\[([^\]]+)\]\(([^)]+)\)", index.read_text("utf-8"), re.M):
                titles.setdefault(match.group(2), match.group(1))
    return titles


def _index_lines(index: Path, name: str) -> list[str]:
    if not index.is_file():
        return []
    return [line for line in index.read_text("utf-8").splitlines(keepends=True) if f"]({name})" in line]


class Memories:
    def __init__(self, home: Path | None = None, projects: Any = None):
        """projects：返回项目目录列表的函数（节点工作目录、运行中会话的目录），用来找项目里的指令文件。"""
        self.home = home or Path.home()
        self._projects = projects or (lambda: [])
        self._index: dict[str, dict[str, Any]] = {}

    @property
    def claude_settings(self) -> Path:
        return self.home / ".claude" / "settings.json"

    @property
    def codex_config(self) -> Path:
        return self.home / ".codex" / "config.toml"

    # ---------- 开关 ----------

    def _switch_values(self) -> dict[str, bool]:
        values: dict[str, bool] = {}
        try:
            claude = json.loads(self.claude_settings.read_text("utf-8"))
        except (OSError, ValueError):
            claude = {}
        try:
            codex = tomllib.loads(self.codex_config.read_text("utf-8"))
        except (OSError, ValueError):
            codex = {}
        for agent, key, _, _, default in SWITCHES:
            if agent == "claude":
                value = claude.get(key) if isinstance(claude, dict) else None
            else:
                table, name = key.split(".", 1)
                value = (codex.get(table) or {}).get(name)
            values[key] = value if isinstance(value, bool) else default
        return values

    def set_switch(self, key: str, enabled: bool) -> dict[str, Any]:
        spec = next((s for s in SWITCHES if s[1] == key), None)
        if spec is None:
            raise LingnetError(f"没有这个开关：{key}")
        agent, _, _, _, default = spec
        if agent == "claude":
            def change(data: dict[str, Any]) -> None:
                if enabled == default:
                    data.pop(key, None)
                else:
                    data[key] = enabled

            edit_json(self.claude_settings, change)
        else:
            table, name = key.split(".", 1)
            edit_toml_key(self.codex_config, table, name, enabled)
        return self.list()

    # ---------- 清单 ----------

    def _project_cwd(self, folder: Path) -> str:
        """~/.claude/projects/<编码后的路径> 还原成项目目录：取最近一份会话记录里的 cwd。"""
        for transcript in sorted(folder.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[:3]:
            try:
                with transcript.open("r", encoding="utf-8") as file:
                    for _, line in zip(range(30), file):
                        cwd = json.loads(line).get("cwd")
                        if cwd:
                            return cwd
            except (OSError, ValueError, AttributeError):
                continue
        return folder.name

    def _item(self, path: Path, key: Path | None = None, **extra: Any) -> dict[str, Any]:
        """key：算 id 用的路径，默认就是文件路径；单条记忆用开着时的位置，开关前后 id 不变。"""
        item = {"id": _id(key or path), "path": str(path), "name": path.name, "description": "", "type": "",
                "enabled": True, "toggle": False, "editable": True, **extra}
        self._index[item["id"]] = item
        return item

    def _claude_groups(self) -> list[dict[str, Any]]:
        groups = []
        instructions = [self._item(self.home / ".claude" / "CLAUDE.md", name="CLAUDE.md（所有项目）")] \
            if (self.home / ".claude" / "CLAUDE.md").is_file() else []
        for root in self._project_roots():
            # 项目没有 CLAUDE.md 时 Claude Code 读 AGENTS.md
            names = [n for n in PROJECT_FILES if n != "AGENTS.md" or not (root / "CLAUDE.md").is_file()]
            instructions += [self._item(root / n, name=f"{n}（{root.name}）") for n in names if (root / n).is_file()]
        if instructions:
            groups.append({"key": "claude/instructions", "label": "常驻指令", "items": instructions})
        projects = self.home / ".claude" / "projects"
        for folder in sorted(projects.iterdir()) if projects.is_dir() else []:
            memory, off = folder / "memory", folder / OFF_DIR
            entries = [(p, True, memory) for p in sorted(memory.rglob("*.md"))] if memory.is_dir() else []
            entries += [(p, False, off) for p in sorted(off.rglob("*.md"))] if off.is_dir() else []
            entries = [e for e in entries if e[0].name != INDEX or e[0].parent != e[2]]
            if not entries and not (memory / INDEX).is_file():
                continue
            items = [self._item(memory / INDEX, name="MEMORY.md（索引，每次开场都读）")] if (memory / INDEX).is_file() else []
            titles = _index_titles(memory / INDEX, off / INDEX)
            for path, enabled, base in sorted(entries, key=lambda e: e[0].relative_to(e[2]).as_posix()):
                try:
                    text = path.read_text("utf-8")
                except OSError:
                    continue
                meta = _frontmatter(text)
                relative = path.relative_to(base).as_posix()
                items.append(self._item(path, key=memory / relative, name=titles.get(relative) or meta.get("name") or path.stem,
                                        slug=meta.get("name") or path.stem, description=meta.get("description", ""),
                                        type=_memory_type(text), enabled=enabled, toggle=True,
                                        relative=relative, project=str(folder)))
            cwd = self._project_cwd(folder)
            groups.append({"key": f"claude/{folder.name}", "label": Path(cwd).name or cwd, "title": cwd, "items": items,
                           "count": sum(1 for i in items if i["toggle"])})
        return groups

    def _codex_groups(self) -> list[dict[str, Any]]:
        groups = []
        instructions = [self._item(self.home / ".codex" / "AGENTS.md", name="AGENTS.md（所有项目）")] \
            if (self.home / ".codex" / "AGENTS.md").is_file() else []
        instructions += [self._item(root / "AGENTS.md", name=f"AGENTS.md（{root.name}）")
                         for root in self._project_roots() if (root / "AGENTS.md").is_file()]
        if instructions:
            groups.append({"key": "codex/instructions", "label": "常驻指令", "items": instructions})
        memories = self.home / ".codex" / "memories"
        files = sorted(memories.rglob("*.md"), key=lambda p: (p.parent != memories, p.name != INDEX, str(p))) \
            if memories.is_dir() else []
        if files:
            groups.append({"key": "codex/memories", "label": "记忆文件", "title": str(memories),
                           "items": [self._item(p, name=p.relative_to(memories).as_posix()) for p in files]})
        return groups

    def _project_roots(self) -> list[Path]:
        roots: list[Path] = []
        for raw in self._projects():
            path = Path(raw).expanduser()
            for candidate in [path, *path.parents]:
                if candidate == self.home or candidate.parent == candidate:
                    break
                if any((candidate / name).exists() for name in (*PROJECT_FILES, ".git")):
                    if candidate not in roots:
                        roots.append(candidate)
                    break
        return roots

    def list(self) -> dict[str, Any]:
        self._index = {}
        values = self._switch_values()
        switches = [{"agent": agent, "key": key, "label": label, "hint": hint, "enabled": values[key]}
                    for agent, key, label, hint, _ in SWITCHES]
        return {"agents": [
            {"key": "claude", "label": "Claude Code", "switches": [s for s in switches if s["agent"] == "claude"],
             "groups": self._claude_groups()},
            {"key": "codex", "label": "Codex", "switches": [s for s in switches if s["agent"] == "codex"],
             "groups": self._codex_groups()},
        ], "types": TYPE_LABELS}

    def _find(self, item_id: str) -> dict[str, Any]:
        if item_id not in self._index:
            self.list()
        try:
            return self._index[item_id]
        except KeyError:
            raise LookupError("找不到这条记忆（可能已删除或移动）") from None

    # ---------- 单条开关 ----------

    def set_enabled(self, item_id: str, enabled: bool) -> dict[str, Any]:
        item = self._find(item_id)
        if not item["toggle"]:
            raise LingnetError("这个文件没有单独的开关")
        if item["enabled"] == enabled:
            return self.list()
        folder = Path(item["project"])
        source, target = (folder / OFF_DIR, folder / "memory") if enabled else (folder / "memory", folder / OFF_DIR)
        relative = item["relative"]
        if (target / relative).exists():
            raise LingnetError(f"{target / relative} 已存在，先处理重名再开关")
        (target / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(source / relative), str(target / relative))
        # 索引行跟着文件走；放回时原来没有索引行就按名字和说明补一行
        lines = _index_lines(source / INDEX, relative)
        if lines:
            kept = [line for line in (source / INDEX).read_text("utf-8").splitlines(keepends=True) if line not in lines]
            write_atomic(source / INDEX, "".join(kept))
        elif enabled:
            description = f" — {item['description']}" if item["description"] else ""
            lines = [f"- [{item['name']}]({relative}){description}\n"]
        if lines:
            existing = (target / INDEX).read_text("utf-8") if (target / INDEX).is_file() else ""
            write_atomic(target / INDEX, existing + ("" if not existing or existing.endswith("\n") else "\n") + "".join(lines))
        return self.list()

    # ---------- 文件 ----------

    def read(self, item_id: str) -> dict[str, Any]:
        item = self._find(item_id)
        path = Path(item["path"])
        try:
            text = path.read_text("utf-8")
        except OSError as exc:
            raise LookupError(f"读不到 {path}") from exc
        return {"text": text, "mtime": path.stat().st_mtime, "editable": item["editable"]}

    def write(self, item_id: str, text: str, mtime: float | None = None) -> dict[str, Any]:
        """mtime 为读取时的修改时间：文件在这期间被别处改过（比如 AI 正在写记忆）就拒绝覆盖。"""
        item = self._find(item_id)
        path = Path(item["path"])
        if path.suffix.lower() != ".md":
            raise LingnetError("只能改 .md 文件")
        if mtime is not None and path.exists() and abs(path.stat().st_mtime - mtime) > 1e-3:
            raise LingnetError("文件在你编辑期间被别处改过了，重新打开再改")
        write_atomic(path, text)
        return self.read(item_id)
