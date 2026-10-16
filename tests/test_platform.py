import subprocess
import sys
import time

import pytest

from lingnet.platform import GenericPlatform, WindowsPlatform


def test_windows_npm_shim_runs_script_with_node(tmp_path):
    script = tmp_path / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
    script.parent.mkdir(parents=True)
    script.write_text("")
    (tmp_path / "node.exe").write_text("")
    shim = tmp_path / "codex.cmd"
    shim.write_text('@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    command = WindowsPlatform().resolve_command([str(shim), "exec", '-c', 'a="x y"'])
    assert command == [str(tmp_path / "node.exe"), str(script), "exec", "-c", 'a="x y"']


def test_windows_leaves_exe_and_unknown_shims(tmp_path):
    shim = tmp_path / "other.cmd"
    shim.write_text("@echo hi\r\n")
    assert WindowsPlatform().resolve_command([str(shim), "x"]) == [str(shim), "x"]
    assert WindowsPlatform().resolve_command(["claude.exe", "-p"]) == ["claude.exe", "-p"]


def test_run_passes_utf8_stdin():
    proc = GenericPlatform().run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"],
                                 input="灵网\n“引号”")
    assert proc.returncode == 0 and proc.stdout == "灵网\n“引号”"


@pytest.mark.skipif(sys.platform == "win32", reason="用 POSIX 进程组验证")
def test_run_timeout_kills_child_processes(tmp_path):
    marker = tmp_path / "child.pid"
    code = ("import subprocess, sys, time; "
            f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); "
            f"open({str(marker)!r}, 'w').write(str(p.pid)); time.sleep(30)")
    with pytest.raises(subprocess.TimeoutExpired):
        GenericPlatform().run([sys.executable, "-c", code], timeout=2)
    child = int(marker.read_text())
    time.sleep(0.3)
    with pytest.raises(ProcessLookupError):
        import os
        os.kill(child, 0)


@pytest.mark.skipif(sys.platform == "win32", reason="用 POSIX 进程组验证")
def test_run_cancel_kills_child_processes(tmp_path):
    import threading
    from lingnet.platform import Cancelled
    marker = tmp_path / "child.pid"
    code = ("import subprocess, sys, time; "
            f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); "
            f"open({str(marker)!r}, 'w').write(str(p.pid)); time.sleep(30)")
    cancel = threading.Event()
    threading.Timer(1.5, cancel.set).start()
    started = time.monotonic()
    with pytest.raises(Cancelled):
        GenericPlatform().run([sys.executable, "-c", code], input="", timeout=30, cancel=cancel)
    assert time.monotonic() - started < 5
    child = int(marker.read_text())
    time.sleep(0.3)
    with pytest.raises(ProcessLookupError):
        import os
        os.kill(child, 0)
