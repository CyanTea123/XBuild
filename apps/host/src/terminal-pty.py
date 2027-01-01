#!/usr/bin/env python3
"""Minimal PTY host for XBuild's built-in terminal pane.

Newline-delimited JSON on stdin/stdout. One process per terminal tab.
Commands: start, write, resize, kill. Events: ready, data, exit.
"""
import codecs
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios


def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, OSError):
        pass


def kill_group(child):
    """Terminate the whole foreground process group, not just the shell."""
    if child is None or child.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(child.pid), signal.SIGHUP)
    except OSError:
        pass
    try:
        child.wait(timeout=0.2)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(os.getpgid(child.pid), signal.SIGKILL)
    except OSError:
        pass


def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            written = os.write(fd, view)
        except OSError:
            return
        if written <= 0:
            return
        view = view[written:]


def main():
    child = None
    master = None
    stdin_buf = b""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    commands = []

    def read_commands():
        """Read all complete newline-delimited commands from fd 0 without buffering prefetch."""
        nonlocal stdin_buf
        data = os.read(0, 65536)
        if not data:
            return False
        stdin_buf += data
        while True:
            idx = stdin_buf.find(b"\n")
            if idx < 0:
                break
            line = stdin_buf[:idx]
            stdin_buf = stdin_buf[idx + 1:]
            try:
                cmd = json.loads(line.decode("utf-8"))
            except Exception:
                continue
            if isinstance(cmd, dict):
                commands.append(cmd)
        return True

    def drain_master(final=False):
        """Drain buffered PTY output without blocking."""
        while master is not None:
            try:
                r, _, _ = select.select([master], [], [], 0)
            except (OSError, ValueError):
                break
            if not r:
                break
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            text = decoder.decode(chunk)
            if text:
                emit({"op": "data", "data": text})
        if final:
            tail = decoder.decode(b"", final=True)
            if tail:
                emit({"op": "data", "data": tail})

    finished = False

    def finish(status=None):
        """Kill the child group, close the PTY and emit a single exit event."""
        nonlocal master, finished
        if finished:
            return
        finished = True
        if child is not None:
            kill_group(child)
            if status is None:
                status = child.poll() if child.poll() is not None else 0
        if status is None:
            status = 0
        if master is not None:
            try:
                os.close(master)
            except OSError:
                pass
            master = None
        emit({"op": "exit", "status": status})

    try:
        while True:
            fds = [0]
            if master is not None:
                fds.append(master)
            try:
                r, _, _ = select.select(fds, [], [], 0.2)
            except (OSError, ValueError):
                break

            if 0 in r:
                try:
                    if not read_commands():
                        # Parent closed stdin: tear down the child group and exit.
                        finish(130)
                        return
                except OSError:
                    finish(130)
                    return

            while commands:
                cmd = commands.pop(0)
                op = cmd.get("op")
                if op == "start" and child is None:
                    cols = max(1, min(500, int(cmd.get("cols") or 80)))
                    rows = max(1, min(500, int(cmd.get("rows") or 24)))
                    cwd = cmd.get("cwd")
                    if not isinstance(cwd, str) or not os.path.isdir(cwd):
                        cwd = os.getcwd()
                    command = cmd.get("command")
                    try:
                        master, slave = pty.openpty()
                    except OSError as err:
                        emit({"op": "exit", "status": 127, "error": str(err)})
                        return
                    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
                    argv = ["/bin/sh", "-c", command] if isinstance(command, str) and command else [os.environ.get("SHELL") or "/bin/sh"]
                    try:
                        child = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave,
                                                 cwd=cwd, start_new_session=True, close_fds=True)
                    except Exception as err:
                        os.close(master)
                        os.close(slave)
                        master = None
                        emit({"op": "exit", "status": 127, "error": str(err)})
                        return
                    os.close(slave)
                    emit({"op": "ready", "pid": child.pid})
                elif op == "write" and master is not None:
                    data = cmd.get("data")
                    if isinstance(data, str):
                        write_all(master, data.encode("utf-8"))
                elif op == "resize" and master is not None:
                    cols = max(1, min(500, int(cmd.get("cols") or 80)))
                    rows = max(1, min(500, int(cmd.get("rows") or 24)))
                    try:
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
                        if child is not None and child.poll() is None:
                            os.killpg(os.getpgid(child.pid), signal.SIGWINCH)
                    except OSError:
                        pass
                elif op == "kill":
                    finish()
                    return

            if master is not None and master in r:
                eof = False
                try:
                    chunk = os.read(master, 65536)
                    if chunk:
                        text = decoder.decode(chunk)
                        if text:
                            emit({"op": "data", "data": text})
                    else:
                        eof = True
                except OSError:
                    # Linux PTY master raises EIO once the slave is closed.
                    eof = True
                if eof or (child is not None and child.poll() is not None):
                    drain_master(final=True)
                    status = child.wait() if child is not None else 0
                    finish(status)
                    return
    except KeyboardInterrupt:
        pass
    finally:
        finish()


if __name__ == "__main__":
    main()
