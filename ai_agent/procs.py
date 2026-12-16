"""Process bookkeeping for the engine and the monitor. A PID is only trusted when the live process's command line
is this project's venv python running our module — so STOP can never touch unrelated Python programs."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import psutil

from .config import LOG_DIR, ROOT, RUN_DIR

VENV_PY = ROOT / "models" / ".venv" / "Scripts" / "python.exe"
MODULES = {"engine": "ai_agent.prediction_agent", "monitor": "ai_agent.health_monitor"}
PID_FILES = {"engine": RUN_DIR / "engine.pid", "monitor": RUN_DIR / "monitor.pid"}


def verified_process(role: str) -> psutil.Process | None:
    try:
        pid = int(PID_FILES[role].read_text(encoding="utf-8").strip())
        p = psutil.Process(pid)
        cmd = " ".join(p.cmdline())
        if MODULES[role] in cmd and p.is_running() and p.status() != psutil.STATUS_ZOMBIE:
            return p
    except (OSError, ValueError, psutil.Error):
        pass
    return None


def spawn(role: str) -> int:
    """Starts the role detached from the console (no window), output to logs/<role>_console.log."""
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    py = str(VENV_PY if VENV_PY.exists() else Path(sys.executable))
    out = open(LOG_DIR / f"{role}_console.log", "a", encoding="utf-8")
    flags = 0
    if os.name == "nt":
        # pythonw.exe never allocates a console. With python.exe + DETACHED_PROCESS, the venv launcher's child (the
        # real console interpreter) has no console to inherit, so Windows opened an empty window for it.
        pyw = Path(py).with_name("pythonw.exe")
        if pyw.exists():
            py = str(pyw)
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    # Each process writes its own PID once it holds its instance lock: on Windows the venv python.exe is a launcher
    # whose child is the real interpreter, so Popen's PID is not the one to track.
    p = subprocess.Popen([py, "-m", MODULES[role]], cwd=str(ROOT), stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                         creationflags=flags, close_fds=True, env=env)
    return p.pid


class SingleInstance:
    """Exclusive OS lock on run/<role>.lock — a second engine or monitor cannot start, even if two START clicks race."""

    def __init__(self, role: str):
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        self.fh = open(RUN_DIR / f"{role}.lock", "a+")
        try:
            import msvcrt
            msvcrt.locking(self.fh.fileno(), msvcrt.LK_NBLCK, 1)
        except ImportError:
            import fcntl
            fcntl.flock(self.fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        PID_FILES[role].write_text(str(os.getpid()), encoding="utf-8")

    def release(self, role: str) -> None:
        PID_FILES[role].unlink(missing_ok=True)
        try:
            self.fh.close()
        except OSError:
            pass


def resource_usage(p: psutil.Process) -> dict[str, float]:
    try:
        with p.oneshot():
            return {"cpu_pct": round(p.cpu_percent(interval=0.5), 1), "rss_mb": round(p.memory_info().rss / 1e6, 1)}
    except psutil.Error:
        return {}
