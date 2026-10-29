"""会话、轮次与消息存储：灵网自带一个 SQLite 库，不依赖宿主的数据库。"""

from __future__ import annotations

import json
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    peer_node_id TEXT NOT NULL DEFAULT '',
    peer_name TEXT NOT NULL DEFAULT '',
    requester_kind TEXT NOT NULL DEFAULT 'device',
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    last_turn_id TEXT,
    runtime_thread_id TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at);
CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    requester TEXT NOT NULL DEFAULT '{}',
    request_type TEXT NOT NULL DEFAULT 'ask',
    instruction TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    stage TEXT NOT NULL DEFAULT 'pending',
    stage_label TEXT NOT NULL DEFAULT '等待中',
    result_report TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    heartbeat_at REAL,
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id, created_at);
CREATE INDEX IF NOT EXISTS turns_status ON turns(status);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    -- 对话的另一方：对端节点 id（未知节点 id 时用对端名录里的 id）。
    peer_key TEXT NOT NULL,
    peer_name TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL,
    sender TEXT NOT NULL DEFAULT '{}',
    kind TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0,
    file_path TEXT NOT NULL DEFAULT '',
    sha256 TEXT NOT NULL DEFAULT '',
    done_bytes INTEGER NOT NULL DEFAULT 0,
    -- sending/sent/receiving/received/failed/cancelled
    status TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    read_at REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_peer ON messages(peer_key, created_at);
