"""会话、轮次与消息存储：灵网自带一个 SQLite 库，不依赖宿主的数据库。"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
import uuid
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS terminal_requests (
    request_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT NOT NULL DEFAULT 'null'
);
-- 发件箱：发给任一会话（终端里的 CC、网页上的 CC / Codex……）的消息先落在这里，后台按顺序一条一条派发：
-- 会话空闲才发下一条，每条各成一轮；「引导」的立刻并入正在跑的这一轮。灵网重启、页面刷新都不丢。
-- channel：terminal 往终端里打字（pid 跟上同一进程里 /clear 换出的新会话 id），chat 由灵网开一轮本机对话。
CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    pid INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    attachments TEXT NOT NULL DEFAULT '[]',
    options TEXT NOT NULL DEFAULT '{}',
    steer INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    request_id TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    record_offset INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    sent_at REAL NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);
-- 手动停止过的会话：队列暂停，点「继续」才往下发
CREATE TABLE IF NOT EXISTS outbox_paused (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    PRIMARY KEY (ai, session_id)
);
-- 开了「AI 调度」的会话：队列每变一次就重新排程，下一条按最新规划发（见 planner.py）
CREATE TABLE IF NOT EXISTS outbox_autoplan (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- 排程用的模型设置（JSON：model、resource、effort），开的时候页面传来
    settings TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (ai, session_id)
);
-- 「会话」网页组：网页上新建或在历史里追问过、还没关闭的本机对话会话；position 是用户拖动的顺序。
CREATE TABLE IF NOT EXISTS web_sessions (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    position REAL NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (ai, session_id)
);
-- 嵌在别的页面里的会话（如 CodeHub 读论文的讨论栏）：不进网页组，留在历史里，接替、续跑也不进。
CREATE TABLE IF NOT EXISTS embedded_sessions (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (ai, session_id)
);
-- 网页组的自定义分组：只是界面上分开放，会话本身都是网页组的；web_sessions.folder 为空即默认「网页」组。
CREATE TABLE IF NOT EXISTS web_folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    position REAL NOT NULL
);
-- 网页各分组的排序方式（folder 为空即默认「网页」组）：没有记录按创建顺序（可拖动），updated 按更新时间倒序。
CREATE TABLE IF NOT EXISTS web_folder_sorts (
    folder TEXT PRIMARY KEY,
    sort TEXT NOT NULL
);
-- 灵网显示名按 AI + 会话 id 保存，任何组都可改；不改写 CC / Codex 自己的记录文件。
CREATE TABLE IF NOT EXISTS session_names (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (ai, session_id)
);
-- 会话最后在页面上看过的时间（毫秒）：之后才跑完的回复在会话栏标蓝点「待阅读」；各浏览器共用。
CREATE TABLE IF NOT EXISTS session_reads (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (ai, session_id)
);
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
-- 正在跑的本机对话轮次（网页会话的 CC / Codex）：只在内存里跑，记一份给宿主的热重载看（busy_in），pid 是跑它的灵网进程。
CREATE TABLE IF NOT EXISTS chat_runs (
    run_id TEXT PRIMARY KEY,
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    pid INTEGER NOT NULL,
    started_at REAL NOT NULL
);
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


def _encode_outbox(fields: dict[str, Any]) -> dict[str, Any]:
    out = dict(fields)
    for key in ("attachments", "options"):
        if key in out:
            out[key] = json.dumps(out[key], ensure_ascii=False)
    if "steer" in out:
        out["steer"] = int(bool(out["steer"]))
    return out


def _outbox_row(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    item = dict(row)
    item["attachments"] = json.loads(item["attachments"] or "[]")
    item["options"] = json.loads(item["options"] or "{}")
    item["steer"] = bool(item["steer"])
    return item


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
        try:  # 跑它的灵网进程已退出的不算（没收尾就被杀的残留）
            chats = sum(1 for (pid,) in db.execute("SELECT pid FROM chat_runs") if pid_alive(pid))
        except sqlite3.OperationalError:  # 旧库还没有这张表
            chats = 0
    return turns + messages + chats


def pid_alive(pid: int) -> bool:
    """进程是否还在（不区分是否同一程序；pid 复用的极小概率按"还活着"处理，宁可不抢）。"""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # 拒绝访问：进程在，只是不让查
        try:
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code))
            return not ok or code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(handle))
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def owner_alive(owner: str) -> bool:
    """owner 形如 "pid:随机串"；空（升级前的旧记录）视为无主。"""
    pid = owner.split(":", 1)[0]
    return pid.isdigit() and pid_alive(int(pid))


#: 发件箱的排序键：拖动过的按 position，旧行（position 为 0）按加入时间
_OUTBOX_ORDER = "CASE WHEN position > 0 THEN position ELSE created_at END"

class Store:
    def __init__(self, path: Path):
        self.path = path
        #: 本 Store 实例（≈ 本进程里的这个灵网）的执行者标识：轮次和传输由谁执行就记谁，
        #: 别的进程（如测试、脚本导入宿主应用）启动时据此不去抢活着的执行者手里的活。
        self.owner = f"{os.getpid()}:{uuid.uuid4().hex[:12]}"
        with self._connect() as db:
            db.executescript(SCHEMA)
            # Keep old receipts readable; never guess the provider of an old thread.
            for table, fields in {
                "sessions": {"runtime_threads": "TEXT NOT NULL DEFAULT '{}'", "peer_ref": "TEXT NOT NULL DEFAULT ''"},
                "turns": {"runtime": "TEXT NOT NULL DEFAULT ''", "model": "TEXT NOT NULL DEFAULT ''",
                          "owner": "TEXT NOT NULL DEFAULT ''"},
                "messages": {"owner": "TEXT NOT NULL DEFAULT ''"},
                "web_sessions": {"folder": "TEXT NOT NULL DEFAULT ''"},
                "chat_runs": {"options": "TEXT NOT NULL DEFAULT '{}'"},
                # 发件箱的顺序（用户可拖动）；旧行为 0，按加入时间排
                "outbox": {"position": "REAL NOT NULL DEFAULT 0"},
            }.items():
                existing = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                for name, declaration in fields.items():
                    if name not in existing:
                        db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {declaration}")
            # 旧版终端显示名（只有 CC 会话）并入按 AI 区分的显示名表；旧表留着不删，重复执行无副作用。
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_names'").fetchone():
                db.execute("INSERT OR IGNORE INTO session_names(ai, session_id, name) "
                           "SELECT 'claude-code', session_id, name FROM terminal_names")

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

    def web_sessions(self) -> list[dict[str, Any]]:
        """网页组，按用户拖动的顺序。"""
        return self._all('SELECT ai, session_id, created_at, folder FROM web_sessions ORDER BY position, created_at')

    def add_web_session(self, ai: str, session_id: str, folder: str = '') -> None:
        """登记进网页组（folder 为分组 id），排最后；已登记的不动顺序和分组。"""
        with self._connect() as conn:
            conn.execute('INSERT OR IGNORE INTO web_sessions(ai, session_id, position, created_at, folder) '
                         'SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ?, ? FROM web_sessions',
                         (ai, session_id, time.time(), folder))

    def mark_embedded(self, ai: str, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute('INSERT OR IGNORE INTO embedded_sessions(ai, session_id, created_at) VALUES (?, ?, ?)',
                         (ai, session_id, time.time()))
            conn.execute('DELETE FROM web_sessions WHERE ai=? AND session_id=?', (ai, session_id))

    def is_embedded(self, ai: str, session_id: str) -> bool:
        return bool(self._all('SELECT 1 FROM embedded_sessions WHERE ai=? AND session_id=?', ai, session_id))

    def move_web_session(self, ai: str, session_id: str, folder: str) -> None:
        """挪到另一个分组的最后；没登记的先登记。"""
        with self._connect() as conn:
            conn.execute('INSERT OR IGNORE INTO web_sessions(ai, session_id, position, created_at, folder) '
                         'VALUES (?, ?, 0, ?, ?)', (ai, session_id, time.time(), folder))
            conn.execute('UPDATE web_sessions SET folder=?, position=(SELECT COALESCE(MAX(position), 0) + 1 FROM web_sessions) '
                         'WHERE ai=? AND session_id=?', (folder, ai, session_id))

    def web_folders(self) -> list[dict[str, Any]]:
        return self._all('SELECT id, name FROM web_folders ORDER BY position')

    def web_folder_sorts(self) -> dict[str, str]:
        return {row['folder']: row['sort'] for row in self._all('SELECT folder, sort FROM web_folder_sorts')}

    def set_web_folder_sort(self, folder: str, sort: str) -> None:
        with self._connect() as conn:
            if sort == 'created':
                conn.execute('DELETE FROM web_folder_sorts WHERE folder=?', (folder,))
            else:
                conn.execute('INSERT OR REPLACE INTO web_folder_sorts(folder, sort) VALUES (?, ?)', (folder, sort))

    def add_web_folder(self, name: str) -> str:
        folder = uuid.uuid4().hex[:12]
        with self._connect() as conn:
            conn.execute('INSERT INTO web_folders(id, name, position) '
                         'SELECT ?, ?, COALESCE(MAX(position), 0) + 1 FROM web_folders', (folder, name))
        return folder

    def rename_web_folder(self, folder: str, name: str) -> bool:
        with self._connect() as conn:
            return conn.execute('UPDATE web_folders SET name=? WHERE id=?', (name, folder)).rowcount > 0

    def remove_web_folder(self, folder: str) -> None:
        """删分组：里面的会话回到默认「网页」组，不关闭。"""
        with self._connect() as conn:
            conn.execute("UPDATE web_sessions SET folder='' WHERE folder=?", (folder,))
            conn.execute('DELETE FROM web_folders WHERE id=?', (folder,))
            conn.execute('DELETE FROM web_folder_sorts WHERE folder=?', (folder,))

    def order_web_folders(self, ids: list[str]) -> None:
        rank = {fid: index for index, fid in enumerate(dict.fromkeys(ids))}
        rows = sorted(self.web_folders(), key=lambda row: rank.get(row['id'], len(rank)))
        with self._connect() as conn:
            conn.executemany('UPDATE web_folders SET position=? WHERE id=?', [(i + 1, row['id']) for i, row in enumerate(rows)])

    def remove_web_session(self, ai: str, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute('DELETE FROM web_sessions WHERE ai=? AND session_id=?', (ai, session_id))

    def replace_web_session(self, ai: str, old: str, new: str) -> None:
        """新会话顶替旧会话在网页组的位置（接替用），旧会话移出网页组。"""
        with self._connect() as conn:
            row = conn.execute('SELECT position, folder FROM web_sessions WHERE ai=? AND session_id=?', (ai, old)).fetchone()
            conn.execute('DELETE FROM web_sessions WHERE ai=? AND session_id=?', (ai, old))
            if row is None:
                conn.execute('INSERT OR IGNORE INTO web_sessions(ai, session_id, position, created_at) '
                             'SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ? FROM web_sessions', (ai, new, time.time()))
            else:
                conn.execute('INSERT OR REPLACE INTO web_sessions(ai, session_id, position, created_at, folder) '
                             'VALUES (?, ?, ?, ?, ?)', (ai, new, row[0], time.time(), row[1]))

    def order_web_sessions(self, ids: list[str]) -> None:
        """按给出的会话 id 重排网页组；没列出的保持原相对顺序排在后面。"""
        rank = {sid: index for index, sid in enumerate(dict.fromkeys(ids))}
        rows = self.web_sessions()
        rows.sort(key=lambda row: rank.get(row['session_id'], len(rank)))
        with self._connect() as conn:
            conn.executemany('UPDATE web_sessions SET position=? WHERE ai=? AND session_id=?',
                             [(index + 1, row['ai'], row['session_id']) for index, row in enumerate(rows)])

    def session_names(self) -> dict[tuple[str, str], str]:
        return {(row['ai'], row['session_id']): row['name'] for row in self._all('SELECT ai, session_id, name FROM session_names')}

    def add_chat_run(self, run_id: str, ai: str, session_id: str | None, options: dict[str, Any] | None = None) -> None:
        """options：这一轮的设置（permission_mode、model、effort、cwd、resource），重启后续跑照原样开。"""
        with self._connect() as conn:
            conn.execute('INSERT OR REPLACE INTO chat_runs(run_id, ai, session_id, pid, started_at, options) VALUES (?, ?, ?, ?, ?, ?)',
                         (run_id, ai, session_id or '', os.getpid(), time.time(), json.dumps(options or {}, ensure_ascii=False)))

    def set_chat_run_session(self, run_id: str, session_id: str) -> None:
        """新会话拿到 id、接替换了新会话：跟着改，重启后续跑才找得到会话。"""
        with self._connect() as conn:
            conn.execute('UPDATE chat_runs SET session_id=? WHERE run_id=?', (session_id, run_id))

    def remove_chat_run(self, run_id: str) -> None:
        with self._connect() as conn:
            conn.execute('DELETE FROM chat_runs WHERE run_id=?', (run_id,))

    def clear_dead_chat_runs(self) -> list[dict[str, Any]]:
        """启动时清掉已退出的灵网进程留下的记录，返回这些被打断的轮次（ai、session_id、started_at、options）。"""
        with self._connect() as conn:
            rows = conn.execute('SELECT run_id, ai, session_id, pid, started_at, options FROM chat_runs').fetchall()
            dead = [row for row in rows if not pid_alive(row[3])]
            conn.executemany('DELETE FROM chat_runs WHERE run_id=?', [(row[0],) for row in dead])
        result = []
        for run_id, ai, session_id, _, started_at, options in dead:
            try:
                parsed = json.loads(options or '{}')
            except json.JSONDecodeError:
                parsed = {}
            result.append({"run_id": run_id, "ai": ai, "session_id": session_id, "started_at": started_at, "options": parsed})
        return result

    def session_reads(self) -> dict[tuple[str, str], int]:
        return {(row['ai'], row['session_id']): row['read_at'] for row in self._all('SELECT ai, session_id, read_at FROM session_reads')}

    def mark_session_read(self, ai: str, session_id: str, read_at: int, only_new: bool = False) -> None:
        """记下看过的时间；only_new：只在没有记录时写（第一次见到的会话以此为起点，之前跑完的不算待阅读）。"""
        with self._connect() as conn:
            conn.execute('INSERT INTO session_reads(ai, session_id, read_at) VALUES (?, ?, ?) ON CONFLICT(ai, session_id) DO '
                         + ('NOTHING' if only_new else 'UPDATE SET read_at=max(read_at, excluded.read_at)'), (ai, session_id, read_at))

    def rename_session(self, ai: str, session_id: str, name: str) -> None:
        with self._connect() as conn:
            conn.execute('INSERT INTO session_names(ai, session_id, name) VALUES (?, ?, ?) '
                         'ON CONFLICT(ai, session_id) DO UPDATE SET name=excluded.name', (ai, session_id, name))

    def claim_terminal_request(self, request_id: str, fingerprint: str) -> dict[str, Any]:
        """原子认领一次提交；先落盘再写终端，重启/超时不能重放不确定的按键。"""
        with self._connect() as conn:
            inserted = conn.execute('INSERT INTO terminal_requests(request_id, fingerprint, status) VALUES (?, ?, ?) '
                                    'ON CONFLICT(request_id) DO NOTHING', (request_id, fingerprint, 'pending')).rowcount
            # 上次在输入前就失败了（failed）的，重新认领
            inserted = inserted or conn.execute("UPDATE terminal_requests SET status='pending' WHERE request_id=? "
                                                "AND fingerprint=? AND status='failed'", (request_id, fingerprint)).rowcount
            row = dict(conn.execute('SELECT * FROM terminal_requests WHERE request_id=?', (request_id,)).fetchone())
        if row['fingerprint'] != fingerprint:
            raise ValueError('同一提交编号不能对应不同消息')
        return {**row, 'status': 'new' if inserted else row['status'], 'result': json.loads(row['result'])}

    def finish_terminal_request(self, request_id: str, status: str, result: Any = None) -> None:
        with self._connect() as conn:
            conn.execute('UPDATE terminal_requests SET status=?, result=? WHERE request_id=?',
                         (status, json.dumps(result, ensure_ascii=False), request_id))

    # ---------- 发件箱 ----------

    def add_outbox(self, **fields: Any) -> dict[str, Any]:
        now = time.time()
        row = {"id": uuid.uuid4().hex, "request_id": uuid.uuid4().hex, "state": "pending", "created_at": now,
               "updated_at": now, "position": now, **fields}
        row = _encode_outbox(row)
        with self._connect() as db:
            db.execute(f"INSERT OR IGNORE INTO outbox ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                       tuple(row.values()))
        return self.get_outbox(row["id"])  # type: ignore[return-value]

    def get_outbox(self, item_id: str) -> dict[str, Any] | None:
        with self._connect() as db:
            return _outbox_row(db.execute("SELECT * FROM outbox WHERE id=?", (item_id,)).fetchone())

    def list_outbox(self, ai: str | None = None, session_id: str | None = None) -> list[dict[str, Any]]:
        sql, params = "SELECT * FROM outbox", ()
        if ai is not None:
            sql, params = sql + " WHERE ai=? AND session_id=?", (ai, session_id)
        with self._connect() as db:
            rows = db.execute(sql + f" ORDER BY {_OUTBOX_ORDER}, rowid", params).fetchall()
        return [_outbox_row(row) for row in rows]  # type: ignore[misc]

    def reorder_outbox(self, item_ids: list[str]) -> None:
        """按给出的顺序重排这几条：把它们原有的位置值重新分配，不动夹在中间的其他条，也不算编辑（不改 updated_at）。"""
        if not item_ids:
            return
        with self._connect() as db:
            marks = ", ".join("?" * len(item_ids))
            keys = sorted(key for key, in db.execute(f"SELECT {_OUTBOX_ORDER} FROM outbox WHERE id IN ({marks})", item_ids))
            if len(keys) != len(set(item_ids)):
                raise LookupError("队列已经变了")
            db.executemany("UPDATE outbox SET position=? WHERE id=?", list(zip(keys, item_ids)))

    def update_outbox(self, item_id: str, **fields: Any) -> None:
        fields = _encode_outbox({**fields, "updated_at": time.time()})
        with self._connect() as db:
            db.execute(f"UPDATE outbox SET {', '.join(f'{k}=?' for k in fields)} WHERE id=?", (*fields.values(), item_id))

    def move_outbox(self, ai: str, old: str, new: str, pid: int | None = None) -> None:
        """排队的消息跟着会话走：/clear、续流接替、换新后转到新会话 id（终端的同时换成新进程）。"""
        with self._connect() as db:
            if pid is None:
                db.execute("UPDATE outbox SET session_id=? WHERE ai=? AND session_id=?", (new, ai, old))
            else:
                db.execute("UPDATE outbox SET session_id=?, pid=? WHERE ai=? AND session_id=?", (new, pid, ai, old))
            db.execute("UPDATE OR IGNORE outbox_paused SET session_id=? WHERE ai=? AND session_id=?", (new, ai, old))
            db.execute("UPDATE OR IGNORE outbox_autoplan SET session_id=? WHERE ai=? AND session_id=?", (new, ai, old))

    def remove_outbox(self, item_id: str) -> None:
        with self._connect() as db:
            db.execute("DELETE FROM outbox WHERE id=?", (item_id,))

    def outbox_paused(self, ai: str, session_id: str) -> bool:
        with self._connect() as db:
            return bool(db.execute("SELECT 1 FROM outbox_paused WHERE ai=? AND session_id=?", (ai, session_id)).fetchone())

    def pause_outbox(self, ai: str, session_id: str, paused: bool) -> None:
        with self._connect() as db:
            if paused:
                db.execute("INSERT OR IGNORE INTO outbox_paused(ai, session_id) VALUES (?, ?)", (ai, session_id))
            else:
                db.execute("DELETE FROM outbox_paused WHERE ai=? AND session_id=?", (ai, session_id))

    def outbox_autoplan(self, ai: str, session_id: str) -> dict[str, str] | None:
        """开了 AI 调度就返回排程用的模型设置，没开返回 None。"""
        with self._connect() as db:
            row = db.execute("SELECT settings FROM outbox_autoplan WHERE ai=? AND session_id=?", (ai, session_id)).fetchone()
        return None if row is None else json.loads(row[0] or "{}")

    def set_outbox_autoplan(self, ai: str, session_id: str, on: bool, settings: dict[str, str] | None = None) -> None:
        with self._connect() as db:
            if on:
                db.execute("INSERT OR REPLACE INTO outbox_autoplan(ai, session_id, settings) VALUES (?, ?, ?)",
                           (ai, session_id, json.dumps(settings or {}, ensure_ascii=False)))
            else:
                db.execute("DELETE FROM outbox_autoplan WHERE ai=? AND session_id=?", (ai, session_id))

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
        row = {"id": uuid.uuid4().hex, "created_at": now, "updated_at": now, "owner": self.owner, **fields}
        self._insert("turns", row)
        return self.get_turn(row["id"])

    def update_turn(self, turn_id: str, **fields: Any) -> None:
        self._update("turns", turn_id, {"updated_at": time.time(), **fields})

    def mark_turn_stopping(self, turn_id: str) -> None:
        """只更新活跃轮次，避免取消请求覆盖执行线程已经写下的终态。"""
        with self._connect() as db:
            db.execute("UPDATE turns SET stage_label = ?, updated_at = ? "
                       "WHERE id = ? AND status IN ('pending', 'running')",
                       ("正在停止", time.time(), turn_id))

    def get_turn(self, turn_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM turns WHERE id = ?", turn_id)

    def list_turns(self, session_id: str) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM turns WHERE session_id = ? ORDER BY created_at", session_id)

    def turn_by_request_id(self, request_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM turns WHERE json_extract(context, '$.request_id') = ? ORDER BY created_at LIMIT 1",
                         request_id)

    def unfinished_turns(self) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM turns WHERE status IN ('pending', 'running')")

    def claim_turn(self, turn_id: str, expected_owner: str, **fields: Any) -> bool:
        """原子认领未结束的轮次：只有 owner 仍是读到时的那个才改成本实例，多个进程同时续跑只有一个成功。"""
        fields = _encode({"updated_at": time.time(), **fields, "owner": self.owner})
        with self._connect() as db:
            return db.execute(f"UPDATE turns SET {', '.join(f'{k} = ?' for k in fields)} "
                              "WHERE id = ? AND owner = ? AND status IN ('pending', 'running')",
                              (*fields.values(), turn_id, expected_owner)).rowcount == 1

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
        row = {"id": uuid.uuid4().hex, "created_at": now, "updated_at": now, "owner": self.owner, **fields}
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

    def claim_message(self, message_id: str, expected_owner: str, **fields: Any) -> bool:
        """同 claim_turn：只收尾无主的传输，且只收尾一次。"""
        fields = _encode({"updated_at": time.time(), **fields, "owner": self.owner})
        with self._connect() as db:
            return db.execute(f"UPDATE messages SET {', '.join(f'{k} = ?' for k in fields)} "
                              f"WHERE id = ? AND owner = ? AND status IN {ACTIVE_MESSAGE_STATUSES}",
                              (*fields.values(), message_id, expected_owner)).rowcount == 1

    def active_messages(self) -> list[dict[str, Any]]:
        return self._all(f"SELECT * FROM messages WHERE status IN {ACTIVE_MESSAGE_STATUSES}")
