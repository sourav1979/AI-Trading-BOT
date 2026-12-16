"""Shared engine state on disk (atomic JSON): last D1 read/write, predictions, training, per-model health.
The engine writes it; the monitor and `model_status.bat` read it."""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from contextlib import contextmanager
from typing import Any

from .config import RUN_DIR, now_ist

STATE_FILE = RUN_DIR / "engine_state.json"
_lock = threading.Lock()
LOCK_FILE = RUN_DIR / "engine_state.lock"


@contextmanager
def _process_lock():
    """Serialize the engine and monitor's read/modify/write cycles."""
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    with LOCK_FILE.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            if handle.seek(0, os.SEEK_END) == 0:
                handle.write(b"\0")
                handle.flush()
            deadline = time.monotonic() + 10
            while True:
                try:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("timed out waiting for engine state lock")
                    time.sleep(0.02)
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)


def read() -> dict[str, Any]:
    for attempt in range(5):
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError):
            if attempt == 4:
                raise
            time.sleep(0.02 * (attempt + 1))
    raise AssertionError("unreachable")


def _write(data: dict[str, Any]) -> None:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=RUN_DIR, prefix="engine_state.", suffix=".tmp", delete=False) as handle:
        tmp = handle.name
        handle.write(json.dumps(data, indent=2, default=str))
    try:
        for attempt in range(10):
            try:
                os.replace(tmp, STATE_FILE)
                break
            except PermissionError:
                if attempt == 9:
                    raise
                time.sleep(0.02 * (attempt + 1))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def update(**fields: Any) -> None:
    with _lock, _process_lock():
        data = read()
        data.update(fields)
        _write(data)


def stamp(key: str) -> None:
    update(**{key: now_ist().isoformat(timespec="seconds")})


def set_model_health(model: str, status: str, detail: str = "", **extra: Any) -> None:
    """status: HEALTHY | DEGRADED | UNHEALTHY | FAILED_LOAD | INVALID_OUTPUT | STALE | STOPPED | NOT_TRAINED | ACCURACY_DROP | VALIDATING"""
    with _lock, _process_lock():
        data = read()
        models = data.setdefault("models", {})
        prev = models.get(model, {})
        models[model] = {**prev, "status": status, "detail": detail[:500], "at": now_ist().isoformat(timespec="seconds"), **extra}
        _write(data)


def push_error(source: str, message: str) -> None:
    with _lock, _process_lock():
        data = read()
        errs = data.setdefault("recent_errors", [])
        errs.insert(0, {"at": now_ist().isoformat(timespec="seconds"), "source": source, "error": message[:500]})
        del errs[10:]
        _write(data)


def resolve_startup_errors(started_at: str) -> None:
    """Retire prior faults disproved by a successful signed startup; errors.log keeps the audit trail."""
    with _lock, _process_lock():
        data = read()
        errors = data.get("recent_errors", [])
        data["recent_errors"] = [e for e in errors if not (
            e.get("at", "") < started_at and (
                (e.get("source") == "startup" and '"bad trigger"' in e.get("error", "")) or
                (e.get("source") == "engine" and "[WinError 32]" in e.get("error", ""))
            )
        )]
        if len(data["recent_errors"]) != len(errors):
            _write(data)
