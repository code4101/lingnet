"""人工反馈：对本机对话、终端里的具体消息点赞 / 点踩，补问题类别、评论和期望做法，形成结构化学习样本。

- 消息身份：(ai, session_id, message_id)。message_id 取自 AI 自己会话记录里的消息 id（Claude Code 记录 uuid、
  Codex item id，见 chat/base.py 的 message_id），与页面上的显示顺序、分页无关；保存时回到会话记录里核实消息存在，
  并把这条消息与这一轮的提问 / 回答正文存成证据快照（之后会话被删、被压缩，样本仍完整）。
- 一条消息只有一条反馈：重复点赞、改评论都是更新同一条，不会产生重复样本；评价清空且没有任何文字时删除。
- 类别是可复用的词表（feedback_categories），反馈里存类别 key；改类别名不影响已有反馈，停用的类别不再出现在选单里。
- derived：由这条反馈派生出的规则 / 记忆 / skill 的引用（如 memory:frontend-check-layout.md），人工或后续归纳写入，
  原始反馈本身不被改写，两者可以互相追溯。本模块不把反馈自动写进任何提示词、记忆或 skill，也不发给模型供应商。
- 存在灵网数据目录的 feedback.db（独立于宿主数据库与会话库），导出为 JSONL，Claude Code 与 Codex 共用同一格式。
"""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from lingnet.errors import LingnetError

