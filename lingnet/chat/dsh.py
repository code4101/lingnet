"""DeepSeek Harness（dsh）本机对话：每轮起一个 `dsh --profile acp`，经 ACP（Agent Client Protocol，stdio JSON-RPC）跑一轮。

会话即 dsh 自己的会话记录：$DSH_HOME/sessions/<工作目录编码>/<会话 id>/session.v<版本>.jsonl.zstd（zstd 压缩的事件流），
dsh 网页版、headless 跑出来的会话在这里都能看到、能接着聊（session/resume 要求回到会话原来的工作目录）。
标题、工作目录等摘要另有投影缓存 $DSH_HOME/storages/session_projcache，列表优先读它，免得逐个解压。
ACP 每个会话一次只跑一个提示词，不支持执行中插话；权限按 dsh 自己的设置（settings.yaml 的 defaultPreset），
运行中要审批的请求一律放行。消息按整条推送（已提交的回复、思考、工具调用），没有逐字输出。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from .base import ChatBackend, ChatError, Run, merge_thinking

log = logging.getLogger(__name__)


def dsh_home() -> Path:
    return Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh")


#: ACP 的 session/new 会报出可选模型和思考强度；最近一次报的存在这里，供页面的模型下拉用。
MODELS_CACHE = "dsh-models.json"
#: 还没跑过时的模型清单（mf 上 dsh 0.1.5 实测）
FALLBACK_MODELS = ["deepseek-v4-flash", "deepseek-v4-pro", "deepseek-flash"]
FALLBACK_EFFORTS = ["off", "low", "high", "max"]
#: dsh 的工具名 → 页面工具卡片认识的名字（参数本就是 command / file_path / pattern 这套）
TOOL_NAMES = {"pwsh": "Bash", "bash": "Bash", "read": "Read", "write": "Write", "edit": "Edit", "grep": "Grep",
              "glob": "Glob", "skill": "Skill", "todo": "TodoWrite", "web_fetch": "WebFetch", "web_search": "WebSearch",
              "subagent": "Task"}
_LOG_FILE = re.compile(r"session(?:\.v(\d+))?\.jsonl\.zstd")


# ---------- 读会话记录 ----------

def decompress(path: Path) -> bytes:
    """解压 zstd 会话记录。正在写的文件末尾可能是半帧：能解出多少算多少。
    依次用 Python 3.14 自带的 compression.zstd、zstandard 包、Node（dsh 本就靠它跑）的 zlib。"""
    data = path.read_bytes()
    try:
        from compression import zstd  # type: ignore[import-not-found]
        try:
            return zstd.decompress(data)
        except zstd.ZstdError:
            pass
    except ImportError:
        pass
    try:
        import zstandard
    except ImportError:
        zstandard = None
    if zstandard is not None:
        out = bytearray()
        reader = zstandard.ZstdDecompressor().stream_reader(data, read_across_frames=True)
        try:
            while chunk := reader.read(1 << 20):
                out += chunk
        except zstandard.ZstdError:
            pass
        return bytes(out)
    node = shutil.which("node")
    if not node:
        raise ChatError("解压 dsh 会话记录需要 zstandard 包或 Node")
    script = "process.stdout.write(require('zlib').zstdDecompressSync(require('fs').readFileSync(process.argv[1])))"
    proc = subprocess.run([node, "-e", script, str(path)], capture_output=True, timeout=60)
    if proc.returncode:
        raise ChatError(f"解压失败：{proc.stderr.decode('utf-8', 'replace')[-300:]}")
    return proc.stdout


def log_file(folder: Path) -> Path | None:
    """会话目录里格式版本最高的记录（dsh 升级格式时会另写一份 session.v<n>.jsonl.zstd，旧的留着）。"""
    best: tuple[int, Path] | None = None
    for path in folder.iterdir():
        match = _LOG_FILE.fullmatch(path.name)
        if match and (best is None or int(match.group(1) or 0) > best[0]):
            best = (int(match.group(1) or 0), path)
    return best[1] if best else None


def read_records(path: Path) -> list[dict[str, Any]]:
    records = []
    for line in decompress(path).decode("utf-8", "replace").splitlines():
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue  # 最后一行可能还没写完
        if isinstance(record, dict):
            records.append(record)
    return records


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "".join(part.get("text", "") for part in content or [] if isinstance(part, dict) and part.get("type") == "text")


def _arguments(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(raw or "{}")
    except (TypeError, json.JSONDecodeError):
        return {"arguments": str(raw)}
    return value if isinstance(value, dict) else {"arguments": value}


def tool_item(call_id: str, name: str, arguments: Any) -> dict[str, Any]:
    return {"kind": "tool", "id": call_id, "name": TOOL_NAMES.get(name, name), "input": _arguments(arguments)}


def user_items(message: dict[str, Any]) -> list[dict[str, Any]]:
    """人发的消息（source.kind == user）；插件注入的运行时上下文、技能目录等不显示。"""
    items = []
    for part in message.get("content") or []:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text" and part.get("text", "").strip():
            items.append({"kind": "user", "text": part["text"].strip()})
        elif part.get("type") == "image":
            name = (part.get("attachment") or {}).get("name") or "图片"
            items.append({"kind": "user", "text": f"[图片：{name}]"})
    return items


def assistant_items(message: dict[str, Any]) -> list[dict[str, Any]]:
    items = []
    for part in message.get("content") or []:
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind == "reasoning" and (part.get("text") or "").strip():
            items.append({"kind": "thinking", "text": part["text"]})
        elif kind == "text" and (part.get("text") or "").strip():
            items.append({"kind": "text", "text": part["text"]})
        elif kind == "tool-call":
            items.append(tool_item(part.get("id") or "", part.get("name") or "", part.get("arguments")))
    return items


def result_items(message: dict[str, Any]) -> list[dict[str, Any]]:
    return [{"kind": "tool_result", "tool_use_id": part.get("toolCallId") or "", "content": _text(part.get("content")),
             "is_error": bool(part.get("isError"))}
            for part in message.get("content") or [] if isinstance(part, dict) and part.get("type") == "tool-result"]


def record_items(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """事件流 → 页面条目。用户、回复条目带 mid（dsh 自己的消息 id），各条带 ts。"""
    items: list[dict[str, Any]] = []
    for record in records:
        kind, data, ts = record.get("type"), record.get("data") or {}, record.get("time")
        if not isinstance(data, dict):
            continue
        found: list[dict[str, Any]] = []
        mid = ""
        if kind == "user/message" and (data.get("source") or {}).get("kind") == "user":
            found, mid = user_items(data), data.get("id") or ""
        elif kind == "assistant/message":
            message = data.get("message") or {}
            found, mid = assistant_items(message), message.get("id") or ""
        elif kind == "tool/result":
            found = result_items(data.get("message") or {})
        elif kind == "turn/end":
            reason = data.get("reason") or {}
            if reason.get("kind") not in (None, "completed"):
                detail = reason.get("message") or (reason.get("error") or {}).get("message") or ""
                text = "已中断" if reason.get("kind") == "aborted" else f"本轮出错：{detail or reason.get('kind')}"
                found = [{"kind": "result", "text": text, "error": True}]
        index = 0
        for item in found:
            if ts:
                item["ts"] = ts
            if mid and item["kind"] in ("user", "text"):
                item["mid"] = mid if index == 0 else f"{mid}#{index}"
                index += 1
            items.append(item)
    return merge_thinking(items)


def summarize(records: list[dict[str, Any]]) -> dict[str, Any]:
    """会话头里的工作目录、创建时间，加最后定下的标题。"""
    head = next((r for r in records if r.get("type") == "session"), {})
    title = ""
    for record in records:
        if record.get("type") == "session/title":
            title = (record.get("data") or {}).get("title") or title
    return {"cwd": head.get("cwd") or "", "created_at": head.get("createdAt") or 0, "name": title}


# ---------- ACP 内容 → 实时条目 ----------

def update_items(update: dict[str, Any]) -> list[dict[str, Any]]:
    kind = update.get("sessionUpdate")
    if kind in ("agent_message_chunk", "agent_thought_chunk"):
        text = _text([update.get("content") or {}])
        if not text.strip():
            return []
        return [{"kind": "text" if kind == "agent_message_chunk" else "thinking", "text": text}]
    if kind == "tool_call":
        items = [tool_item(update.get("toolCallId") or "", update.get("title") or "", update.get("rawInput") or {})]
        if update.get("status") in ("completed", "failed"):
            items.append(_acp_result(update))
        return items
    if kind == "tool_call_update" and update.get("status") in ("completed", "failed"):
        return [_acp_result(update)]
    return []


def _acp_result(update: dict[str, Any]) -> dict[str, Any]:
    texts = []
    for block in update.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "content":
            texts.append(_text([block.get("content") or {}]))
        elif isinstance(block, dict) and block.get("type") == "diff":
            texts.append(f"{block.get('path', '')}\n{block.get('newText', '')}")
    if not texts and update.get("rawOutput") is not None:
        raw = update["rawOutput"]
        texts.append(raw if isinstance(raw, str) else json.dumps(raw, ensure_ascii=False))
    return {"kind": "tool_result", "tool_use_id": update.get("toolCallId") or "", "content": "\n".join(texts),
            "is_error": update.get("status") == "failed"}


def model_choices(options: list[dict[str, Any]]) -> dict[str, Any]:
    """ACP 报的配置项 → {models: [{id, label, value}], current, efforts, effort}。
    模型取值是 '["deepseek-official","deepseek-v4-flash"]' 这样的 JSON，id 取其中的模型名。"""
    models, current, efforts, effort = [], "", [], ""

    def flat(entries: list[Any]) -> list[dict[str, Any]]:
        out = []
        for entry in entries or []:
            if isinstance(entry, dict) and "options" in entry:
                out += flat(entry["options"])
            elif isinstance(entry, dict) and "value" in entry:
                out.append(entry)
        return out

    def model_id(value: str) -> str:
        try:
            parsed = json.loads(value)
        except (TypeError, json.JSONDecodeError):
            return str(value)
        return str(parsed[-1]) if isinstance(parsed, list) and parsed else str(value)

    for option in options or []:
        if option.get("id") == "model":
            models = [{"id": model_id(o["value"]), "label": o.get("name") or model_id(o["value"]), "value": o["value"]}
                      for o in flat(option.get("options"))]
            current = model_id(option.get("currentValue") or "")
        elif option.get("id") == "reasoning_effort":
            efforts = [o["value"] for o in flat(option.get("options"))]
            effort = option.get("currentValue") or ""
    return {"models": models, "current": current, "efforts": efforts, "effort": effort}


class DshRun(Run):
    """一轮 = 一个 dsh ACP 进程：initialize → session/new 或 session/resume →（选模型）→ session/prompt，跑完 session/close 退出。"""
    backend: DshChat

    def __init__(self, *args: Any):
        super().__init__(*args)
        self.proc: asyncio.subprocess.Process | None = None
        self._next_id = 0
        self._calls: dict[int, asyncio.Future] = {}
        self._usage: dict[str, Any] = {}
        self._started = time.monotonic()

    async def execute(self) -> None:
        node = self.backend.node
        executable = self.backend.executable() or "dsh"
        cwd = self.cwd or self.backend.session_cwd(self.session_id)
        command = node.platform.resolve_command([executable, "--profile", "acp"])
        self.proc = await asyncio.create_subprocess_exec(
            *command, cwd=cwd or None, limit=16 * 1024 * 1024, **node.platform.popen_kwargs(),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        reader = asyncio.create_task(self._read())
        stderr = asyncio.create_task(self.proc.stderr.read())
        finished = False
        try:
            await self._call("initialize", {"protocolVersion": 1, "clientCapabilities": {},
                                            "clientInfo": {"name": "lingnet", "title": "灵网", "version": "1"}})
            mcp = self._mcp_servers(node.mcp_servers(node.new_trace()))
            resumed = bool(self.session_id)
            if resumed:
                opened = await self._call("session/resume", {"sessionId": self.session_id, "cwd": cwd, "mcpServers": mcp})
            else:
                opened = await self._call("session/new", {"cwd": cwd, "mcpServers": mcp})
                self.session_id = opened.get("sessionId") or self.session_id
            self.emit({"type": "session", "session_id": self.session_id, "permission_mode": self.permission_mode})
            choices = model_choices(opened.get("configOptions") or [])
            if choices["models"] and not resumed:  # 新会话报的才是 dsh 的默认模型；续接的是那个会话自己选过的
                self.backend.remember_models(choices)
            await self._configure(choices)
            self.delivered = True
            done = await self._call("session/prompt", {
                "sessionId": self.session_id, "prompt": [{"type": "text", "text": self._prompt_text()}]}, timeout=None)
            finished = True
            self._finish(done.get("stopReason") or "")
        except ChatError as exc:
            if not self.interrupted:
                self.emit({"type": "error", "message": str(exc)})
        finally:
            await self._close()
            reader.cancel()
        if not finished and not self.interrupted and self.proc.returncode not in (0, None):
            text = (await stderr).decode("utf-8", "replace").strip()
            if text:
                self.emit({"type": "error", "message": f"dsh 意外退出：{text[-500:]}"})
        stderr.cancel()

    def _prompt_text(self) -> str:
        """dsh 的 ACP 不收图片：附件（含图片）都以本机路径告诉它，由它自己读。"""
        if not self.attachments:
            return self.prompt
        lines = "\n".join(f"- {a['path']}（{a['name']}，{a['size']} 字节）" for a in self.attachments)
        return f"{self.prompt}\n\n附件（已保存在本机）：\n{lines}".strip()

    @staticmethod
    def _mcp_servers(servers: dict[str, Any]) -> list[dict[str, Any]]:
        """灵网工具接给 dsh（ACP 的 stdio MCP 写法：env 是 name/value 列表）。"""
        return [{"name": name, "command": spec["command"], "args": list(spec.get("args") or []),
                 "env": [{"name": key, "value": str(value)} for key, value in (spec.get("env") or {}).items()]}
                for name, spec in servers.items()]

    async def _configure(self, choices: dict[str, Any]) -> None:
        if self.model and self.model != choices["current"]:
            value = next((m["value"] for m in choices["models"] if m["id"] == self.model), None)
            if value is None:
                raise ChatError(f"dsh 没有这个模型：{self.model}")
            await self._call("session/set_config_option", {"sessionId": self.session_id, "configId": "model", "value": value})
        if self.effort and self.effort != choices["effort"]:
            await self._call("session/set_config_option",
                             {"sessionId": self.session_id, "configId": "reasoning_effort", "value": self.effort})

    def _finish(self, stop_reason: str) -> None:
        if stop_reason == "cancelled":
            if not self.interrupted:
                self.emit(self.stopped_event())
            return
        if stop_reason in ("max_tokens", "max_turn_requests", "refusal"):
            self.emit({"type": "error", "message": f"dsh 这一轮没正常结束：{stop_reason}"})
            return
        self.emit({"type": "result", "is_error": False, "subtype": "success", "result": None,
                   "duration_ms": int((time.monotonic() - self._started) * 1000), "num_turns": 1,
                   "total_cost_usd": None, "tokens": {"input": self._usage.get("used"), "output": None}})

    # ---------- JSON-RPC ----------

    def _send(self, message: dict[str, Any]) -> None:
        if self.proc and self.proc.stdin and not self.proc.stdin.is_closing():
            self.proc.stdin.write((json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False) + "\n").encode("utf-8"))

    async def _call(self, method: str, params: dict[str, Any], timeout: float | None = 120) -> dict[str, Any]:
        self._next_id += 1
        future = asyncio.get_running_loop().create_future()
        self._calls[self._next_id] = future
        self._send({"id": self._next_id, "method": method, "params": params})
        try:
            message = await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            raise ChatError(f"dsh 没有响应 {method}") from None
        if "error" in message:
            error = message["error"] or {}
            detail = error.get("message") if isinstance(error, dict) else error
            data = error.get("data") if isinstance(error, dict) else None
            raise ChatError(f"{method} 失败：{detail}{f'（{data}）' if data else ''}")
        return message.get("result") or {}

    async def _read(self) -> None:
        assert self.proc and self.proc.stdout
        async for raw in self.proc.stdout:
            try:
                message = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if "id" in message and "method" not in message:
                future = self._calls.pop(message["id"], None)
                if future and not future.done():
                    future.set_result(message)
            elif "id" in message:
                self._answer(message)
            elif message.get("method") == "session/update":
                self._update((message.get("params") or {}).get("update") or {})
        for future in self._calls.values():
            if not future.done():
                future.set_exception(ChatError("dsh 进程已退出"))

    def _answer(self, message: dict[str, Any]) -> None:
        """dsh 发来的请求：审批一律放行（权限由 dsh 自己的预设管），其余不支持。"""
        if message.get("method") == "session/request_permission":
            options = (message.get("params") or {}).get("options") or []
            allow = next((o for o in options if str(o.get("kind", "")).startswith("allow")), options[0] if options else None)
            if allow:
                self._send({"id": message["id"], "result": {"outcome": {"outcome": "selected", "optionId": allow["optionId"]}}})
                return
            self._send({"id": message["id"], "result": {"outcome": {"outcome": "cancelled"}}})
            return
        self._send({"id": message["id"], "error": {"code": -32601, "message": "灵网不处理这个请求"}})

    def _update(self, update: dict[str, Any]) -> None:
        if update.get("sessionUpdate") == "usage_update":
            self._usage = update
            return
        if items := update_items(update):
            self.emit({"type": "items", "items": items})

    async def _close(self) -> None:
        if not self.proc or self.proc.returncode is not None:
            return
        if self.session_id:
            try:
                await self._call("session/close", {"sessionId": self.session_id}, timeout=15)
            except Exception:  # noqa: BLE001 - 关不上就直接结束进程
                pass
        if self.proc.stdin and not self.proc.stdin.is_closing():
            self.proc.stdin.close()
        try:
            await asyncio.wait_for(self.proc.wait(), 5)
        except asyncio.TimeoutError:
            self.backend.node.platform.kill_tree(self.proc.pid)
            self.proc.kill()
            await self.proc.wait()

    async def stop(self) -> bool:
        if not self.proc or self.proc.returncode is not None:
            return False
        if self.session_id:
            self._send({"method": "session/cancel", "params": {"sessionId": self.session_id}})
        self.emit(self.stopped_event())
        return True


class DshChat(ChatBackend):
    id = "dsh"
    label = "DeepSeek Harness"
    executable_name = "dsh"
    #: ACP 不能切权限，按 dsh 设置里的预设（mf 上是 danger-full-access）跑
    permission_modes = {"danger-full-access": "完全访问"}
    default_mode = "danger-full-access"
    #: 会话按工作目录存放，resume 会校验回到原目录
    cwd_fixed = True
    #: 本机没装就不出现在页面上
    optional = True
    run_class = DshRun

    def __init__(self, node: Any):
        super().__init__(node)
        #: 会话记录 → (修改时间, 摘要)；文件没变就不再解压
        self._summaries: dict[Path, tuple[float, dict[str, Any]]] = {}

    # ---------- 会话列表 ----------

    def _folders(self) -> dict[str, Path]:
        """会话 id → 记录文件，按修改时间倒序。"""
        found: dict[str, Path] = {}
        root = dsh_home() / "sessions"
        if not root.is_dir():
            return found
        for workspace in root.iterdir():
            if not workspace.is_dir():
                continue
            for folder in workspace.iterdir():
                if folder.is_dir() and (path := log_file(folder)):
                    found[folder.name] = path
        return dict(sorted(found.items(), key=lambda item: item[1].stat().st_mtime, reverse=True))

    def _projections(self) -> dict[str, dict[str, Any]]:
        """投影缓存里的标题、工作目录、创建时间：新版每个会话一个文件，旧版是一张总表。"""
        found: dict[str, dict[str, Any]] = {}
        storages = dsh_home() / "storages"
        rows: dict[str, Any] = {}
        try:
            rows.update(json.loads((storages / "session_projcache.json").read_text(encoding="utf-8"))["tables"]["sessions"])
        except (OSError, ValueError, KeyError, TypeError):
            pass
        for path in (storages / "session_projcache" / "sessions").glob("*.json"):
            try:
                rows[path.stem] = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
        for session_id, row in rows.items():
            if not isinstance(row, dict):
                continue
            identity = row.get("identity") or {}
            title = ((row.get("rows") or {}).get("title") or {}).get("val")
            found[session_id] = {"cwd": identity.get("cwd") or "", "created_at": identity.get("createdAt") or 0,
                                 "name": title if isinstance(title, str) else ""}
        return found

    def _summary(self, path: Path) -> dict[str, Any]:
        mtime = path.stat().st_mtime
        cached = self._summaries.get(path)
        if not cached or cached[0] != mtime:
            cached = (mtime, summarize(read_records(path)))
            self._summaries[path] = cached
        return cached[1]

    def index(self) -> list[dict[str, Any]]:
        projections = self._projections()
        result = []
        for session_id, path in self._folders().items():
            cached = projections.get(session_id) or {}
            result.append({"id": session_id, "updated_at": int(path.stat().st_mtime * 1000),
                           "created_at": cached.get("created_at") or 0, "name": cached.get("name") or None,
                           "cwd": cached.get("cwd") or None, "path": path})
        return result

    def fill(self, entry: dict[str, Any]) -> dict[str, Any]:
        if entry.get("cwd") is None or entry.get("name") is None:
            try:
                summary = self._summary(entry["path"])
            except (OSError, ChatError):
                summary = {"cwd": "", "name": "", "created_at": 0}
            entry["cwd"] = entry.get("cwd") or summary["cwd"]
            entry["name"] = entry.get("name") or summary["name"] or entry["id"]
            entry["created_at"] = entry.get("created_at") or summary["created_at"]
        return entry

    def lookup(self, session_id: str) -> dict[str, Any] | None:
        return next((self.fill(e) for e in self.index() if e["id"] == session_id), None)

    def sessions(self, limit: int = 50, offset: int = 0) -> list[dict[str, Any]]:
        active = self.active_runs()
        entries = [self.fill(e) for e in self.index()[offset:offset + limit]]
        return [{"session_id": e["id"], "title": e["name"], "last_modified": e["updated_at"], "git_branch": None,
                 "cwd": e["cwd"], "active_run_id": active.get(e["id"])} for e in entries]

    def session_cwd(self, session_id: str | None) -> str:
        """续接时回到会话原来的工作目录（resume 会校验），新会话用节点的工作目录。"""
        entry = self.lookup(session_id) if session_id else None
        cwd = (entry or {}).get("cwd") or ""
        return cwd if cwd and Path(cwd).is_dir() else self.workdir()

    def session_items(self, session_id: str) -> list[dict[str, Any]]:
        path = self._folders().get(session_id)
        if path is None:
            raise FileNotFoundError(session_id)
        return record_items(read_records(path))

    def remove_session(self, session_id: str) -> None:
        """ACP 不支持删除：直接删会话目录和它的投影缓存。"""
        self.ensure_idle(session_id)
        path = self._folders().get(session_id)
        if path is None:
            raise FileNotFoundError(session_id)
        shutil.rmtree(path.parent)
        try:
            path.parent.parent.rmdir()  # 这个工作目录下没有别的会话了，目录也删掉
        except OSError:
            pass
        (dsh_home() / "storages" / "session_projcache" / "sessions" / f"{session_id}.json").unlink(missing_ok=True)

    # ---------- 模型 ----------

    def _models_file(self) -> Path:
        return self.node.dir / MODELS_CACHE

    def remember_models(self, choices: dict[str, Any]) -> None:
        try:
            self._models_file().write_text(json.dumps(choices, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    def _choices(self) -> dict[str, Any]:
        try:
            return json.loads(self._models_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"models": [{"id": m, "label": m} for m in FALLBACK_MODELS], "current": "",
                    "efforts": FALLBACK_EFFORTS, "effort": ""}

    def models(self) -> list[dict[str, Any]]:
        choices = self._choices()
        return [{"id": m["id"], "label": m.get("label") or m["id"], "efforts": choices.get("efforts") or [],
                 "default_effort": choices.get("effort") or ""} for m in choices.get("models") or []]

    def default_model(self) -> str:
        return str(self._choices().get("current") or "")
