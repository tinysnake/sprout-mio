#!/usr/bin/env python3
"""Hold the session's kernel flock until the owning runner exits or loses its lease."""
import fcntl
import json
import os
import select
import signal
import socket
import sys
import time
import uuid

timeout_ms, attempt = sys.argv[1:]
parent = os.getppid()
timeout = int(timeout_ms) / 1000
with os.fdopen(3, 'a+', encoding='utf-8') as lock:
    # The inode is permanent. Removing it would allow another process to lock a new inode.
    deadline = time.monotonic() + timeout + 5
    announced_wait = False
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if not announced_wait:
                print('Pi brain session lock waiting', file=sys.stderr, flush=True)
                announced_wait = True
            if os.getppid() != parent or time.monotonic() >= deadline:
                sys.exit(1)
            time.sleep(0.025)
    if os.getppid() != parent:
        sys.exit(1)
    lock.seek(0)
    lock.truncate()
    json.dump({'host': socket.gethostname(), 'pid': parent, 'attempt': attempt, 'token': str(uuid.uuid4())}, lock)
    lock.flush()
    print('locked', flush=True)
    while True:
        readable, _, _ = select.select([sys.stdin], [], [], timeout)
        if not readable:
            # A suspended runner cannot service its own timer. Kill it before releasing the lock.
            # The parent relationship remains valid even if the numeric PID is later reused.
            if os.getppid() == parent:
                os.kill(parent, signal.SIGKILL)
                while os.getppid() == parent:
                    time.sleep(0.01)
            sys.exit(1)
        data = os.read(sys.stdin.fileno(), 4096)
        if not data:
            if os.getppid() == parent:
                os.kill(parent, signal.SIGKILL)
                while os.getppid() == parent:
                    time.sleep(0.01)
            sys.exit(0)
        if b'close' in data:
            sys.exit(0)
