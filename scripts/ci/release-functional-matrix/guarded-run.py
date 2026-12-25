#!/usr/bin/env python3
"""Run one isolated command while measuring the complete task tree."""
import os
from pathlib import Path
import resource
import shutil
import signal
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
GIB = 1024**3
STOP_AT = 7 * GIB // 4
HARD_CAP = 2 * GIB
FLOOR = 4 * GIB  # CI-only scratch gate; the controlled-host package is unchanged.
SINGLE_FILE_CAP = GIB // 4


def measured():
    roots = [ROOT]
    socket_dir = os.environ.get("MAAYO_CHROME_TMPDIR")
    if socket_dir:
        extra = Path(socket_dir)
        assert extra.parent == Path("/tmp") and extra.name.startswith("maayo52.")
        assert extra.is_dir() and not extra.is_symlink()
        roots.append(extra)
    for attempt in range(5):
        sample = subprocess.run(["du", "-sb", *map(str, roots)], capture_output=True,
                                text=True, env={**os.environ, "LC_ALL": "C"})
        if sample.returncode == 0:
            rows = sample.stdout.splitlines()
            break
        errors = sample.stderr.splitlines()
        if not errors or any("No such file or directory" not in error for error in errors) or attempt == 4:
            raise OSError(sample.stderr)
    return sum(int(line.split()[0]) for line in rows), min(shutil.disk_usage(root).free for root in roots)


def child_limit():
    resource.setrlimit(resource.RLIMIT_FSIZE, (SINGLE_FILE_CAP, SINGLE_FILE_CAP))


def run(command):
    before, free = measured()
    if before >= STOP_AT or free < FLOOR + 2 * GIB:
        sys.exit(f"Disk preflight blocked: task_bytes={before} free_bytes={free}")
    print(f"disk start task_bytes={before} free_bytes={free}", flush=True)
    proc = subprocess.Popen(command, start_new_session=True, preexec_fn=child_limit)
    peak = before
    minimum = free
    try:
        while proc.poll() is None:
            try:
                proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                pass
            used, free = measured()
            peak, minimum = max(peak, used), min(minimum, free)
            if used >= STOP_AT or free < FLOOR:
                os.killpg(proc.pid, signal.SIGTERM)
                sys.exit(f"Disk guard stopped task: task_bytes={used} free_bytes={free}")
        used, free = measured()
        peak, minimum = max(peak, used), min(minimum, free)
        if peak > HARD_CAP or minimum < FLOOR:
            sys.exit(f"Disk limits violated: task_bytes={peak} free_bytes={minimum}")
        return proc.returncode
    finally:
        if proc.poll() is None:
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
        print(f"disk peak_observed_task_bytes={peak} min_observed_free_bytes={minimum}", flush=True)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
