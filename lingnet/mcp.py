"""灵网 MCP 服务（stdio）：把“联系其他设备”的能力交给本机 AI 运行时，令牌只在本进程内使用。

由节点在启动运行时时拉起：python -m lingnet.mcp --data-dir <灵网数据目录>；
环境变量 LINGNET_TRACE 携带当前调用链，向外发出的请求跳数加一。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

from lingnet.config import ConfigStore
from lingnet.errors import LingnetError, PeerError
from lingnet.messaging import Messenger
from lingnet.peers import PeerClient, transient
from lingnet.store import Store

SERVER_INFO = {"name": "lingnet", "version": "0.1"}
DEFAULT_PROTOCOL = "2025-06-18"
TRACE_KEY = "_lingnet"
#: 同一话题隔了这么久再联系就开新会话（话题名显式给出的不受限）
LINK_IDLE_SECONDS = 2 * 3600

TOOLS = [
    {
        "name": "list_peers",
        "description": "列出灵网中已连接的其他设备（名称、职责、状态），决定该找谁。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "ask_peer",
        "description": "向另一台设备的 AI 主体发消息并等待它的回复（对方 AI 的原话）。同一件事的后续消息自动接续对方的同一会话，"
                       "对方记得前文，不用重复背景；另起一件并行的事时给 topic 起个名，想彻底重开传 new。"
                       "首次联系时对方看不到你的上下文，要写清目标、具体路径、期望结果。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "peer": {"type": "string", "description": "设备名称或 id（见 list_peers）"},
                "instruction": {"type": "string"},
                "request_type": {"type": "string", "enum": ["ask", "diagnose", "delegate", "repair"],
                                 "description": "只读询问 ask，排查 diagnose，委托修改 delegate，修复 repair"},
                "topic": {"type": "string", "description": "话题名：同一话题接续对方同一会话，不同话题各开一个，可并行"},
                "new": {"type": "boolean", "description": "不接续，开新会话（之后该话题接续新会话）"},
                "session_id": {"type": "string", "description": "直接指定对方的会话 id（一般不用，按话题自动接续）"},
                "runtime": {"type": "string", "description": "仅本次使用的对端运行时，如 codex、claude-code；省略用对端默认值"},
                "model": {"type": "string", "description": "仅本次使用的模型；切换运行时且省略时使用该运行时自身默认值"},
                "wait_seconds": {"type": "integer", "description": "这次最多等多少秒，默认 600；0 只提交不等。没等到也不影响对方继续执行，用 get_turn 接着等"},
            },
            "required": ["peer", "instruction"],
        },
    },
    {
        "name": "get_turn",
        "description": "查询之前发给某台设备的一轮请求的状态与回复；给 wait_seconds 则等到它结束（最多该秒数）。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "turn_id": {"type": "string"},
                           "wait_seconds": {"type": "integer", "description": "最多等待秒数，默认 0 即只查不等"}},
            "required": ["peer", "turn_id"],
        },
    },
    {
        "name": "cancel_turn",
        "description": "强制打断之前发给某台设备、仍在执行的一轮请求（对方的 AI 进程会被结束）。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "turn_id": {"type": "string"}},
            "required": ["peer", "turn_id"],
        },
    },
    {
        "name": "send_message",
        "description": "给另一台设备发一条消息（显示在对方「会话」历史的“工程”里并通知对方的人），不会让对方 AI 执行任务。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "text": {"type": "string"}},
            "required": ["peer", "text"],
        },
    },
    {
        "name": "send_file",
        "description": "把本机的文件或目录（自动打包 zip）发到另一台设备的收件目录，分块并行传输并校验，传完才返回。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "path": {"type": "string", "description": "本机绝对路径"},
                           "text": {"type": "string", "description": "附言，可不填"}},
            "required": ["peer", "path"],
        },
    },
    {
        "name": "fetch_file",
        "description": "从另一台设备取回文件或目录（目录由对方打包成 zip），存到本机收件目录，返回本机路径。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "path": {"type": "string", "description": "对方设备上的绝对路径"}},
            "required": ["peer", "path"],
        },
    },
    {
        "name": "run_command",
        "description": "在另一台设备上直接运行一条命令行（macOS/Linux 用登录 shell，Windows 用 PowerShell），等它结束，返回退出码和输出。"
                       "适合查看、整理文件这类确定的操作；需要对方判断、多步处理的事用 ask_peer。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "command": {"type": "string"},
                           "cwd": {"type": "string", "description": "工作目录，默认对方主目录"},
                           "timeout": {"type": "integer", "description": "秒，默认 120，至多 3600"}},
            "required": ["peer", "command"],
        },
    },
    {
        "name": "delete_file",
        "description": "删除另一台设备上的文件或目录：移进对方的回收站（原样保留、可恢复），返回删除记录。",
        "inputSchema": {
            "type": "object",
            "properties": {"peer": {"type": "string"}, "path": {"type": "string", "description": "对方设备上的绝对路径"}},
            "required": ["peer", "path"],
        },
    },
]


def local_ref(trace: dict[str, Any]) -> str:
    """本机这一方的会话 id：Claude Code / Codex 会话，或显式指定；都没有时用调用链 id（同一轮里的多次联系算一件事）。"""
    return (os.environ.get("LINGNET_LOCAL_REF") or os.environ.get("CLAUDE_CODE_SESSION_ID")
            or os.environ.get("CODEX_THREAD_ID") or str(trace.get("trace_id") or ""))


def turn_view(peer: str | None, turn: dict[str, Any], started: float | None = None) -> dict[str, Any]:
    """给 AI 看的精简结果：对方原话放 reply；旧对端的结构化字段有内容才带上。"""
    report = turn.get("result_report") or {}
    view = {"peer": peer, "session_id": turn.get("session_id"), "turn_id": turn.get("id"), "status": turn.get("status"),
            "runtime": turn.get("runtime"), "model": turn.get("model")}
    if turn.get("status") in ("pending", "running"):
        view["stage"] = turn.get("stage_label")
    else:
        view["reply"] = report.get("final_message") or report.get("summary") or turn.get("error_message") or ""
    for key in ("findings", "actions_taken", "not_verified", "suggested_next_steps"):
        if report.get(key):
            view[key] = report[key]
    if report.get("usage"):
        view["usage"] = report["usage"]
    if turn.get("started_at") and turn.get("finished_at"):
        view["seconds"] = round(turn["finished_at"] - turn["started_at"])
    elif started is not None:
        view["waited_seconds"] = round(time.monotonic() - started)
    return view


class Server:
    def __init__(self, data_dir: Path, trace: dict[str, Any]):
        self.data_dir = data_dir
        self.config = ConfigStore(data_dir)
        self.trace = trace
        self.local_ref = local_ref(trace)

    def _client(self, peer: dict[str, Any]) -> PeerClient:
        # 跨设备任务要扛住对端重启和网络抖动，临时错误多重试一会儿
        return PeerClient(peer["url"], peer["token"], retry_seconds=300)

    def list_peers(self) -> Any:
        return [{"peer": p.get("name") or p["id"], "id": p["id"], "node_id": p.get("node_id"), "status": p.get("status"),
                 "device_role": (p.get("manifest") or {}).get("device_role"),
                 "responsibilities": (p.get("manifest") or {}).get("responsibilities"),
                 "runtime": (p.get("manifest") or {}).get("configured_provider"), "notes": p.get("notes")}
                for p in self.config.peers()]

    def _store(self) -> Store:
        return Store(self.data_dir / "lingnet.db")

    def ask_peer(self, peer: str, instruction: str, request_type: str = "ask", session_id: str | None = None,
                 wait_seconds: int | None = 600, runtime: str | None = None, model: str | None = None,
                 topic: str = "", new: bool = False) -> Any:
        """本机会话 + 话题 → 对方会话 id 记在 links 表：首轮不带 id，对方回的会话 id 记下，之后自动接续。"""
        target = self.config.peer(peer)
        if target.get("node_id") and target["node_id"] == self.trace.get("origin"):
            raise PeerError("不要把请求转回调用链的发起设备，直接在报告里说明需要它补充什么")
        store = self._store()
        if not session_id and not new and self.local_ref:
            session_id = store.link(target["id"], self.local_ref, topic, None if topic else LINK_IDLE_SECONDS)
        node = self.config.node()
        body = {"requester": {"kind": "device", "id": node["node_id"], "display_name": node["display_name"] or node["node_id"],
                              "session": self.local_ref},
                "request_type": request_type, "instruction": instruction,
                "context": {TRACE_KEY: {**self.trace, "hops": int(self.trace.get("hops") or 0) + 1}},
                # 对方这个会话正有一轮在跑时，直接插进那一轮（新消息按你的节奏到达，不排队等它做完）
                "steer": True}
        client = self._client(target)
        body.update({k: v for k, v in {"runtime": runtime, "model": model}.items() if v is not None})
        started = time.monotonic()
        turn = client.send(body, session_id)
        if self.local_ref and turn.get("session_id"):
            store.save_link(target["id"], self.local_ref, topic, turn["session_id"])
        if wait_seconds is None or wait_seconds > 0:
            turn = client.wait(turn, timeout=None if wait_seconds is None else int(wait_seconds))
        return turn_view(target.get("name"), turn, started)

    def get_turn(self, peer: str, turn_id: str, wait_seconds: int | None = 0) -> Any:
        target = self.config.peer(peer)
        client, started = self._client(target), time.monotonic()
        turn = client.get_turn(turn_id)
        if wait_seconds is None or wait_seconds > 0:
            turn = client.wait(turn, timeout=None if wait_seconds is None else int(wait_seconds))
        return turn_view(target.get("name"), turn, started)

    def cancel_turn(self, peer: str, turn_id: str) -> Any:
        turn = self._client(self.config.peer(peer)).cancel_turn(turn_id)
        return {"session_id": turn.get("session_id"), "turn_id": turn.get("id"), "status": turn.get("status"),
                "stage_label": turn.get("stage_label")}

    def _messenger(self) -> Messenger:
        node = self.config.node()
        identity = {"kind": "device", "id": node["node_id"], "display_name": node["display_name"] or node["node_id"]}
        return Messenger(Store(self.data_dir / "lingnet.db"), self.config, self.data_dir, identity=lambda: identity)

    @staticmethod
    def _transfer_view(message: dict[str, Any]) -> dict[str, Any]:
        return {"status": message["status"], "file_name": message["file_name"], "size": message["file_size"],
                "local_path": message["file_path"], "error": message["error"] or None}

    def send_message(self, peer: str, text: str) -> Any:
        message = self._messenger().send_text(peer, text)
        return {"status": message["status"], "error": message["error"] or None}

    def send_file(self, peer: str, path: str, text: str = "") -> Any:
        return self._transfer_view(self._messenger().send_file(peer, path, text=text, background=False))

    def fetch_file(self, peer: str, path: str) -> Any:
        return self._transfer_view(self._messenger().fetch_file(peer, path, background=False))

    def run_command(self, peer: str, command: str, cwd: str = "", timeout: int = 120) -> Any:
        """对端支持就后台跑、长等待取结果（不受网关一分钟限制）；旧对端仍同步请求。"""
        timeout = max(1, min(int(timeout), 3600))
        client = self._client(self.config.peer(peer))
        body = {"command": command, "cwd": cwd, "timeout": timeout}
        if "exec_jobs" not in (client.manifest().get("capabilities") or []):
            return client.request("POST", "/exec", body, timeout=timeout + 30)
        job = client.request("POST", "/exec", {**body, "background": True})
        deadline = time.monotonic() + timeout + 120
        while job.get("status") == "running" and time.monotonic() < deadline:
            try:
                job = client.request("GET", f"/exec/{job['job_id']}", params={"wait": 40}, timeout=70)
            except PeerError as exc:
                if not transient(exc):
                    raise
                time.sleep(3)
        return job

    def delete_file(self, peer: str, path: str) -> Any:
        return self._client(self.config.peer(peer)).request("POST", "/files/delete", {"path": path}, timeout=600)

    def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        handler = {"list_peers": self.list_peers, "ask_peer": self.ask_peer, "get_turn": self.get_turn,
                   "cancel_turn": self.cancel_turn, "send_message": self.send_message, "send_file": self.send_file,
                   "fetch_file": self.fetch_file, "run_command": self.run_command, "delete_file": self.delete_file}.get(name)
        if handler is None:
            return {"content": [{"type": "text", "text": f"未知工具：{name}"}], "isError": True}
        try:
            result = handler(**arguments)
        except (PeerError, LingnetError, LookupError, TypeError) as exc:
            return {"content": [{"type": "text", "text": str(exc)}], "isError": True}
        return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=2)}]}

    def handle(self, message: dict[str, Any]) -> dict[str, Any] | None:
        method, params = message.get("method"), message.get("params") or {}
        if "id" not in message:
            return None  # 通知（如 notifications/initialized）无需回复
        if method == "initialize":
            result = {"protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL,
                      "capabilities": {"tools": {}}, "serverInfo": SERVER_INFO}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            result = self.call(params.get("name", ""), params.get("arguments") or {})
        elif method == "ping":
            result = {}
        else:
            return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": f"未知方法：{method}"}}
        return {"jsonrpc": "2.0", "id": message["id"], "result": result}

    def serve(self) -> None:
        # 协议按 UTF-8 收发；Windows 的默认编码不是 UTF-8，中文会乱码。
        for stream in (sys.stdin, sys.stdout):
            stream.reconfigure(encoding="utf-8")
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                response = self.handle(json.loads(line))
            except json.JSONDecodeError:
                response = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON 解析失败"}}
            if response is not None:
                sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
                sys.stdout.flush()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    args = parser.parse_args()
    try:
        trace = json.loads(os.environ.get("LINGNET_TRACE") or "{}")
    except json.JSONDecodeError:
        trace = {}
    Server(args.data_dir, trace if isinstance(trace, dict) else {}).serve()


if __name__ == "__main__":
    main()
