"""会话与轮次存储：灵网自带一个 SQLite 库，不依赖宿主的数据库。"""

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
"""
JSON_FIELDS = ("requester", "context", "result_report")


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


class Store:
    def __init__(self, path: Path):
        self.path = path
        with self._connect() as db:
            db.executescript(SCHEMA)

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

    def unfinished_turns(self) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM turns WHERE status IN ('pending', 'running')")
