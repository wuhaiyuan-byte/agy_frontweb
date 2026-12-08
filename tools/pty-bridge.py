#!/usr/bin/env python3
"""Minimal PTY bridge for local mode.

Node has no built-in PTY, and `script` allocates one with a 0x0 window, which
makes tmux fall back to 80x24. This allocates a real PTY at the requested size,
forwards stdio, and applies live resize requests read from a FIFO.

    pty-bridge.py <cols> <rows> <fifo> <command>
"""
import ctypes
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

cols = int(sys.argv[1])
rows = int(sys.argv[2])
fifo = sys.argv[3]
command = sys.argv[4]

# The bridge must not outlive the gateway. Without this, killing the gateway
# leaves the bridge (and the `agy` it started) re-parented to init, still
# running and still drawing on the account — exactly the shape of unattended
# traffic that Antigravity's abuse controls read as automation.
try:
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    PR_SET_PDEATHSIG = 1
    libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM, 0, 0, 0)
except Exception:
    libc = None


def set_size(fd, c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))


pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = os.environ.get("TERM", "xterm-256color")
    os.execvp("/bin/sh", ["/bin/sh", "-c", command])

set_size(fd, cols, rows)
os.kill(pid, signal.SIGWINCH)


def die_with_parent(signum, frame):
    """Take the child down with us, so no `agy` is left behind."""
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    sys.exit(128 + signum)


for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    signal.signal(sig, die_with_parent)

# prctl() only arms the signal; if the gateway was already gone by the time we
# set it up, we would never receive it. Check once.
if os.getppid() == 1:
    die_with_parent(signal.SIGTERM, None)

try:
    ctl = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
except OSError:
    ctl = -1

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()

while True:
    try:
        watch = [fd, stdin_fd] + ([ctl] if ctl >= 0 else [])
        ready, _, _ = select.select(watch, [], [], 1.0)
    except OSError:
        break

    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        try:
            os.write(stdout_fd, data)
        except OSError:
            break

    if stdin_fd in ready:
        try:
            data = os.read(stdin_fd, 65536)
        except OSError:
            break
        if not data:
            break
        if os.getppid() == 1:
            # Re-parented to init: the gateway is gone, so this PTY has no owner.
            die_with_parent(signal.SIGTERM, None)
        try:
            os.write(fd, data)
        except OSError:
            break

    if ctl >= 0 and ctl in ready:
        try:
            line = os.read(ctl, 256).decode("utf8", "ignore")
        except OSError:
            line = ""
        for token in line.split():
            if "x" not in token:
                continue
            try:
                c, r = token.split("x")
                set_size(fd, int(c), int(r))
                os.kill(pid, signal.SIGWINCH)
            except ValueError:
                pass

try:
    _, status = os.waitpid(pid, 0)
except OSError:
    status = 0

# Propagate the child's real status: plain code, or 128+signum for a signal.
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
