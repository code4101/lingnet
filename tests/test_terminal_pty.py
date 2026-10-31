"""POSIX 普通版传输验收；不调用模型或 iTerm2。"""
import os
import signal
import sys
import time

import pytest

from lingnet.terminal_backends.posix_pty import PosixPTY


@pytest.mark.skipif(sys.platform == 'win32', reason='系统 PTY 需在 macOS/Linux 验证')
def test_pty_reads_screen_writes_input_and_releases_session(tmp_path):
    script = tmp_path / 'fake-cc'
    script.write_text('#!/bin/sh\nprintf "\033[2J\033[HREADY\n"\nIFS= read -r line\nprintf "GOT:%s\n" "$line"\nIFS= read -r finish\n', encoding='utf8')
    script.chmod(0o700)
    terminal = PosixPTY()
    pid = terminal.open(str(script), str(tmp_path))
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and 'READY' not in terminal.control(pid, 'screen', [], False):
            time.sleep(.05)
        assert 'READY' in terminal.control(pid, 'screen', [], False)
        terminal.control(pid, 'type', ['中文输入'], True)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and 'GOT:中文输入' not in terminal.control(pid, 'screen', [], False):
            time.sleep(.05)
        assert 'GOT:中文输入' in terminal.control(pid, 'screen', [], False)
        terminal.control(pid, 'type', ['exit'], True)
        deadline = time.monotonic() + 5
        while pid in terminal.pids() and time.monotonic() < deadline:
            time.sleep(.05)
        assert pid not in terminal.pids()
    finally:
        if pid in terminal.pids():
            os.kill(pid, signal.SIGTERM)