AIS = ("claude-code", "codex")
RATINGS = ("up", "down", "")
ROLES = {"text": "assistant", "user": "user"}
#: 证据快照里每段正文最多保留的字数。
SNAPSHOT_CHARS = 20000
TEXT_LIMIT = 10000
DEFAULT_CATEGORIES = [
    ("ui-not-clean", "前端设计不够简洁优雅", "界面堆砌、留白不当、控件多余、版式难看"),
    ("not-finished", "没做完就停", "留尾巴、把该自己做的事交还给人、以“要我做吗”收尾"),
    ("unverified", "没核实就下结论", "没跑测试、没看真实状态就说完成或下判断"),
    ("off-target", "没理解需求", "答非所问、偏离原意、把转述当成要求"),
    ("scope-creep", "擅自扩大范围", "做了没要求的功能、改了不该改的地方"),
    ("verbose", "啰嗦或无效文字", "重复说明、过程叙述、空占位文字"),
    ("broke-convention", "违反已有约定", "没遵守 AGENTS.md、记忆、skill 里写明的做法"),
    ("wrong-result", "结果错误", "代码、数据或结论本身不对"),
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS feedback_categories (
    key TEXT PRIMARY KEY,
    label TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    role TEXT NOT NULL,
    rating TEXT NOT NULL DEFAULT '',
    categories TEXT NOT NULL DEFAULT '[]',
    comment TEXT NOT NULL DEFAULT '',
    expected TEXT NOT NULL DEFAULT '',
    remark TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    snapshot TEXT NOT NULL DEFAULT '{}',
    derived TEXT NOT NULL DEFAULT '[]',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_updated ON feedback(updated_at);
CREATE INDEX IF NOT EXISTS feedback_session ON feedback(ai, session_id);
CREATE INDEX IF NOT EXISTS feedback_message ON feedback(ai, session_id, message_id);
CREATE TABLE IF NOT EXISTS favorites (
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    role TEXT NOT NULL,
    snapshot TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    PRIMARY KEY (ai, session_id, message_id)
);
CREATE INDEX IF NOT EXISTS favorites_created ON favorites(created_at);
-- 排队中的消息上写的评论：消息还没进会话记录，先挂在发件箱那条（outbox_id）上；
-- 发出去后按正文在会话记录里找到这条提问，再正式存成它的评论（bind_queued），这里删掉。
CREATE TABLE IF NOT EXISTS queued_comments (
    id TEXT PRIMARY KEY,
    outbox_id TEXT NOT NULL,
    ai TEXT NOT NULL,
    session_id TEXT NOT NULL,
    text TEXT NOT NULL,
    remark TEXT NOT NULL,
    tag TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS queued_comments_outbox ON queued_comments(outbox_id);
"""
JSON_FIELDS = ("categories", "snapshot", "derived")
#: 评论的分类标签默认值；用户可以改写成任意标签
DEFAULT_TAG = "评论"
TAG_LIMIT = 40
#: 一条评论可打多个标签，用逗号（中英文）或顿号隔开；存成英文逗号连接
_TAG_SPLIT = re.compile(r"[,，、]")
#: SQL 里把标签列规整成 ",a,b," 的样子，便于按单个标签匹配（兼容旧数据里的中文逗号、顿号）
_TAG_SQL = "(',' || REPLACE(REPLACE(REPLACE(tag, '，', ','), '、', ','), ' ', '') || ',') LIKE ?"


def split_tags(tag: str) -> list[str]:
    """标签文字拆成单个标签，去空、去重、保持顺序。"""
    return list(dict.fromkeys(t.strip() for t in _TAG_SPLIT.split(tag or "") if t.strip()))


def _count_tags(rows: list[tuple[str]]) -> list[tuple[str, int]]:
    """各单个标签被多少条评论用到（一条多标签的评论每个标签各算一次，合计可能超过评论数）。"""
    counts: dict[str, int] = {}
    for (tag,) in rows:
        for one in split_tags(tag):
            counts[one] = counts.get(one, 0) + 1
    return sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
ID_PATTERN = re.compile(r"[\w-]{1,80}")
MID_PATTERN = re.compile(r"[\w-]{1,120}(#\d{1,4})?")


def _clip(text: str, limit: int = SNAPSHOT_CHARS) -> str:
    return text if len(text) <= limit else f"{text[:limit]}…（截断，原文 {len(text)} 字）"


def _decode(row: sqlite3.Row) -> dict[str, Any]:
    item = dict(row)
    for key in JSON_FIELDS:
        item[key] = json.loads(item[key] or ("{}" if key == "snapshot" else "[]"))
    return item


# ---------- 从会话记录里找消息：与页面看到的历史条目同一套解析 ----------

def claude_items(session_id: str, claude_dir: Path) -> tuple[list[dict[str, Any]], str]:
    from lingnet.terminals import _record_items

    path = next(iter((claude_dir / "projects").glob(f"*/{session_id}.jsonl")), None)
    if path is None:
        raise LookupError("找不到这个 Claude Code 会话的记录")
    items, cwd = [], ""
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if isinstance(record, dict):
            cwd = cwd or str(record.get("cwd") or "")
            # 后台任务通知按原样当作用户消息（本机对话这样显示），终端里它是说明行、不带消息 id，不影响按 id 查找。
            items.extend(_record_items(record, notices=False))
    return items, cwd


def codex_items(session_id: str, codex_home: Path) -> tuple[list[dict[str, Any]], str]:
    from lingnet.chat.codex import find_rollout, rollout_items

    path = find_rollout(session_id, codex_home)
    if path is None:
        raise LookupError("找不到这个 Codex 会话的记录")
    cwd = ""
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if record.get("type") == "session_meta":
                cwd = str((record.get("payload") or {}).get("cwd") or "")
                break
    return rollout_items(path), cwd


def _comparable(text: str, limit: int | None = 60) -> str:
    """比对排队消息和会话记录里的提问：去掉图片标签、附件说明和空白，取开头一段（终端发出的图片会换成路径等，只比文字开头）。"""
    text = re.split(r"\n\n附件（已保存在本机）：|\n?📎 ", text or "")[0]
    text = re.sub(r"\[Image #\d+\]", "", text)
    text = re.sub(r"\s+", "", text)
    return text[:limit] if limit else text


def message_context(items: list[dict[str, Any]], message_id: str) -> dict[str, Any]:
    """这条消息与它所在一轮的上下文：这一轮的提问（prompt）和最终回答（answer，评的就是最终回答时不重复存）。"""
    index = next((i for i, item in enumerate(items) if item.get("mid") == message_id), None)
    if index is None:
        raise LookupError("会话里没有这条消息（可能已被删除或还没写入记录）")
    item = items[index]
    if item["kind"] not in ROLES:
        raise LingnetError("只能评价回答或用户消息")
    # 一轮 = 连续的用户消息（图文混发会拆成几条）+ 之后直到下一条用户消息为止的回答过程。
    start = index
    while start > 0 and (items[start]["kind"] != "user" or items[start - 1]["kind"] == "user"):
        start -= 1
    if items[start]["kind"] != "user":
        start = None
    body = start if start is not None else 0
    while body < len(items) and items[body]["kind"] == "user":
        body += 1
    end = next((i for i in range(max(body, index + 1), len(items)) if items[i]["kind"] == "user"), len(items))
    snapshot: dict[str, Any] = {"role": ROLES[item["kind"]], "text": _clip(item["text"]), "ts": item.get("ts")}
    if start is not None:
        prompt = [items[i] for i in range(start, body)]
        snapshot["prompt"] = _clip("\n\n".join(p["text"] for p in prompt))
        snapshot["prompt_mid"] = prompt[0].get("mid", "")
    answer = next((items[i] for i in range(end - 1, body - 1, -1) if items[i]["kind"] == "text"), None)
    if answer and answer is not item:
        snapshot["answer"] = _clip(answer["text"])
        snapshot["answer_mid"] = answer.get("mid", "")
    tools = [items[i]["name"] for i in range(body, end) if items[i]["kind"] == "tool"]
    if tools:
        snapshot["tools"] = sorted(set(tools))
    return snapshot


class Feedback:
    def __init__(self, path: Path, claude_dir: Path | None = None, codex_home: Path | None = None,
                 resolver: Callable[[str, str], tuple[list[dict[str, Any]], str]] | None = None):
        """resolver(ai, session_id) → (该会话全部消息条目, 工作目录)；默认读本机 Claude Code / Codex 的会话记录。"""
        self.path = Path(path)
        self.claude_dir = claude_dir or Path.home() / ".claude"
        self.codex_home = codex_home or Path.home() / ".codex"
        self._resolver = resolver
        self._lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript(SCHEMA)
            # 评论（不分好坏）和它的分类标签是后加的列，旧库补上
            columns = {row[1] for row in db.execute("PRAGMA table_info(feedback)")}
            if "remark" not in columns:
                db.execute("ALTER TABLE feedback ADD COLUMN remark TEXT NOT NULL DEFAULT ''")
            if "tag" not in columns:
                db.execute("ALTER TABLE feedback ADD COLUMN tag TEXT NOT NULL DEFAULT ''")
                db.execute("UPDATE feedback SET tag = ? WHERE remark != ''", (DEFAULT_TAG,))
            # 早先一条消息只能有一条反馈（唯一约束）；现在每条评论各占一行，同一条消息可以有多条：旧库重建表去掉约束
            table_sql = db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'feedback'").fetchone()[0]
            if "UNIQUE" in table_sql.upper():
                names = ", ".join(row[1] for row in db.execute("PRAGMA table_info(feedback)"))
                db.execute("ALTER TABLE feedback RENAME TO feedback_unique_old")
                db.executescript(SCHEMA)
                db.execute(f"INSERT INTO feedback ({names}) SELECT {names} FROM feedback_unique_old")
                db.execute("DROP TABLE feedback_unique_old")
                db.executescript(SCHEMA)  # 索引随旧表删掉了，重建
            self._migrate_favorites(db)
            now = time.time()
            db.executemany(
                "INSERT OR IGNORE INTO feedback_categories (key, label, description, sort, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                [(key, label, desc, i, now, now) for i, (key, label, desc) in enumerate(DEFAULT_CATEGORIES)])

    @staticmethod
    def _migrate_favorites(db: sqlite3.Connection) -> None:
        """早先收藏按单条消息记，收藏回答时 message_id 是回答；改成记在这一轮的提问上，同一轮重复的合并。"""
        for row in db.execute("SELECT * FROM favorites WHERE role = 'assistant'").fetchall():
            snap = json.loads(row["snapshot"] or "{}")
            prompt_mid = snap.get("prompt_mid")
            if not prompt_mid:
                continue
            exists = db.execute("SELECT 1 FROM favorites WHERE ai = ? AND session_id = ? AND message_id = ?",
                                (row["ai"], row["session_id"], prompt_mid)).fetchone()
            if not exists:
                answer = snap.get("answer") or snap.get("text", "")
                answer_mid = snap.get("answer_mid") or row["message_id"]
                new = {**snap, "role": "user", "text": snap.get("prompt", ""), "answer": answer, "answer_mid": answer_mid}
                db.execute("INSERT INTO favorites (ai, session_id, message_id, role, snapshot, created_at) VALUES (?, ?, ?, 'user', ?, ?)",
                           (row["ai"], row["session_id"], prompt_mid, json.dumps(new, ensure_ascii=False), row["created_at"]))
            db.execute("DELETE FROM favorites WHERE ai = ? AND session_id = ? AND message_id = ?",
                       (row["ai"], row["session_id"], row["message_id"]))

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    # ---------- 排队消息上的评论 ----------

    def queue_comment(self, outbox_id: str, ai: str, session_id: str, text: str, remark: str, tag: str = "") -> dict[str, Any]:
        remark = remark.strip()
        if not remark or len(remark) > TEXT_LIMIT:
            raise LingnetError(f"评论不能为空，最多 {TEXT_LIMIT} 字")
        row = {"id": f"q-{uuid.uuid4().hex[:12]}", "outbox_id": outbox_id, "ai": ai, "session_id": session_id,
               "text": text, "remark": remark, "tag": ",".join(split_tags(tag))[:TAG_LIMIT], "created_at": time.time()}
        with self._lock, self._connect() as db:
            db.execute(f"INSERT INTO queued_comments ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", tuple(row.values()))
        return row

    def update_queued(self, comment_id: str, remark: str, tag: str = "") -> None:
        """改一条排队评论（正文、标签）；正文改成空即删除，同消息下的评论。"""
        remark = remark.strip()
        if not remark:
            self.delete_queued(comment_id)
            return
        if len(remark) > TEXT_LIMIT:
            raise LingnetError(f"评论最多 {TEXT_LIMIT} 字")
        with self._lock, self._connect() as db:
            db.execute("UPDATE queued_comments SET remark = ?, tag = ? WHERE id = ?",
                       (remark, ",".join(split_tags(tag))[:TAG_LIMIT], comment_id))

    def queued_comments(self, outbox_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
        """发件箱各条上挂着的评论，先写的在前。"""
        if not outbox_ids:
            return {}
        with self._connect() as db:
            rows = db.execute(f"SELECT * FROM queued_comments WHERE outbox_id IN ({', '.join('?' * len(outbox_ids))})"
                              " ORDER BY created_at", outbox_ids).fetchall()
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(row["outbox_id"], []).append(dict(row))
        return grouped

    def delete_queued(self, comment_id: str = "", outbox_id: str = "") -> None:
        """删一条排队评论；给 outbox_id 删这条排队消息上的全部（消息被删掉时）。"""
        with self._lock, self._connect() as db:
            if comment_id:
                db.execute("DELETE FROM queued_comments WHERE id = ?", (comment_id,))
            if outbox_id:
                db.execute("DELETE FROM queued_comments WHERE outbox_id = ?", (outbox_id,))

    def bind_queued(self, outbox: dict[str, dict[str, Any]]) -> int:
        """把已发出的排队消息上的评论绑到会话记录里那条提问上。outbox：发件箱现有各条（id → 行）。
        还在排队的跟着它更新会话（接替挪了会话）和正文（改过）；发出去了就按正文在会话记录里找最近那条提问，
        找到就存成它的正式评论；三天还找不到（会话没了）就丢掉。返回绑上的条数。"""
        with self._connect() as db:
            pending = [dict(row) for row in db.execute("SELECT * FROM queued_comments ORDER BY created_at")]
        bound, records = 0, {}
        for row in pending:
            current = outbox.get(row["outbox_id"])
            if current is not None:
                if (current["ai"], current["session_id"], current["text"]) != (row["ai"], row["session_id"], row["text"]):
                    with self._lock, self._connect() as db:
                        db.execute("UPDATE queued_comments SET ai = ?, session_id = ?, text = ? WHERE id = ?",
                                   (current["ai"], current["session_id"], current["text"], row["id"]))
                continue
            key = (row["ai"], row["session_id"])
            if key not in records:
                try:
                    records[key] = self.resolve(*key)[0]
                except (LookupError, OSError):
                    records[key] = []
            want = _comparable(row["text"])
            since = (row["created_at"] - 60) * 1000  # 评论写下时这条还在排队：只认那之后发出的提问（「继续」这类短句不会挂到更早的同名消息上）
            mid = next((item["mid"] for item in reversed(records[key])
                        if item.get("kind") == "user" and item.get("mid") and want and float(item.get("ts") or 0) >= since
                        and want in _comparable(item.get("text", ""), None)), "")
            if mid:
                self.save(row["ai"], row["session_id"], mid, remark=row["remark"], tag=row["tag"] or None)
                self.delete_queued(row["id"])
                bound += 1
            elif time.time() - row["created_at"] > 3 * 86400:
                self.delete_queued(row["id"])
        return bound

    def resolve(self, ai: str, session_id: str) -> tuple[list[dict[str, Any]], str]:
        if self._resolver:
            return self._resolver(ai, session_id)
        if ai == "claude-code":
            return claude_items(session_id, self.claude_dir)
        return codex_items(session_id, self.codex_home)

    # ---------- 类别 ----------

    def categories(self, include_archived: bool = True) -> list[dict[str, Any]]:
        with self._connect() as db:
            rows = db.execute(
                "SELECT c.*, (SELECT COUNT(*) FROM feedback f, json_each(f.categories) j WHERE j.value = c.key) AS count"
                " FROM feedback_categories c" + ("" if include_archived else " WHERE archived = 0")
                + " ORDER BY archived, sort, created_at").fetchall()
        return [{**dict(row), "archived": bool(row["archived"])} for row in rows]

    def add_category(self, label: str, description: str = "") -> dict[str, Any]:
        label = label.strip()
        if not label or len(label) > 40:
            raise LingnetError("类别名不能为空，最多 40 字")
        now = time.time()
        with self._lock, self._connect() as db:
            row = db.execute("SELECT * FROM feedback_categories WHERE label = ?", (label,)).fetchone()
            if row:  # 同名类别直接复用（停用的重新启用），不建重复类别
                db.execute("UPDATE feedback_categories SET archived = 0, updated_at = ? WHERE key = ?", (now, row["key"]))
                key = row["key"]
            else:
                key = f"c-{uuid.uuid4().hex[:8]}"
                sort = db.execute("SELECT COALESCE(MAX(sort), 0) + 1 FROM feedback_categories").fetchone()[0]
                db.execute("INSERT INTO feedback_categories (key, label, description, sort, created_at, updated_at)"
                           " VALUES (?, ?, ?, ?, ?, ?)", (key, label, description.strip(), sort, now, now))
        return next(c for c in self.categories() if c["key"] == key)

    def update_category(self, key: str, label: str | None = None, description: str | None = None,
                        archived: bool | None = None) -> dict[str, Any]:
        fields: dict[str, Any] = {}
        if label is not None:
            if not label.strip() or len(label.strip()) > 40:
                raise LingnetError("类别名不能为空，最多 40 字")
            fields["label"] = label.strip()
        if description is not None:
            fields["description"] = description.strip()
        if archived is not None:
            fields["archived"] = int(archived)
        with self._lock, self._connect() as db:
            if not db.execute("SELECT 1 FROM feedback_categories WHERE key = ?", (key,)).fetchone():
                raise LookupError("没有这个类别")
            if fields:
                try:
                    db.execute(f"UPDATE feedback_categories SET {', '.join(f'{k} = ?' for k in fields)}, updated_at = ?"
                               " WHERE key = ?", (*fields.values(), time.time(), key))
                except sqlite3.IntegrityError as exc:
                    raise LingnetError("已有同名类别") from exc
        return next(c for c in self.categories() if c["key"] == key)

    # ---------- 反馈 ----------

    def _check_identity(self, ai: str, session_id: str, message_id: str) -> None:
        if ai not in AIS:
            raise LingnetError(f"不支持的 AI：{ai}")
        if not ID_PATTERN.fullmatch(session_id or ""):
            raise LingnetError("会话 id 无效")
        if not MID_PATTERN.fullmatch(message_id or ""):
            raise LingnetError("消息 id 无效")

    def save(self, ai: str, session_id: str, message_id: str, rating: str = "", categories: list[str] | None = None,
             comment: str = "", expected: str = "", derived: list[str] | None = None,
             remark: str = "", tag: str | None = None, feedback_id: str | None = None) -> dict[str, Any] | None:
        """一条消息可以有多条反馈（每条评论各一行）：不带 feedback_id 是新增一条，带了是改那一条；
        改成评价清空且没有类别、评论、期望时删除，返回 None。
        remark：评论，不分好坏的一段话；tag：评论的分类标签，任意文字，不传沿用原来的，都没有就是「评论」。"""
        self._check_identity(ai, session_id, message_id)
        if rating not in RATINGS:
            raise LingnetError("评价只能是 up、down 或空")
        comment, expected, remark = comment.strip(), expected.strip(), remark.strip()
        if len(comment) > TEXT_LIMIT or len(expected) > TEXT_LIMIT or len(remark) > TEXT_LIMIT:
            raise LingnetError(f"每段文字最多 {TEXT_LIMIT} 字")
        keys = list(dict.fromkeys(categories or []))
        empty = not rating and not keys and not comment and not expected and not remark
        existing = self.get(feedback_id) if feedback_id else None
        if existing and (existing["ai"], existing["session_id"], existing["message_id"]) != (ai, session_id, message_id):
            raise LingnetError("这条反馈不属于这条消息")
        tag = ",".join(split_tags((tag if tag is not None else (existing or {}).get("tag")) or ""))[:TAG_LIMIT]
        tag = (tag or DEFAULT_TAG) if remark else ""
        if empty:
            if existing:
                self.delete(existing["id"])
            return None
        # 新反馈先回会话记录核实消息、取证据快照；已有的保留第一次的快照（会话可能已变）。
        snapshot = existing["snapshot"] if existing else None
        if snapshot is None:
            items, cwd = self.resolve(ai, session_id)
            snapshot = {**message_context(items, message_id), "cwd": cwd}
        now = time.time()
        with self._lock, self._connect() as db:
            known = {row[0] for row in db.execute("SELECT key FROM feedback_categories")}
            unknown = [key for key in keys if key not in known]
            if unknown:
                raise LingnetError(f"没有这些类别：{', '.join(unknown)}")
            values = {"rating": rating, "categories": json.dumps(keys, ensure_ascii=False), "comment": comment,
                      "expected": expected, "remark": remark, "tag": tag}
            if derived is not None:
                values["derived"] = json.dumps(list(dict.fromkeys(d.strip() for d in derived if d.strip())),
                                               ensure_ascii=False)
            if existing:
                db.execute(f"UPDATE feedback SET {', '.join(f'{k} = ?' for k in values)}, updated_at = ? WHERE id = ?",
                           (*values.values(), now, existing["id"]))
                saved_id = existing["id"]
            else:
                saved_id = uuid.uuid4().hex
                db.execute(
                    "INSERT INTO feedback (id, ai, session_id, message_id, role, snapshot, created_at, updated_at,"
                    f" {', '.join(values)}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, {', '.join('?' * len(values))})",
                    (saved_id, ai, session_id, message_id, snapshot["role"],
                     json.dumps(snapshot, ensure_ascii=False), now, now, *values.values()))
        return self.get(saved_id)

    def get(self, feedback_id: str) -> dict[str, Any]:
        with self._connect() as db:
            row = db.execute("SELECT * FROM feedback WHERE id = ?", (feedback_id,)).fetchone()
        if not row:
            raise LookupError("没有这条反馈")
        return _decode(row)

    def list_for(self, ai: str, session_id: str, message_id: str) -> list[dict[str, Any]]:
        """这条消息的全部反馈，先写的在前。"""
        with self._connect() as db:
            rows = db.execute("SELECT * FROM feedback WHERE ai = ? AND session_id = ? AND message_id = ? ORDER BY created_at",
                              (ai, session_id, message_id)).fetchall()
        return [_decode(row) for row in rows]

    def delete(self, feedback_id: str) -> None:
        with self._lock, self._connect() as db:
            if not db.execute("DELETE FROM feedback WHERE id = ?", (feedback_id,)).rowcount:
                raise LookupError("没有这条反馈")

    def rename_tag(self, old: str, new: str) -> int:
        """所有评论里的标签 old 改成 new（new 可以是逗号隔开的几个，合并后去重）；返回改了几条。"""
        old, targets = old.strip(), split_tags(new)
        if not old or not targets:
            raise LingnetError("标签不能为空")
        changed = 0
        with self._connect() as db:
            for fid, tag in db.execute(f"SELECT id, tag FROM feedback WHERE {_TAG_SQL}", (f"%,{old},%",)).fetchall():
                tags = [t for one in split_tags(tag) for t in (targets if one == old else [one])]
                db.execute("UPDATE feedback SET tag = ? WHERE id = ?", (",".join(dict.fromkeys(tags))[:TAG_LIMIT], fid))
                changed += 1
        return changed

    def tags(self) -> list[str]:
        """用过的评论标签，按使用次数从多到少；默认标签总在里面。"""
        with self._connect() as db:
            rows = db.execute("SELECT tag FROM feedback WHERE tag != ''").fetchall()
        return list(dict.fromkeys([*(t for t, _ in _count_tags(rows)), DEFAULT_TAG]))

    def query(self, ai: str = "", session_id: str = "", category: str = "", rating: str = "", role: str = "",
              q: str = "", tag: str = "", limit: int = 100, offset: int = 0) -> dict[str, Any]:
        where, args = [], []
        for column, value in (("ai", ai), ("session_id", session_id), ("rating", rating), ("role", role)):
            if value:
                where.append(f"{column} = ?")
                args.append(value)
        if tag:  # 按单个标签筛：多标签的评论只要含这个标签就算
            where.append(_TAG_SQL)
            args.append(f"%,{tag.strip()},%")
        if category:
            where.append("EXISTS (SELECT 1 FROM json_each(categories) WHERE value = ?)")
            args.append(category)
        if q:
            where.append("(remark LIKE ? OR comment LIKE ? OR expected LIKE ? OR snapshot LIKE ?)")
            args += [f"%{q}%"] * 4
        clause = f" WHERE {' AND '.join(where)}" if where else ""
        with self._connect() as db:
            total = db.execute(f"SELECT COUNT(*) FROM feedback{clause}", args).fetchone()[0]
            rows = db.execute(f"SELECT * FROM feedback{clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?",
                              (*args, limit, offset)).fetchall()
        return {"total": total, "items": [_decode(row) for row in rows]}

    def export(self, **filters: Any) -> Iterator[str]:
        """JSONL：每行一条样本，类别同时给 key 和名称，Claude Code 与 Codex 同一格式。"""
        labels = {c["key"]: c["label"] for c in self.categories()}
        offset = 0
        while True:
            page = self.query(**filters, limit=500, offset=offset)
            for item in page["items"]:
                item["category_labels"] = [labels.get(key, key) for key in item["categories"]]
                yield json.dumps(item, ensure_ascii=False) + "\n"
            offset += len(page["items"])
            if not page["items"] or offset >= page["total"]:
                return

    # ---------- 收藏：一轮问答收藏一次，存证据快照 ----------
    # 收藏的是“这一问和它的回答”：提问或最终回答上点哪个都一样，统一记在这一轮的提问上（message_id = 提问的消息 id），
    # 快照里同时存提问和最终回答；更多上下文凭会话 id 回原会话看。

    def star(self, ai: str, session_id: str, message_id: str) -> dict[str, Any]:
        """收藏这条消息所在的一轮问答；已收藏的原样返回。"""
        self._check_identity(ai, session_id, message_id)
        items, cwd = self.resolve(ai, session_id)
        context = message_context(items, message_id)
        key = context.get("prompt_mid") or message_id
        with self._connect() as db:
            row = db.execute("SELECT * FROM favorites WHERE ai = ? AND session_id = ? AND message_id = ?",
                             (ai, session_id, key)).fetchone()
        if row:
            return _favorite(row)
        snapshot = {**(message_context(items, key) if key != message_id else context), "cwd": cwd}
        with self._lock, self._connect() as db:
            db.execute("INSERT OR IGNORE INTO favorites (ai, session_id, message_id, role, snapshot, created_at)"
                       " VALUES (?, ?, ?, ?, ?, ?)",
                       (ai, session_id, key, snapshot["role"], json.dumps(snapshot, ensure_ascii=False), time.time()))
            row = db.execute("SELECT * FROM favorites WHERE ai = ? AND session_id = ? AND message_id = ?",
                             (ai, session_id, key)).fetchone()
        return _favorite(row)

    def unstar(self, ai: str, session_id: str, message_id: str) -> None:
        """取消这条消息所在一轮的收藏：传提问或回答的 id 都行。"""
        keys = {message_id}
        try:
            items, _ = self.resolve(ai, session_id)
            keys.add(message_context(items, message_id).get("prompt_mid") or message_id)
        except (LookupError, LingnetError):
            pass  # 会话记录没了也能按 id 取消
        with self._lock, self._connect() as db:
            for key in keys:
                db.execute("DELETE FROM favorites WHERE ai = ? AND session_id = ?"
                           " AND (message_id = ? OR json_extract(snapshot, '$.answer_mid') = ?)", (ai, session_id, key, key))

    def starred(self, ai: str, session_id: str) -> list[str]:
        """这个会话里已收藏的那几轮问答涉及的消息 id：提问（图文混发的几条都算）和这一轮的最终回答。"""
        with self._connect() as db:
            rows = db.execute("SELECT message_id, snapshot FROM favorites WHERE ai = ? AND session_id = ?",
                              (ai, session_id)).fetchall()
        if not rows:
            return []
        try:
            items, _ = self.resolve(ai, session_id)
        except (LookupError, LingnetError):
            items = []
        index = {item.get("mid"): i for i, item in enumerate(items) if item.get("mid")}
        mids: list[str] = []
        for mid, raw in rows:
            mids.append(mid)
            answer = json.loads(raw or "{}").get("answer_mid")
            if mid in index:
                i = index[mid]
                # 这一轮的提问可能拆成几条；最终回答以会话当前内容为准（收藏时回答可能还没写完）
                while i + 1 < len(items) and items[i + 1]["kind"] == "user":
                    i += 1
                    mids.append(items[i].get("mid", ""))
                try:
                    answer = message_context(items, mid).get("answer_mid") or answer
                except (LookupError, LingnetError):
                    pass
            if answer:
                mids.append(answer)
        return list(dict.fromkeys(m for m in mids if m))

    def collection(self, kind: str = "", ai: str = "", role: str = "", tag: str = "", category: str = "", q: str = "",
                   limit: int = 100, offset: int = 0) -> dict[str, Any]:
        """评论与收藏一起按时间倒序：kind 为 comment / favorite 只看一种，空为全部；tag、category 只筛评论。
        每项带 kind；收藏的 id 为 fav:<ai>/<会话>/<消息>。"""
        parts, args = [], []
        if kind in ("", "comment"):
            where, a = ["1"], []
            for column, value in (("ai", ai), ("role", role)):
                if value:
                    where.append(f"{column} = ?")
                    a.append(value)
            if tag:
                where.append(_TAG_SQL)
                a.append(f"%,{tag.strip()},%")
            if category:
                where.append("EXISTS (SELECT 1 FROM json_each(categories) WHERE value = ?)")
                a.append(category)
            if q:
                where.append("(remark LIKE ? OR comment LIKE ? OR expected LIKE ? OR snapshot LIKE ?)")
                a += [f"%{q}%"] * 4
            parts.append(f"SELECT 'comment' AS kind, id AS ref, updated_at AS at FROM feedback WHERE {' AND '.join(where)}")
            args += a
        if kind in ("", "favorite") and not tag and not category:
            where, a = ["1"], []
            if ai:  # 收藏是一问一答，不分消息方
                where.append("ai = ?")
                a.append(ai)
            if q:
                where.append("snapshot LIKE ?")
                a.append(f"%{q}%")
            parts.append("SELECT 'favorite' AS kind, ai || '/' || session_id || '/' || message_id AS ref, created_at AS at"
                         f" FROM favorites WHERE {' AND '.join(where)}")
            args += a
        if not parts:
            return {"total": 0, "items": []}
        union = " UNION ALL ".join(parts)
        with self._connect() as db:
            total = db.execute(f"SELECT COUNT(*) FROM ({union})", args).fetchone()[0]
            page = db.execute(f"SELECT kind, ref FROM ({union}) ORDER BY at DESC LIMIT ? OFFSET ?",
                              (*args, limit, offset)).fetchall()
            items = []
            for kind_, ref in page:
                if kind_ == "comment":
                    row = db.execute("SELECT * FROM feedback WHERE id = ?", (ref,)).fetchone()
                    items.append({**_decode(row), "kind": "comment"})
                else:
                    ai_, sid, mid = ref.split("/", 2)
                    row = db.execute("SELECT * FROM favorites WHERE ai = ? AND session_id = ? AND message_id = ?",
                                     (ai_, sid, mid)).fetchone()
                    items.append(_favorite(row))
        return {"total": total, "items": items}

    def counts(self) -> dict[str, Any]:
        """页签左栏的计数：收藏数、评论数、各单个评论标签的条数（按次数排；多标签的评论每个标签各算一次）。"""
        with self._connect() as db:
            favorites = db.execute("SELECT COUNT(*) FROM favorites").fetchone()[0]
            comments = db.execute("SELECT COUNT(*) FROM feedback").fetchone()[0]
            tags = _count_tags(db.execute("SELECT tag FROM feedback WHERE tag != ''").fetchall())
        return {"favorite": favorites, "comment": comments, "tags": [{"tag": t, "count": n} for t, n in tags]}


def _favorite(row: sqlite3.Row) -> dict[str, Any]:
    item = dict(row)
    item["snapshot"] = json.loads(item["snapshot"] or "{}")
    return {**item, "kind": "favorite", "id": f"fav:{item['ai']}/{item['session_id']}/{item['message_id']}",
            "updated_at": item["created_at"]}
