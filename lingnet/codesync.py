"""代码同步：一键让本机灵网代码与 GitHub 一致且最新。

本机改动自动提交，GitHub 的新提交拉下来合并，冲突交给 Claude Code 解决并跑测试，再推回 GitHub；
代码有变就请求空闲后重启（嵌入模式随宿主重启）。任何一步没成功都不推送、不重启，未完成的合并退回原样。
"""

from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable

from .platform import Platform

REPO = Path(__file__).resolve().parents[1]
BRANCH = "main"
#: 查看状态时最多隔这么久向 GitHub 取一次。
FETCH_EVERY = 300
NETWORK_TIMEOUT = 60
TEST_TIMEOUT = 900
RESOLVE_PROMPT = """灵网代码与 GitHub 合并（git merge origin/{branch}）出现冲突，冲突文件：
{files}

请解决全部冲突：两边的改动意图都要保留，不能保留的说明取舍；删掉冲突标记，保证代码能导入、`uv run pytest -q` 全过（不过就修到过）。
改完 `git add` 相关文件即可，不要 commit、不要 push、不要切分支、不要 reset。最后用一两句话说明怎么合的。"""


class CodeSync:
    def __init__(self, platform: Platform, device: Callable[[], str], *,
                 on_updated: Callable[[], str] | None = None, repo: Path = REPO,
                 channel: Callable[[], dict[str, Any] | None] | None = None):
        self.platform = platform
        self.device = device
        #: 代码有变时调用，返回一句生效方式（如“空闲后重启”）。
        self.on_updated = on_updated
        self.repo = repo
        #: 解冲突用的 AI 渠道（AI 搭配「应用」里的「代码同步解冲突」），返回 None 即照 Claude Code 自己的配置。
        self.channel = channel or (lambda: None)
        self.lock = threading.Lock()
        self.running = False
        self.step = ""
        #: 上次同步结果存在 .git 里（不进版本库），同步后服务重启也还看得到。
        self.last_file = repo / ".git" / "lingnet-codesync.json"
        self.last: dict[str, Any] | None = self._read_last()
        self.fetched_at = 0.0
        self.fetch_error = ""

    def _read_last(self) -> dict[str, Any] | None:
        try:
            return json.loads(self.last_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def _save_last(self, last: dict[str, Any]) -> None:
        self.last = last
        try:
            self.last_file.write_text(json.dumps(last, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    # ---------- git ----------

    def git(self, *args: str, timeout: float = 60, check: bool = True) -> str:
        proc = self.platform.run([self.exe("git"), *args], cwd=self.repo, timeout=timeout)
        if check and proc.returncode != 0:
            raise SyncError(f"git {' '.join(args)}：{(proc.stderr or proc.stdout).strip()[:500]}")
        return proc.stdout.strip()

    def exe(self, name: str) -> str:
        return self.platform.find_executable(name) or name

    def available(self) -> bool:
        return (self.repo / ".git").exists()

    def remote(self, *args: str) -> subprocess.CompletedProcess:
        """访问 GitHub（fetch / push）：直连不通就改走系统代理再试（mf 直连 GitHub 时好时坏）。"""
        proc = None
        for proxy in ["", *system_proxies()]:
            config = ["-c", f"http.proxy={proxy}"] if proxy else []
            try:
                proc = self.platform.run([self.exe("git"), *config, *args], cwd=self.repo, timeout=NETWORK_TIMEOUT)
            except subprocess.TimeoutExpired:
                proc = subprocess.CompletedProcess(args, 1, "", f"连接 GitHub 超时（{NETWORK_TIMEOUT} 秒）")
                continue
            if proc.returncode == 0 or "rejected" in proc.stderr + proc.stdout:
                return proc
        return proc

    def fetch(self) -> None:
        proc = self.remote("fetch", "--quiet", "origin", BRANCH)
        self.fetch_error = "" if proc.returncode == 0 else f"连不上 GitHub：{(proc.stderr or proc.stdout).strip()}"[:300]
        self.fetched_at = time.time()

    def counts(self) -> dict[str, Any]:
        changed = [line for line in self.git("status", "--porcelain").splitlines() if line.strip()]
        ahead = behind = 0
        if self.git("rev-parse", "--verify", "--quiet", f"origin/{BRANCH}", check=False):
            behind_ahead = self.git("rev-list", "--left-right", "--count", f"origin/{BRANCH}...HEAD").split()
            behind, ahead = int(behind_ahead[0]), int(behind_ahead[1])
        return {"changed": len(changed), "ahead": ahead, "behind": behind,
                "branch": self.git("rev-parse", "--abbrev-ref", "HEAD"), "head": self.git("rev-parse", "--short", "HEAD"),
                "merging": (self.repo / ".git" / "MERGE_HEAD").exists()}

    def status(self, refresh: bool = False) -> dict[str, Any]:
        """按钮显示用：本机改动数、领先/落后 GitHub 的提交数、正在做哪一步、上次同步结果。"""
        if not self.available():
            return {"available": False}
        if not self.running and (refresh or time.time() - self.fetched_at > FETCH_EVERY):
            self.fetch()
        view: dict[str, Any] = {"available": True, "running": self.running, "step": self.step, "last": self.last,
                                "fetched_at": self.fetched_at, "fetch_error": self.fetch_error}
        try:
            view.update(self.counts())
        except SyncError as exc:
            view["error"] = str(exc)
        return view

    # ---------- 一键同步 ----------

    def start(self) -> dict[str, Any]:
        with self.lock:
            if not self.running:
                self.running = True
                self.step = "准备"
                threading.Thread(target=self._run, name="lingnet-codesync", daemon=True).start()
        return self.status()

    def _run(self) -> None:
        started = time.time()
        try:
            before = self.git("rev-parse", "HEAD")
            notes = self.sync()
            changed = self.git("rev-parse", "HEAD") != before
            self._save_last({"ok": True, "at": time.time(), "seconds": round(time.time() - started),
                         "notes": notes, "effect": "代码有更新" if changed else ""})
            if changed and self.on_updated:
                self._save_last({**self.last, "effect": self.on_updated()})
        except Exception as exc:  # noqa: BLE001 - 原因原样显示给页面
            self._save_last({"ok": False, "at": time.time(), "seconds": round(time.time() - started),
                         "step": self.step, "error": str(exc)[:2000]})
        finally:
            self.running = False
            self.step = ""

    def sync(self) -> list[str]:
        notes: list[str] = []
        if self.git("rev-parse", "--abbrev-ref", "HEAD") != BRANCH:
            raise SyncError(f"当前不在 {BRANCH} 分支，先人工切回")
        if (self.repo / ".git" / "MERGE_HEAD").exists():
            self.git("merge", "--abort", check=False)
        running = self.git("rev-parse", "HEAD")  # 当前在跑的代码
        self.step = "提交本机改动"
        if self.git("status", "--porcelain"):
            self.git("add", "-A")
            self.git("commit", "-q", "-m", f"chore: {self.device()} 自动提交本机改动")
            notes.append("提交了本机改动")
        for attempt in range(3):  # 推送时 GitHub 又有了新提交就再合一次
            self.step = "拉取 GitHub"
            self.fetch()
            if self.fetch_error:
                raise SyncError(self.fetch_error)
            counts = self.counts()
            if counts["behind"]:
                notes.append(f"合入 GitHub 的 {counts['behind']} 个提交")
                base = self.git("rev-parse", "HEAD")
                self.merge(both_changed=counts["ahead"] > 0, notes=notes)
                # 推送、生效之前先确认新代码能导入：GitHub 上偶尔有坏提交，拉下来重启会让灵网整个挂掉。
                self.step = "检查新代码能否加载"
                failure = self.check()
                if failure:
                    self.git("reset", "-q", "--hard", base, check=False)
                    raise SyncError(f"GitHub 上的新代码在本机加载失败，已退回原版本，没有推送也没有重启：{failure[-800:]}")
            elif self.git("rev-parse", "HEAD") != running:
                self.step = "检查新代码能否加载"
                failure = self.check()
                if failure:
                    raise SyncError(f"本机改动加载失败，没有推送也没有重启：{failure[-800:]}")
            if not self.counts()["ahead"]:
                break
            self.step = "推送到 GitHub"
            proc = self.remote("push", "--quiet", "origin", f"HEAD:{BRANCH}")
            if proc.returncode == 0:
                notes.append("推送到 GitHub")
                break
            if attempt == 2 or "rejected" not in (proc.stderr + proc.stdout):
                raise SyncError(f"推送失败：{(proc.stderr or proc.stdout).strip()[:500]}")
        return notes or ["已是最新"]

    def merge(self, *, both_changed: bool, notes: list[str]) -> None:
        """合并 origin：只有 GitHub 一边有新提交时直接快进；两边都改过要合，冲突交 AI，合完测试不过也交 AI，
        最终还不过就退回合并前。"""
        self.step = "合并 GitHub 的更新"
        base = self.git("rev-parse", "HEAD")
        proc = self.platform.run([self.exe("git"), "merge", "--no-edit", f"origin/{BRANCH}"], cwd=self.repo, timeout=120)
        try:
            if proc.returncode != 0:
                if not (self.repo / ".git" / "MERGE_HEAD").exists():
                    raise SyncError(f"合并失败：{(proc.stderr or proc.stdout).strip()[:500]}")
                files = self.git("diff", "--name-only", "--diff-filter=U").splitlines()
                self.step = f"AI 解决冲突（{len(files)} 个文件）"
                notes.append(self.ask_ai(RESOLVE_PROMPT.format(branch=BRANCH, files="\n".join(files))))
                if self.git("diff", "--name-only", "--diff-filter=U"):
                    raise SyncError("AI 没能解决全部冲突")
                self.git("commit", "-q", "--no-edit")
            if both_changed:
                self.step = "合并后跑测试"
                failure = self.test()
                if failure:
                    self.step = "AI 修复测试"
                    notes.append(self.ask_ai(f"灵网代码刚与 GitHub 合并，测试没过：\n{failure}\n\n请修到 `uv run pytest -q` 全过，"
                                             "两边的改动意图都要保留。改完 git add 即可，不要 commit、push、reset。"))
                    failure = self.test()
                    if failure:
                        raise SyncError(f"合并后测试仍不过：{failure[-800:]}")
                    self.git("commit", "-q", "-am", f"fix: {self.device()} 合并 GitHub 更新后修复测试")
        except Exception:
            if (self.repo / ".git" / "MERGE_HEAD").exists():
                self.git("merge", "--abort", check=False)
            self.git("reset", "-q", "--hard", base, check=False)
            raise

    def check(self) -> str:
        """新进程里导入灵网（用宿主同一个 Python）；能导入返回空串，否则返回报错末尾。"""
        import sys
        try:
            proc = self.platform.run([sys.executable, "-W", "ignore", "-c", "import lingnet, lingnet.api"],
                                     cwd=self.repo, timeout=120)
        except subprocess.TimeoutExpired:
            return "导入超时"
        return "" if proc.returncode == 0 else (proc.stderr or proc.stdout)[-2000:]

    def test(self) -> str:
        """跑测试；全过返回空串，否则返回输出末尾。"""
        try:
            proc = self.platform.run([self.exe("uv"), "run", "pytest", "-q", "-x"], cwd=self.repo, timeout=TEST_TIMEOUT)
        except subprocess.TimeoutExpired:
            return "测试超时"
        return "" if proc.returncode == 0 else (proc.stdout + proc.stderr)[-3000:]

    def ask_ai(self, prompt: str) -> str:
        from .runtime.base import RunRequest
        from .runtime.claude_code import ClaudeCodeRuntime
        runtime = ClaudeCodeRuntime(self.platform)
        if not runtime.executable():
            raise SyncError("本机没有 Claude Code，无法自动解决冲突")
        channel = self.channel()
        result = runtime.run(RunRequest(prompt=prompt, system_prompt="", cwd=self.repo, idle_timeout=600,
                                        model=(channel or {}).get("model", ""), channel=channel))
        return result.text.strip()[:500]


def system_proxies() -> list[str]:
    """系统代理（Windows 注册表 / macOS 网络设置 / 环境变量），去重保序。"""
    import urllib.request
    found = urllib.request.getproxies()
    return list(dict.fromkeys(p for p in (found.get("https"), found.get("http")) if p))


def run_when_idle(platform: Platform, command: str, busy: Callable[[], bool], *, poll: float = 5) -> None:
    """等宿主空闲（没有在跑的轮次和对话）后，脱离当前进程执行一条命令（如重启宿主、发布前端）。
    命令会重启宿主时也不受影响：它不是宿主的子进程组，宿主退出不会连带结束它。"""
    def wait_and_run() -> None:
        while busy():
            time.sleep(poll)
        kwargs = dict(platform.popen_kwargs())
        if hasattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB"):
            kwargs["creationflags"] = kwargs.get("creationflags", 0) | subprocess.DETACHED_PROCESS | subprocess.CREATE_BREAKAWAY_FROM_JOB
        try:
            subprocess.Popen(command, shell=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, **kwargs)
        except OSError:  # 所在作业不允许脱离时退回普通方式
            kwargs["creationflags"] = kwargs.get("creationflags", 0) & ~getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0)
            subprocess.Popen(command, shell=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, **kwargs)
    threading.Thread(target=wait_and_run, name="lingnet-after-update", daemon=True).start()


class SyncError(Exception):
    pass
