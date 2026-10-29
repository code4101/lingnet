"""远程操作：其他设备凭本机令牌删除本机文件、运行命令，受节点配置 remote_control 开关控制。

删除不是抹掉：文件或目录从原位置移走，进本机回收站，原样保留，可以恢复。回收站与被删项放在同一个磁盘上
（同盘移动只改目录项，再大的目录也是瞬间完成）：与灵网数据目录同盘时放 <数据目录>/trash，否则放该盘根目录的
.lingnet-trash。每次删除一条记录 <数据目录>/trash/<id>.json，写着原路径和回收站里的位置。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from lingnet.config import ConfigStore
from lingnet.errors import LingnetError
from lingnet.platform import Platform

OUTPUT_MAX = 200_000
TIMEOUT_MAX = 3600


def _device(path: Path) -> int:
    return os.lstat(path).st_dev


def _mount_point(path: Path) -> Path:
    dev, current = _device(path), path
    while current.parent != current and _device(current.parent) == dev:
        current = current.parent
    return current


def _size(path: Path) -> int:
    if not path.is_dir() or path.is_symlink():
        return os.lstat(path).st_size
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


class Control:
    def __init__(self, config_store: ConfigStore, platform: Platform, directory: Path):
        self.config_store = config_store
        self.platform = platform
        self.records = directory / "trash"
        #: 后台运行的命令（POST /exec async=true）：job_id → {status, result}；只在内存里，节点重启即丢失
        self.jobs: dict[str, dict[str, Any]] = {}

    def _allowed(self) -> None:
        if not self.config_store.node().get("remote_control"):
            raise LingnetError("本机未允许其他设备删除文件、运行命令")

    def _trash_root(self, target: Path) -> Path:
        self.records.mkdir(parents=True, exist_ok=True)
        if _device(target) == _device(self.records):
            return self.records
        return _mount_point(target) / ".lingnet-trash"

    # ---------- 删除与恢复 ----------

    def delete(self, path: str) -> dict[str, Any]:
        """把文件或目录（符号链接只移走链接本身）移进回收站，返回这条删除记录。"""
        self._allowed()
        target = Path(str(path or "")).expanduser()
        if not target.is_absolute() or ".." in target.parts:
            raise LingnetError("请给出绝对路径")
        if not os.path.lexists(target):
            raise LookupError(f"文件不存在：{path}")
        # 盘根、主目录、灵网数据目录及其上级、回收站里的东西都不删。
        if target.parent == target or target == Path.home() or self.records.is_relative_to(target) \
                or target.is_relative_to(self.records) or ".lingnet-trash" in target.parts:
            raise LingnetError(f"不能删除：{target}")
        record_id = f"{time.strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:8]}"
        stored = self._trash_root(target) / record_id / target.name
        stored.parent.mkdir(parents=True, exist_ok=True)
        record = {"id": record_id, "path": str(target), "name": target.name,
                  "dir": target.is_dir() and not target.is_symlink(), "size": _size(target),
                  "stored": str(stored), "deleted_at": time.time()}
        shutil.move(str(target), str(stored))
        (self.records / f"{record_id}.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), "utf-8")
        return record

    def _record(self, record_id: str) -> dict[str, Any]:
        if not record_id or "/" in record_id or "\\" in record_id or record_id.startswith("."):
            raise LingnetError("删除记录无效")
        try:
            return json.loads((self.records / f"{record_id}.json").read_text("utf-8"))
        except OSError:
            raise LookupError(f"没有这条删除记录：{record_id}") from None

    def trash(self) -> list[dict[str, Any]]:
        items = []
        for file in sorted(self.records.glob("*.json"), reverse=True) if self.records.is_dir() else []:
            try:
                items.append(json.loads(file.read_text("utf-8")))
            except (OSError, ValueError):
                pass
        return items

    def restore(self, record_id: str) -> dict[str, Any]:
        """移回原位置；原位置已有同名项时拒绝。"""
        self._allowed()
        record = self._record(record_id)
        stored, original = Path(record["stored"]), Path(record["path"])
        if not os.path.lexists(stored):
            raise LookupError("回收站里已没有这一项")
        if os.path.lexists(original):
            raise LingnetError(f"原位置已有同名项：{original}")
        original.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(stored), str(original))
        try:
            stored.parent.rmdir()
        except OSError:
            pass
        (self.records / f"{record_id}.json").unlink(missing_ok=True)
        return {**record, "restored_at": time.time()}

    # ---------- 运行命令 ----------

    def shell(self, command: str) -> list[str]:
        if getattr(self.platform, "id", "") == "windows":
            return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                    f"[Console]::OutputEncoding=[Text.Encoding]::UTF8; {command}"]
        return [os.environ.get("SHELL") or "/bin/sh", "-lc", command]

    def start(self, command: str, cwd: str = "", timeout: float = 120) -> dict[str, Any]:
        """后台跑命令、立即返回 job_id，再用 job() 长等待取结果：不受网关单个请求约一分钟的限制。"""
        self._allowed()
        job_id = uuid.uuid4().hex
        self.jobs[job_id] = {"job_id": job_id, "status": "running", "started_at": time.time()}

        def work() -> None:
            try:
                result = {"status": "completed", **self.run(command, cwd, timeout)}
            except (LingnetError, OSError) as exc:
                result = {"status": "failed", "error": str(exc)}
            self.jobs[job_id] = {**self.jobs[job_id], **result, "finished_at": time.time()}
            # 只留最近的结果，避免常驻进程里越积越多
            for stale in [key for key, job in self.jobs.items() if time.time() - job.get("finished_at", time.time()) > 3600]:
                self.jobs.pop(stale, None)

        threading.Thread(target=work, name=f"lingnet-exec-{job_id[:8]}", daemon=True).start()
        return self.jobs[job_id]

    def job(self, job_id: str) -> dict[str, Any]:
        if job_id not in self.jobs:
            raise LookupError("没有这个命令（可能节点重启过，结果已丢失）")
        return self.jobs[job_id]

    def run(self, command: str, cwd: str = "", timeout: float = 120) -> dict[str, Any]:
        """用本机 shell（Windows 为 PowerShell）跑一条命令，等它结束；输出各取末尾 OUTPUT_MAX 字符。"""
        self._allowed()
        if not (command or "").strip():
            raise LingnetError("命令为空")
        timeout = max(1.0, min(float(timeout or 120), TIMEOUT_MAX))
        directory = Path(cwd).expanduser() if cwd else Path.home()
        if not directory.is_dir():
            raise LingnetError(f"工作目录不存在：{cwd}")
        started = time.monotonic()
        try:
            done = self.platform.run(self.shell(command), cwd=directory, timeout=timeout)
            code, stdout, stderr, timed_out = done.returncode, done.stdout or "", done.stderr or "", False
        except subprocess.TimeoutExpired:
            code, stdout, stderr, timed_out = None, "", f"超时（{timeout:g} 秒）已结束", True
        return {"exit_code": code, "stdout": stdout[-OUTPUT_MAX:], "stderr": stderr[-OUTPUT_MAX:],
                "timed_out": timed_out, "seconds": round(time.monotonic() - started, 3), "cwd": str(directory)}
