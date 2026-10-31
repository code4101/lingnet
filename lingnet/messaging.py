"""设备间消息、文件传输与链路测速。

控制面走 JSON（消息、文件元数据、进度），数据面按块并行收发：公网链路延迟高、单流带宽有限，
多块并行才能把带宽用满，单块失败也只重传这一块。两个方向都由发起方连接对方，发起方连得上对方即可：

- 发送（推）：切块并行 PUT 给对端，对端写进 .part，到齐后校验 sha256 移入收件箱。
- 取回（拉）：并行按区间读对端的文件写进本机，校验后移入收件箱；目录先由对端打包成 zip。

消息与文件统一记在 messages 表：文件消息的进度、状态就是这次传输的进度、状态，双方用同一个消息 id。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import threading
import time
import uuid
import zipfile
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Any, Callable

from lingnet.config import ConfigStore
from lingnet.errors import LingnetError, PeerError
from lingnet.peers import PeerClient
from lingnet.store import Store, owner_alive

CHUNK_SIZE = 4 * 1024 * 1024
PARALLEL = 4
#: 上传（推送、测速上行）的请求体要过公网入口的反向代理，nginx 默认只放行 1 MiB，块切小一些、多开几路补回往返开销。
UPLOAD_CHUNK_SIZE = 960 * 1024
UPLOAD_PARALLEL = 8
RETRIES = 3
TEXT_MAX = 20_000
#: 对端打包目录得到的 zip 保留这么久，供拉取方读完。
PACK_TTL = 24 * 3600
SPEEDTEST_BYTES = 2 * 1024 * 1024
_NOISE = os.urandom(1024 * 1024)


class TransferCancelled(Exception):
    pass


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def safe_name(name: str) -> str:
    """只取文件名部分（兼容对端 Windows 路径），去掉不能做文件名的字符。"""
    base = str(name or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    base = "".join("_" if c in '<>:"|?*' or ord(c) < 32 else c for c in base).strip(" .")
    return base[-200:] or "file"


def unique_path(directory: Path, name: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / name
    stem, suffix = path.stem, path.suffix
    index = 1
    while path.exists():
        path = directory / f"{stem} ({index}){suffix}"
        index += 1
    return path


def pack_dir(source: Path, directory: Path) -> Path:
    """目录打包成 zip（低压缩级别，省时间）；顺带清掉过期的旧包。"""
    directory.mkdir(parents=True, exist_ok=True)
    for old in directory.glob("*.zip"):
        if time.time() - old.stat().st_mtime > PACK_TTL:
            old.unlink(missing_ok=True)
    target = directory / f"{uuid.uuid4().hex[:8]}-{safe_name(source.name)}.zip"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
        for path in sorted(source.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(source.parent))
    return target


def _ranges(size: int, chunk: int) -> list[tuple[int, int]]:
    return [(offset, min(chunk, size - offset)) for offset in range(0, size, chunk)]


class Messenger:
    """identity：本机身份 {id, display_name}；notify：收到消息时给本机的人发通知。"""

    def __init__(self, store: Store, config_store: ConfigStore, directory: Path, *,
                 identity: Callable[[], dict[str, Any]], notify: Callable[[str, str], None] | None = None):
        self.store = store
        self.config_store = config_store
        self.dir = directory
        self.identity = identity
        self.notify = notify or (lambda title, body: None)
        #: 进行中传输的取消信号（按消息 id）。
        self._cancels: dict[str, threading.Event] = {}
        self._write_lock = threading.Lock()

    # ---------- 公共 ----------

    def inbox(self) -> Path:
        return Path(self.config_store.node()["inbox_dir"]).expanduser()

    @staticmethod
    def conversation_key(peer: dict[str, Any]) -> str:
        return peer.get("node_id") or peer["id"]

    def get(self, message_id: str) -> dict[str, Any]:
        message = self.store.get_message(message_id)
        if message is None:
            raise LookupError("消息不存在")
        return message

    def _client(self, peer: dict[str, Any], timeout: float = 120) -> PeerClient:
        return PeerClient(peer["url"], peer["token"], timeout=timeout)

    def _new(self, peer: dict[str, Any], **fields: Any) -> dict[str, Any]:
        return self.store.create_message(peer_key=self.conversation_key(peer), peer_name=peer.get("name") or "",
                                         sender=self.identity() if fields.get("direction") == "out" else {}, **fields)

    def _parallel(self, message_id: str, size: int, work: Callable[[int, int], None], cancel: threading.Event, *,
                  upload: bool = False) -> None:
        """按块并行执行 work(offset, length)，单块失败重试；任一块最终失败或被取消，整体停止。"""
        stop = threading.Event()

        def task(offset: int, length: int) -> None:
            for attempt in range(RETRIES):
                if cancel.is_set() or stop.is_set():
                    raise TransferCancelled
                try:
                    work(offset, length)
                    break
                except PeerError as exc:
                    if attempt == RETRIES - 1 or (exc.status and 400 <= exc.status < 500):
                        raise
                    time.sleep(1 + attempt)
            self.store.add_progress(message_id, length)

        chunk, streams = (UPLOAD_CHUNK_SIZE, UPLOAD_PARALLEL) if upload else (CHUNK_SIZE, PARALLEL)
        with ThreadPoolExecutor(streams, thread_name_prefix=f"lingnet-xfer-{message_id[:6]}") as pool:
            futures = [pool.submit(task, offset, length) for offset, length in _ranges(size, chunk)]
            done, _ = wait(futures, return_when=FIRST_EXCEPTION)
            error = next((f.exception() for f in done if f.exception()), None)
            if error:
                stop.set()
                for future in futures:
                    future.cancel()
                raise error
        if cancel.is_set():
            raise TransferCancelled

    def _start(self, message_id: str, target: Callable[[], None], background: bool) -> dict[str, Any]:
        self._cancels[message_id] = threading.Event()
        if background:
            threading.Thread(target=target, name=f"lingnet-xfer-{message_id[:8]}", daemon=True).start()
        else:
            target()
        return self.get(message_id)

    def cancel(self, message_id: str) -> dict[str, Any]:
        message = self.get(message_id)
        cancel = self._cancels.get(message_id)
        if cancel is not None:
            cancel.set()
        elif message["status"] == "receiving" and message["sender"]:
            self.abort_receive(message_id)  # 对端推来的：本机拒收，对端再传下一块就会失败
        elif message["status"] in ("sending", "receiving"):
            self.store.update_message(message_id, status="cancelled")  # 没有执行线程的残留
        return self.get(message_id)

    def active(self) -> int:
        return len(self._cancels)

    def reconcile(self) -> int:
        """传输在进程内线程执行，重启后不会继续：本机发起的标记失败，对端推来的清掉半截文件。"""
        rows = [row for row in self.store.active_messages()
                if row["id"] not in self._cancels and (row.get("owner") == self.store.owner or not owner_alive(row.get("owner") or ""))]
        for row in rows:
            if self.store.claim_message(row["id"], row.get("owner") or "", status="failed", error="灵网服务重启，传输中断，请重新发送"):
                (self.dir / "incoming" / f"{row['id']}.part").unlink(missing_ok=True)
        return len(rows)

    # ---------- 发起方：发消息、发文件、取文件 ----------

    def send_text(self, peer_key: str, text: str) -> dict[str, Any]:
        peer = self.config_store.peer(peer_key)
        text = (text or "").strip()
        if not text:
            raise LingnetError("消息不能为空")
        if len(text) > TEXT_MAX:
            raise LingnetError(f"消息超过 {TEXT_MAX} 字，请改成发文件")
        message = self._new(peer, direction="out", kind="text", text=text, status="sending")
        try:
            self._client(peer, timeout=30).request("POST", "/messages", {
                "id": message["id"], "sender": message["sender"], "kind": "text", "text": text})
            self.store.update_message(message["id"], status="sent")
        except PeerError as exc:
            self.store.update_message(message["id"], status="failed", error=str(exc))
        return self.get(message["id"])

    def send_file(self, peer_key: str, path: str, *, text: str = "", background: bool = True) -> dict[str, Any]:
        peer = self.config_store.peer(peer_key)
        source = Path(path).expanduser()
        if not source.exists():
            raise LookupError(f"本机没有这个文件：{path}")
        name = safe_name(source.name) + (".zip" if source.is_dir() else "")
        message = self._new(peer, direction="out", kind="file", text=text.strip(), file_name=name,
                            file_size=0 if source.is_dir() else source.stat().st_size, file_path=str(source),
                            status="sending")
        return self._start(message["id"], lambda: self._push(message["id"], peer, source), background)

    def _push(self, message_id: str, peer: dict[str, Any], source: Path) -> None:
        cancel = self._cancels[message_id]
        client = self._client(peer)
        packed, offered = None, False
        try:
            packed = pack_dir(source, self.dir / "outbox") if source.is_dir() else None
            path = packed or source
            size, digest = path.stat().st_size, file_sha256(path)
            message = self.get(message_id)
            self.store.update_message(message_id, file_size=size, sha256=digest)
            if cancel.is_set():
                raise TransferCancelled
            client.request("POST", "/transfers", {"id": message_id, "sender": message["sender"], "name": message["file_name"],
                                                  "size": size, "sha256": digest, "text": message["text"]})
            offered = True

            def upload(offset: int, length: int) -> None:
                with open(path, "rb") as f:
                    f.seek(offset)
                    client.raw("PUT", f"/transfers/{message_id}/chunks/{offset}", f.read(length))

            self._parallel(message_id, size, upload, cancel, upload=True)
            client.request("POST", f"/transfers/{message_id}/complete")
            self.store.update_message(message_id, status="sent")
        except Exception as exc:  # noqa: BLE001 - 任何失败都落到消息状态上
            cancelled = isinstance(exc, TransferCancelled)
            self.store.update_message(message_id, status="cancelled" if cancelled else "failed",
                                      error="" if cancelled else str(exc))
            if offered:
                try:
                    client.request("DELETE", f"/transfers/{message_id}", timeout=15)
                except PeerError:
                    pass
        finally:
            self._cancels.pop(message_id, None)
            if packed:
                packed.unlink(missing_ok=True)

    def fetch_file(self, peer_key: str, path: str, *, background: bool = True) -> dict[str, Any]:
        peer = self.config_store.peer(peer_key)
        if not str(path or "").strip():
            raise LingnetError("请填写对方设备上的文件路径")
        message = self._new(peer, direction="in", kind="file", text=f"取回 {path}", file_name=safe_name(path),
                            status="receiving", read_at=time.time())
        return self._start(message["id"], lambda: self._pull(message["id"], peer, path), background)

    def _pull(self, message_id: str, peer: dict[str, Any], remote: str) -> None:
        cancel = self._cancels[message_id]
        client = self._client(peer)
        part = self.dir / "incoming" / f"{message_id}.part"
        try:
            info = client.request("GET", "/files/stat", params={"path": remote, "hash": 1})
            if info["is_dir"]:
                info = client.request("POST", "/files/pack", {"path": remote}, timeout=1800)
            name = safe_name(info["name"]) + (".zip" if info["is_dir"] else "")
            self.store.update_message(message_id, file_name=name, file_size=info["size"], sha256=info["sha256"])
            part.parent.mkdir(parents=True, exist_ok=True)
            with open(part, "wb") as f:
                f.truncate(info["size"])

            def download(offset: int, length: int) -> None:
                data = client.raw("GET", "/files/read", params={"path": info["path"], "offset": offset, "length": length})
                if len(data) != length:
                    raise PeerError(f"读到 {len(data)} 字节，应为 {length}")
                with open(part, "r+b") as f:
                    f.seek(offset)
                    f.write(data)

            self._parallel(message_id, info["size"], download, cancel)
            if file_sha256(part) != info["sha256"]:
                raise LingnetError("校验失败：文件内容与对方不一致，请重试")
            target = unique_path(self.inbox(), name)
            shutil.move(part, target)
            self.store.update_message(message_id, status="received", file_path=str(target))
        except Exception as exc:  # noqa: BLE001 - 任何失败都落到消息状态上
            cancelled = isinstance(exc, TransferCancelled)
            self.store.update_message(message_id, status="cancelled" if cancelled else "failed",
                                      error="" if cancelled else str(exc))
            part.unlink(missing_ok=True)
        finally:
            self._cancels.pop(message_id, None)

    def speedtest(self, peer_key: str) -> dict[str, Any]:
        """往返时延，以及单流 / 并行的下载、上传速率（Mbps）。"""
        peer = self.config_store.peer(peer_key)
        client = self._client(peer, timeout=60)
        rtts = []
        for _ in range(5):
            started = time.perf_counter()
            client.raw("GET", "/speedtest", params={"bytes": 0})
            rtts.append((time.perf_counter() - started) * 1000)
        payload = _NOISE * (SPEEDTEST_BYTES // len(_NOISE))
        upload_payload = _NOISE[:UPLOAD_CHUNK_SIZE]

        def measure(fn: Callable[[], int], streams: int, calls: int) -> float:
            """streams 路并行共调用 calls 次，按实际搬运的字节算 Mbps。"""
            started = time.perf_counter()
            with ThreadPoolExecutor(streams) as pool:
                moved = sum(f.result() for f in [pool.submit(fn) for _ in range(calls)])
            return round(moved * 8 / (time.perf_counter() - started) / 1e6, 1)

        def down() -> int:
            return len(client.raw("GET", "/speedtest", params={"bytes": len(payload)}))

        def up() -> int:
            # 上行按上传块大小分次发送，与真实推送一致（公网入口限制单个请求体大小）。
            client.raw("POST", "/speedtest", upload_payload)
            return len(upload_payload)

        ups = len(payload) // len(upload_payload)
        return {"rtt_ms": {"min": round(min(rtts)), "avg": round(sum(rtts) / len(rtts))},
                "streams": {"download": PARALLEL, "upload": UPLOAD_PARALLEL},
                "download_mbps": {"single": measure(down, 1, 1), "parallel": measure(down, PARALLEL, PARALLEL)},
                "upload_mbps": {"single": measure(up, 1, ups), "parallel": measure(up, UPLOAD_PARALLEL, ups * PARALLEL)}}

    # ---------- 接收方（节点接口） ----------

    def _incoming(self, sender: Any, **fields: Any) -> dict[str, Any]:
        sender = sender if isinstance(sender, dict) else {}
        sender = {"kind": "device", "id": str(sender.get("id") or ""), "display_name": str(sender.get("display_name") or "")}
        if not sender["id"]:
            raise LingnetError("缺少发送方节点 id")
        try:
            peer = self.config_store.peer(sender["id"])
            key, name = self.conversation_key(peer), peer.get("name") or sender["display_name"]
        except LookupError:
            key, name = sender["id"], sender["display_name"]
        return self.store.create_message(peer_key=key, peer_name=name, direction="in", sender=sender, **fields)

    def _announce(self, message: dict[str, Any]) -> None:
        who = message["peer_name"] or message["sender"].get("display_name") or "其他设备"
        body = message["text"] if message["kind"] == "text" else f"发来文件：{message['file_name']}"
        self.notify(f"灵网 · {who}", body[:100])

    def receive_text(self, payload: dict[str, Any]) -> dict[str, Any]:
        message_id = str(payload.get("id") or uuid.uuid4().hex)
        if existing := self.store.get_message(message_id):
            return existing  # 发送方重试，幂等
        text = str(payload.get("text") or "").strip()
        if not text or len(text) > TEXT_MAX:
            raise LingnetError("消息为空或过长")
        message = self._incoming(payload.get("sender"), id=message_id, kind="text", text=text, status="received")
        self._announce(message)
        return message

    def _part(self, message_id: str) -> Path:
        if not message_id.isalnum():
            raise LingnetError("传输 id 无效")
        return self.dir / "incoming" / f"{message_id}.part"

    def _receiving(self, message_id: str) -> dict[str, Any]:
        message = self.store.get_message(message_id)
        if message is None or message["direction"] != "in" or message["status"] != "receiving":
            raise LookupError("没有进行中的这次传输")
        return message

    def begin_receive(self, payload: dict[str, Any]) -> dict[str, Any]:
        message_id = str(payload.get("id") or "")
        part = self._part(message_id)
        size = int(payload.get("size") or 0)
        if size < 0:
            raise LingnetError("文件大小无效")
        if existing := self.store.get_message(message_id):
            if existing["status"] != "receiving":
                raise LingnetError("这次传输已结束")
            return existing
        part.parent.mkdir(parents=True, exist_ok=True)
        with open(part, "wb") as f:
            f.truncate(size)
        return self._incoming(payload.get("sender"), id=message_id, kind="file", text=str(payload.get("text") or "")[:TEXT_MAX],
                              file_name=safe_name(str(payload.get("name") or "")), file_size=size,
                              sha256=str(payload.get("sha256") or ""), status="receiving")

    def write_chunk(self, message_id: str, offset: int, data: bytes) -> dict[str, Any]:
        message = self._receiving(message_id)
        if offset < 0 or offset + len(data) > message["file_size"]:
            raise LingnetError("文件块超出范围")
        with open(self._part(message_id), "r+b") as f:
            f.seek(offset)
            f.write(data)
        self.store.add_progress(message_id, len(data))
        return {"ok": True}

    def finish_receive(self, message_id: str) -> dict[str, Any]:
        message = self._receiving(message_id)
        part = self._part(message_id)
        if message["sha256"] and file_sha256(part) != message["sha256"]:
            self.store.update_message(message_id, status="failed", error="校验失败")
            part.unlink(missing_ok=True)
            raise LingnetError("校验失败：收到的内容与发送方不一致")
        with self._write_lock:
            target = unique_path(self.inbox(), message["file_name"])
            shutil.move(part, target)
        self.store.update_message(message_id, status="received", file_path=str(target), done_bytes=message["file_size"])
        message = self.get(message_id)
        self._announce(message)
        return message

    def abort_receive(self, message_id: str) -> dict[str, Any]:
        self._receiving(message_id)
        self._part(message_id).unlink(missing_ok=True)
        self.store.update_message(message_id, status="cancelled")
        return {"ok": True}

    # ---------- 被读取方（对方来取文件） ----------

    def _shared(self, path: str) -> Path:
        if not self.config_store.node()["share_files"]:
            raise LingnetError("本机未允许其他设备读取文件")
        target = Path(str(path or "")).expanduser()
        if not target.is_absolute():
            raise LingnetError("请给出绝对路径")
        if not target.exists():
            raise LookupError(f"文件不存在：{path}")
        return target

    def stat(self, path: str, with_hash: bool = False) -> dict[str, Any]:
        target = self._shared(path)
        is_dir = target.is_dir()
        return {"path": str(target), "name": target.name, "is_dir": is_dir, "mtime": target.stat().st_mtime,
                "size": 0 if is_dir else target.stat().st_size,
                "sha256": file_sha256(target) if with_hash and not is_dir else ""}

    def list(self, path: str, limit: int = 1000) -> dict[str, Any]:
        """目录的一层：目录在前、按名称排序，至多 limit 项；隐藏项与符号链接不列出。"""
        target = self._shared(path)
        if not target.is_dir():
            raise LingnetError("不是目录")
        items = sorted((x for x in target.iterdir() if not x.name.startswith(".") and not x.is_symlink()),
                       key=lambda x: (not x.is_dir(), x.name.lower()))
        entries = []
        for item in items[:limit]:
            try:
                info = item.stat()
            except OSError:  # 无权限、正被占用等，照列但不给大小
                info = None
            is_dir = item.is_dir()
            entries.append({"name": item.name, "dir": is_dir, "size": None if is_dir or not info else info.st_size,
                            "mtime": info.st_mtime if info else None})
        return {"path": str(target), "entries": entries, "total": len(items)}

    def pack(self, path: str) -> dict[str, Any]:
        target = self._shared(path)
        if not target.is_dir():
            raise LingnetError("只有目录需要打包")
        packed = pack_dir(target, self.dir / "outbox")
        return {"path": str(packed), "name": target.name, "is_dir": True, "mtime": packed.stat().st_mtime,
                "size": packed.stat().st_size, "sha256": file_sha256(packed)}

    def read(self, path: str, offset: int, length: int) -> bytes:
        target = self._shared(path)
        if offset < 0 or not 0 < length <= 2 * CHUNK_SIZE:
            raise LingnetError("读取范围无效")
        with open(target, "rb") as f:
            f.seek(offset)
            return f.read(length)

    @staticmethod
    def noise(size: int) -> bytes:
        size = max(0, min(size, 16 * 1024 * 1024))
        return (_NOISE * (size // len(_NOISE) + 1))[:size]

    # ---------- 本机页面 ----------

    def conversations(self) -> list[dict[str, Any]]:
        """名录里的每台设备一条（没聊过也列出），另加发过消息但不在名录里的节点。"""
        stats = {row["peer_key"]: row for row in self.store.conversations()}
        items = []
        for peer in self.config_store.peers():
            key = self.conversation_key(peer)
            row = stats.pop(key, None) or stats.pop(peer["id"], None) or {}
            manifest = peer.get("manifest") or {}
            items.append({"key": key, "peer_id": peer["id"], "name": peer.get("name") or key, "status": peer.get("status"),
                          "capabilities": manifest.get("capabilities") or [],
                          "last_at": row.get("last_at"), "unread": row.get("unread") or 0})
        for key, row in stats.items():
            items.append({"key": key, "peer_id": None, "name": row["peer_name"] or key, "status": "unknown",
                          "capabilities": [], "last_at": row["last_at"], "unread": row["unread"] or 0})
        return items

    def messages(self, key: str, limit: int = 100, before: float | None = None) -> list[dict[str, Any]]:
        try:
            peer = self.config_store.peer(key)
            keys = {self.conversation_key(peer), peer["id"]}
        except LookupError:
            keys = {key}
        rows = [row for k in keys for row in self.store.list_messages(k, limit, before)]
        return sorted(rows, key=lambda row: row["created_at"])[-limit:]

    def mark_read(self, key: str) -> None:
        try:
            peer = self.config_store.peer(key)
            keys = {self.conversation_key(peer), peer["id"]}
        except LookupError:
            keys = {key}
        for k in keys:
            self.store.mark_read(k)

    def local_file(self, message_id: str) -> Path:
        message = self.get(message_id)
        path = Path(message["file_path"])
        if message["kind"] != "file" or message["status"] not in ("received", "sent") or not path.is_file():
            raise LookupError("文件不在本机（可能已被移动或删除）")
        return path
