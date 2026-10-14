"""把独立服务交给系统托管（开机自启、崩溃重启）。目前实现 macOS launchd；Windows 待接入计划任务。"""

from __future__ import annotations

import json
import os
import plistlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from lingnet.config import ConfigStore
from lingnet.host import read_host_info
from lingnet.platform import current_platform


class Daemon:
    def __init__(self, directory: Path, port: int):
        self.directory = Path(directory).resolve()
        self.port = port
        name = re.sub(r"[^a-z0-9]+", "-", (read_host_info(self.directory).get("name") or "node").lower()).strip("-")
        self.label = f"com.lingnet.{name or 'node'}"
        self.log_path = Path.home() / "Library" / "Logs" / "lingnet" / f"{name or 'node'}.log"
        self.base = f"http://127.0.0.1:{port}/api/lingnet"

    # ---------- launchd ----------

    @property
    def plist_path(self) -> Path:
        return Path.home() / "Library" / "LaunchAgents" / f"{self.label}.plist"

    @property
    def domain(self) -> str:
        return f"gui/{os.getuid()}"

    def launchctl(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["launchctl", *args], capture_output=True, text=True)

    def loaded(self) -> bool:
        return self.launchctl("print", f"{self.domain}/{self.label}").returncode == 0

    def path_env(self) -> str:
        """常驻服务的 PATH 很短：把本机 AI CLI 与 node 所在目录补进去。"""
        platform = current_platform()
        found = [platform.find_executable(name) for name in ("claude", "codex", "node", "uv")]
        dirs = [str(Path(path).parent) for path in found if path]
        dirs += [str(Path.home() / ".local" / "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        return ":".join(dict.fromkeys(dirs))

    def install(self) -> None:
        self._require_macos()
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.plist_path.parent.mkdir(parents=True, exist_ok=True)
        plist = {
            "Label": self.label,
            "ProgramArguments": [sys.executable, "-m", "lingnet", "--data-dir", str(self.directory), "serve",
                                 "--port", str(self.port)],
            "WorkingDirectory": str(self.directory),
            "EnvironmentVariables": {"PATH": self.path_env(), "PYTHONUNBUFFERED": "1"},
            "RunAtLoad": True,
            "KeepAlive": True,
            "ThrottleInterval": 5,
            "ProcessType": "Interactive",
            "StandardOutPath": str(self.log_path),
            "StandardErrorPath": str(self.log_path),
        }
        self._bootout()
        self.plist_path.write_bytes(plistlib.dumps(plist))
        # 刚退出的服务可能还没完全卸载，bootstrap 会报 Input/output error，稍等重试。
        for attempt in range(5):
            result = self.launchctl("bootstrap", self.domain, str(self.plist_path))
            if result.returncode == 0:
                break
            time.sleep(1 + attempt)
        else:
            sys.exit(f"启动失败：{result.stderr.strip()}")
        print(f"已安装 {self.label}：{self.base}，日志 {self.log_path}")

    def _bootout(self) -> None:
        """退出旧服务并等它卸载完（最多约 10 秒）。"""
        if not self.loaded():
            return
        self.launchctl("bootout", f"{self.domain}/{self.label}")
        for _ in range(20):
            if not self.loaded():
                return
            time.sleep(0.5)

    def uninstall(self) -> None:
        self._require_macos()
        self._bootout()
        self.plist_path.unlink(missing_ok=True)
        print(f"已移除 {self.label}")

    def restart(self, now: bool = False) -> None:
        """默认空闲后重启（不打断在跑的轮次与对话）；--now 立即重启。"""
        if now:
            self._require_macos()
            result = self.launchctl("kickstart", "-k", f"{self.domain}/{self.label}")
            print("已立即重启" if result.returncode == 0 else f"重启失败：{result.stderr.strip()}")
            return
        view = self.admin("POST", "/admin/service/restart")
        print(f"已请求空闲后重启：在跑的轮次 {view['running_turns']}、本机对话 {view['running_chats']}，结束后自动重启")

    def status(self) -> None:
        print(f"{self.label}：{'已加载' if self.loaded() else '未加载'}  日志 {self.log_path}")
        try:
            with urllib.request.urlopen(f"{self.base}/health", timeout=3) as response:
                print(f"{self.base}  {json.loads(response.read())}")
        except (urllib.error.URLError, OSError) as exc:
            print(f"{self.base}  不可用：{exc}")
            return
        service = self.admin("GET", "/admin/node").get("service") or {}
        print(json.dumps(service, ensure_ascii=False))

    def logs(self, lines: int = 80) -> None:
        if not self.log_path.exists():
            sys.exit(f"还没有日志：{self.log_path}")
        print("\n".join(self.log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:]))

    def admin(self, method: str, path: str) -> dict:
        """以本机管理口令调用管理接口（口令只在本进程内使用）。"""
        token = ConfigStore(self.directory).admin_token()
        request = urllib.request.Request(f"{self.base}{path}", method=method, data=b"" if method == "POST" else None,
                                         headers={"Authorization": f"Bearer {token}"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=10) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as exc:
            sys.exit(f"HTTP {exc.code}：{exc.read().decode('utf-8', 'replace')[:300]}")
        except (urllib.error.URLError, OSError) as exc:
            sys.exit(f"灵网服务不可用：{exc}")

    @staticmethod
    def _require_macos() -> None:
        if sys.platform != "darwin":
            sys.exit("系统托管目前只实现了 macOS（launchd）；其他系统请自行托管 python -m lingnet serve")
