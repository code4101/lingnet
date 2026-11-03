import subprocess
import sys
import time

import pytest

from lingnet.platform import GenericPlatform, WindowsPlatform


@pytest.mark.skipif(sys.platform != "win32", reason="Windows startup information")
def test_windows_background_processes_hide_console():
    kwargs = WindowsPlatform().popen_kwargs()
    assert kwargs["creationflags"] & subprocess.CREATE_NO_WINDOW
    assert kwargs["startupinfo"].dwFlags & subprocess.STARTF_USESHOWWINDOW
    assert kwargs["startupinfo"].wShowWindow == subprocess.SW_HIDE


def test_windows_npm_shim_runs_script_with_node(tmp_path):
    script = tmp_path / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
    script.parent.mkdir(parents=True)
    script.write_text("")
    (tmp_path / "node.exe").write_text("")
    shim = tmp_path / "codex.cmd"
    shim.write_text('@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    command = WindowsPlatform().resolve_command([str(shim), "exec", '-c', 'a="x y"'])
    assert command == [str(tmp_path / "node.exe"), str(script), "exec", "-c", 'a="x y"']


def test_windows_unwraps_shim_pointing_to_native_exe(tmp_path):
    exe = tmp_path / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
    exe.parent.mkdir(parents=True)
    exe.write_text("")
    shim = tmp_path / "claude.CMD"
    shim.write_text('CALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    assert WindowsPlatform().unwrap_exe_shim(str(shim)) == str(exe)
    other = tmp_path / "other.cmd"
    other.write_text("@echo hi\r\n")
    assert WindowsPlatform().unwrap_exe_shim(str(other)) == str(other)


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


def test_streaming_run_keeps_going_while_output_continues():
    """一直有输出就一直跑：总时长超过无输出时限也不截断，每行都回调。"""
    code = "import time\nfor i in range(5):\n    print(i, flush=True); time.sleep(0.6)"
    lines = []
    started = time.monotonic()
    proc = GenericPlatform().run([sys.executable, "-c", code], input="", on_line=lines.append, idle_timeout=1.5)
    assert time.monotonic() - started > 2.5 and proc.returncode == 0
    assert [line.strip() for line in lines] == ["0", "1", "2", "3", "4"] and proc.stdout.split() == ["0", "1", "2", "3", "4"]


@pytest.mark.skipif(sys.platform == "win32", reason="用 POSIX 进程组验证")
def test_streaming_run_kills_after_silence():
    code = "import time\nprint('start', flush=True)\ntime.sleep(30)"
    started = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        GenericPlatform().run([sys.executable, "-c", code], on_line=lambda line: None, idle_timeout=1.5)
    assert time.monotonic() - started < 5


def test_streaming_run_keeps_stdin_open_for_queue():
    """stdin_queue：写完 input 不关 stdin，继续写队列里的行，取到 None 才关（执行中插话）。"""
    import queue
    code = "import sys\nfor line in sys.stdin:\n    print('got', line.strip(), flush=True)"
    q = queue.Queue()
    lines = []

    def on_line(line):
        lines.append(line.strip())
        if line.strip() == "got a":
            q.put("b\n")
            q.put(None)

    proc = GenericPlatform().run([sys.executable, "-c", code], input="a\n", on_line=on_line, idle_timeout=10, stdin_queue=q)
    assert proc.returncode == 0 and lines == ["got a", "got b"]