-- 本机发出去的会话：本机会话（如 Claude Code 会话 id）+ 话题 → 对方的会话 id，追问时自动接续。
CREATE TABLE IF NOT EXISTS links (
    peer_id TEXT NOT NULL,
    local_ref TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    peer_session_id TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (peer_id, local_ref, topic)
);
CREATE INDEX IF NOT EXISTS messages_status ON messages(status);
"""
JSON_FIELDS = ("requester", "context", "result_report", "sender", "runtime_threads")
ACTIVE_MESSAGE_STATUSES = ("sending", "receiving")


def _decode(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    item = dict(row)
    for key in JSON_FIELDS:
        if key in item:
            item[key] = json.loads(item[key] or "{}")
    return item


def _encode(fields: dict[str, Any]) -> dict[str, Any]:
    return {k: json.dumps(v, ensure_ascii=False) if k in JSON_FIELDS else v for k, v in fields.items()}


def busy_in(directory: Path) -> int:
    """进程外查询：灵网数据目录里未结束的接待轮次与进行中的传输数。

    给宿主的热重载/看门进程用——重载前查一下，非 0 就先推迟，免得 AI 改了被监视的源码、重启把自己这一轮杀掉。
    只读打开，不建库；目录或库不存在为 0。
    """
    path = Path(directory) / "lingnet.db"
    if not path.is_file():
        return 0
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5) as db:
        turns = db.execute("SELECT COUNT(*) FROM turns WHERE status IN ('pending', 'running')").fetchone()[0]
        messages = db.execute(f"SELECT COUNT(*) FROM messages WHERE status IN {ACTIVE_MESSAGE_STATUSES}").fetchone()[0]
    return turns + messages


class Store:
    def __init__(self, path: Path):
        self.path = path
        with self._connect() as db:
            db.executescript(SCHEMA)
            # Keep old receipts readable; never guess the provider of an old thread.
            for table, fields in {
                "sessions": {"runtime_threads": "TEXT NOT NULL DEFAULT '{}'", "peer_ref": "TEXT NOT NULL DEFAULT ''"},
                "turns": {"runtime": "TEXT NOT NULL DEFAULT ''", "model": "TEXT NOT NULL DEFAULT ''"},
            }.items():
                existing = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                for name, declaration in fields.items():
                    if name not in existing:
                        db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {declaration}")

    def _connect(self) -> sqlite3.Connection:
        # 轮次在后台线程执行，每次操作单独开连接。
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        return db

    def _insert(self, table: str, fields: dict[str, Any]) -> None:
        fields = _encode(fields)
        with self._connect() as db:
            db.execute(f"INSERT INTO {table} ({', '.join(fields)}) VALUES ({', '.join('?' * len(fields))})",
                       tuple(fields.values()))

    def _update(self, table: str, row_id: str, fields: dict[str, Any]) -> None:
        fields = _encode(fields)
        with self._connect() as db:
            db.execute(f"UPDATE {table} SET {', '.join(f'{k} = ?' for k in fields)} WHERE id = ?",
                       (*fields.values(), row_id))

    def _one(self, sql: str, *params: Any) -> dict[str, Any] | None:
        with self._connect() as db:
            return _decode(db.execute(sql, params).fetchone())

    def _all(self, sql: str, *params: Any) -> list[dict[str, Any]]:
        with self._connect() as db:
            return [_decode(row) for row in db.execute(sql, params).fetchall()]

    # ---------- 会话 ----------

    def create_session(self, **fields: Any) -> dict[str, Any]:
        now = time.time()
        row = {"id": uuid.uuid4().hex, "created_at": now, "updated_at": now, **fields}
        self._insert("sessions", row)
        return self.get_session(row["id"])

    def update_session(self, session_id: str, **fields: Any) -> None:
        self._update("sessions", session_id, {"updated_at": time.time(), **fields})

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM sessions WHERE id = ?", session_id)

    def list_sessions(self, limit: int = 30) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?", limit)

    # ---------- 轮次 ----------

    def create_turn(self, **fields: Any) -> dict[str, Any]:
        now = time.time()
        row = {"id": uuid.uuid4().hex, "created_at": now, "updated_at": now, **fields}
        self._insert("turns", row)
        return self.get_turn(row["id"])

    def update_turn(self, turn_id: str, **fields: Any) -> None:
        self._update("turns", turn_id, {"updated_at": time.time(), **fields})

    def get_turn(self, turn_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM turns WHERE id = ?", turn_id)

    def list_turns(self, session_id: str) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM turns WHERE session_id = ? ORDER BY created_at", session_id)

    def turn_by_request_id(self, request_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM turns WHERE json_extract(context, '$.request_id') = ? ORDER BY created_at LIMIT 1",
                         request_id)

    def unfinished_turns(self) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM turns WHERE status IN ('pending', 'running')")

    # ---------- 发出去的会话 ----------

    def link(self, peer_id: str, local_ref: str, topic: str = "", max_idle: float | None = None) -> str | None:
        """max_idle：上次联系超过这么多秒就不再接续（隔了很久多半是另一件事，接着用只会背着越来越长的上下文）。"""
        row = self._one("SELECT peer_session_id, updated_at FROM links WHERE peer_id = ? AND local_ref = ? AND topic = ?",
                        peer_id, local_ref, topic)
        if row is None or (max_idle is not None and time.time() - row["updated_at"] > max_idle):
            return None
        return row["peer_session_id"]

    def save_link(self, peer_id: str, local_ref: str, topic: str, peer_session_id: str) -> None:
        with self._connect() as db:
            db.execute("INSERT INTO links (peer_id, local_ref, topic, peer_session_id, updated_at) VALUES (?, ?, ?, ?, ?) "
                       "ON CONFLICT (peer_id, local_ref, topic) DO UPDATE SET peer_session_id = excluded.peer_session_id, "
                       "updated_at = excluded.updated_at", (peer_id, local_ref, topic, peer_session_id, time.time()))

    # ---------- 消息与文件 ----------

    def create_message(self, **fields: Any) -> dict[str, Any]:
        now = time.time()
        row = {"id": uuid.uuid4().hex, "created_at": now, "updated_at": now, **fields}
        self._insert("messages", row)
        return self.get_message(row["id"])

    def update_message(self, message_id: str, **fields: Any) -> None:
        self._update("messages", message_id, {"updated_at": time.time(), **fields})

    def add_progress(self, message_id: str, size: int) -> None:
        """并行传输各块各自累加进度，在库里原子加。"""
        with self._connect() as db:
            db.execute("UPDATE messages SET done_bytes = done_bytes + ?, updated_at = ? WHERE id = ?",
                       (size, time.time(), message_id))

    def get_message(self, message_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM messages WHERE id = ?", message_id)

    def list_messages(self, peer_key: str, limit: int = 100, before: float | None = None) -> list[dict[str, Any]]:
        """最近的 limit 条（按时间正序）；before 取更早的一页。"""
        rows = self._all("SELECT * FROM messages WHERE peer_key = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?",
                         peer_key, before if before is not None else float("inf"), limit)
        return rows[::-1]

    def conversations(self) -> list[dict[str, Any]]:
        return self._all(
            "SELECT peer_key, MAX(peer_name) AS peer_name, MAX(created_at) AS last_at, "
            "SUM(CASE WHEN direction = 'in' AND read_at IS NULL AND status = 'received' THEN 1 ELSE 0 END) AS unread "
            "FROM messages GROUP BY peer_key ORDER BY last_at DESC")

    def mark_read(self, peer_key: str) -> None:
        with self._connect() as db:
            db.execute("UPDATE messages SET read_at = ? WHERE peer_key = ? AND direction = 'in' AND read_at IS NULL",
                       (time.time(), peer_key))

    def active_messages(self) -> list[dict[str, Any]]:
        return self._all(f"SELECT * FROM messages WHERE status IN {ACTIVE_MESSAGE_STATUSES}")
