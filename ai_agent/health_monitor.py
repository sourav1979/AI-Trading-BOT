"""Monitoring agent (separate process). Watches the engine and each model; never trades, never calls a broker.

Distinguishes: engine stopped/hung · model failed to load · invalid output · stale predictions · accuracy drop ·
Worker/D1 failure. Problems go to errors.log / model_health.log with model, IST timestamp and likely cause.
Restarts the engine at most max_restarts_per_hour times, then marks ERROR and stops retrying (no restart loops).
Every heartbeat_every_min it reports the overall status to D1 (/api/predictor/status) for the dashboard."""
from __future__ import annotations

import logging
import os
import sys
import time
from datetime import datetime, timedelta
from typing import Any

from . import state
from .config import RUN_DIR, now_ist, settings
from .data_store import is_trading_day
from .logging_setup import event, get_logger
from .procs import SingleInstance, resource_usage, spawn, verified_process
from .worker_client import WorkerClient, WorkerError, make_client
from .learning_access import LearningAccess

hlog = get_logger("model_health")
STOP_FLAG = RUN_DIR / "stop.flag"
HEARTBEAT = RUN_DIR / "engine.heartbeat"
HUNG_AFTER_SEC = 600   # a retrain can block the loop for a few minutes
BAD = {"UNHEALTHY", "FAILED_LOAD", "INVALID_OUTPUT", "ACCURACY_DROP", "STALE"}
PENDING = {"VALIDATING"}


def _age_sec(iso: str | None) -> float | None:
    if not iso:
        return None
    try:
        return (now_ist() - datetime.fromisoformat(iso)).total_seconds()
    except ValueError:
        return None


def assess(engine_alive: bool, st: dict[str, Any] | None = None, now: datetime | None = None) -> dict[str, Any]:
    """Overall status from engine liveness and engine_state.json. Shared with model_status.bat."""
    st = st if st is not None else state.read()
    now = now or now_ist()
    cfg = settings("monitor")
    models = st.get("models", {})
    issues: list[str] = []
    if not engine_alive:
        if st.get("engine_status") in ("STARTING", "TRAINING"):
            return {"overall": "DEGRADED", "issues": [f"engine {st['engine_status'].lower()}"], "models": models}
        return {"overall": "STOPPED", "issues": ["engine not running"], "models": models}
    if st.get("worker_ok") is False:
        issues.append(f"Worker/D1 connectivity: {st.get('worker_error')}")
    hb = HEARTBEAT.read_text(encoding="utf-8").strip() if HEARTBEAT.exists() else None
    hb_age = _age_sec(hb)
    if st.get("engine_status") not in ("TRAINING", "STARTING") and (hb_age is None or hb_age > HUNG_AFTER_SEC):
        issues.append(f"engine heartbeat {'missing' if hb_age is None else f'{int(hb_age)} s old'} (hung?)")
    t = now.hour * 60 + now.minute
    if is_trading_day(now.date(), set(st.get("holidays") or [])) and 9 * 60 + 45 <= t <= 15 * 60 + 30:
        age = _age_sec(st.get("last_prediction"))
        if age is None or age > cfg["stale_prediction_min"] * 60:
            issues.append(f"predictions stale (last {st.get('last_prediction') or 'never'})")
    bad = {n: m for n, m in models.items() if m.get("status") in BAD | PENDING}
    issues += [f"{n}: {m['status']} — {m.get('detail', '')[:120]}" for n, m in bad.items()]
    loaded = [n for n, m in models.items() if m.get("status") in ("HEALTHY", "DEGRADED", "TRAINING")]
    if st.get("last_prediction_error"):
        issues.append(f"last prediction failed: {st['last_prediction_error'][:160]}")
    read_age = _age_sec(st.get("last_d1_read"))
    worker_down = st.get("worker_ok") is False and (read_age is None or read_age > 3600)
    core_stale = any(k in (st.get("data_missing") or []) for k in ("nifty_daily", "vix_daily", "option_chain_eod"))
    if core_stale:
        issues.append(f"data missing/stale: {', '.join(k for k in st['data_missing'] if k != 'global_markets')}")
    if not loaded or worker_down:
        overall = "ERROR"
    elif issues:
        overall = "DEGRADED"
    else:
        overall = "RUNNING"
    return {"overall": overall, "issues": issues, "models": models}


class Monitor:
    def __init__(self, client: WorkerClient | None = None):
        self.client = client or make_client()
        self.learning = LearningAccess(self.client)
        self.last_status: dict[str, str] = {}
        self.last_report = 0.0
        self.last_overall: str | None = None
        self.last_issues: tuple[str, ...] | None = None
        self.last_ping = 0.0
        self.restarts: list[datetime] = []
        self.gave_up = False

    def log_model_changes(self, models: dict[str, Any]) -> None:
        for name, m in models.items():
            s = m.get("status")
            if self.last_status.get(name) != s:
                level = logging.ERROR if s in BAD else logging.WARNING if s in PENDING else logging.INFO
                event(hlog, level, "model status changed", model=name, status=s, previous=self.last_status.get(name), detail=m.get("detail"))
                self.last_status[name] = s

    def maybe_restart(self, why: str) -> None:
        cap = settings("monitor")["max_restarts_per_hour"]
        self.restarts = [t for t in self.restarts if t > now_ist() - timedelta(hours=1)]
        if len(self.restarts) >= cap:
            if not self.gave_up:
                event(hlog, logging.CRITICAL, "engine restart limit reached — not restarting", reason=why, restarts_last_hour=len(self.restarts),
                      likely_cause="repeated crash; see errors.log and logs/engine_console.log")
                state.update(engine_status="ERROR")
                self.gave_up = True
            return
        self.restarts.append(now_ist())
        state.update(engine_status="STARTING", starting_since=now_ist().isoformat(timespec="seconds"))
        event(hlog, logging.ERROR, "engine down — restarting", reason=why, attempt=len(self.restarts))
        p = verified_process("engine")
        if p:   # hung: stop only our verified engine process
            p.terminate()
            try:
                p.wait(15)
            except Exception:
                p.kill()
        spawn("engine")

    def report(self, a: dict[str, Any], usage: dict[str, float]) -> None:
        st = state.read()
        self.learning = LearningAccess(self.client)  # Reload the engine's complete cached reference; no network call.
        health = {
            "issues": a["issues"][:20], "usage": usage, "engine_status": st.get("engine_status"), "learningAccess": self.learning.provenance(),
            "last_d1_read": st.get("last_d1_read"), "last_d1_write": st.get("last_d1_write"), "last_prediction": st.get("last_prediction"),
            "last_training": st.get("last_training"), "last_evaluation": st.get("last_evaluation"), "recent_errors": st.get("recent_errors", [])[:5],
            "models": {n: {k: m.get(k) for k in ("status", "detail", "version", "trained_at", "latency_ms", "last_inference")} for n, m in a["models"].items()},
        }
        try:
            self.client.post("/api/predictor/status", {"overall": a["overall"], "health": health})
        except WorkerError as e:
            event(hlog, logging.ERROR, "status report failed", error=str(e), likely_cause="Worker or D1 unreachable")

    def tick(self) -> dict[str, Any]:
        cfg = settings("schedule")
        p = verified_process("engine")
        alive = p is not None
        st = state.read()
        hb = HEARTBEAT.read_text(encoding="utf-8").strip() if HEARTBEAT.exists() else None
        hb_age = _age_sec(hb)
        starting = st.get("engine_status") in ("STARTING", "TRAINING") and (_age_sec(st.get("starting_since")) or 0) < 180
        if not alive and starting:
            pass   # a just-spawned engine is still importing and has not taken its lock yet — not a crash
        elif not alive and st.get("engine_status") != "STOPPED":
            self.maybe_restart("engine process not running")
        elif alive and (hb_age is None or hb_age > HUNG_AFTER_SEC) and st.get("engine_status") not in ("TRAINING", "STARTING"):
            self.maybe_restart(f"engine heartbeat {hb_age and int(hb_age)} s old (hung)")
        elif alive:
            self.gave_up = False
        if time.time() - self.last_ping > 300:   # connectivity check that costs no D1 reads
            self.last_ping = time.time()
            try:
                self.client.post("/api/predictor/ping", {})
            except WorkerError as e:
                event(hlog, logging.ERROR, "Worker unreachable", error=str(e), likely_cause="network down, Worker error, or wrong PREDICTOR_HMAC_SECRET")
        a = assess(verified_process("engine") is not None)
        self.log_model_changes(a["models"])
        usage = resource_usage(p) if p else {}
        if usage.get("rss_mb", 0) > 2000:
            event(hlog, logging.WARNING, "engine memory high", **usage)
        issues = tuple(a["issues"])
        if a["overall"] != self.last_overall or issues != self.last_issues or time.time() - self.last_report > cfg["heartbeat_every_min"] * 60:
            self.last_report, self.last_overall, self.last_issues = time.time(), a["overall"], issues
            self.report(a, usage)
            event(hlog, logging.INFO, "health", overall=a["overall"], issues=a["issues"][:10], **usage)
        return a

    def run(self) -> None:
        event(hlog, logging.INFO, "monitor started", pid=os.getpid())
        while not STOP_FLAG.exists():
            try:
                self.tick()
            except Exception as e:
                event(hlog, logging.ERROR, "monitor tick failed", error=str(e), exc_info=True)
            for _ in range(settings("monitor")["check_every_sec"]):
                if STOP_FLAG.exists():
                    break
                time.sleep(1)
        # Shutdown: wait for the engine to exit, then report STOPPED.
        for _ in range(30):
            if verified_process("engine") is None:
                break
            time.sleep(1)
        try:
            self.client.post("/api/predictor/status", {"overall": "STOPPED", "health": {"issues": ["stopped from laptop (stop_models.bat)"], "stopped_at": now_ist().isoformat(timespec="seconds")}})
        except WorkerError as e:
            event(hlog, logging.ERROR, "final status report failed", error=str(e))
        event(hlog, logging.INFO, "monitor stopped")


def main() -> int:
    try:
        lock = SingleInstance("monitor")
    except OSError:
        print("Monitor already running.", file=sys.stderr)
        return 1
    try:
        Monitor().run()
    finally:
        lock.release("monitor")
    return 0


if __name__ == "__main__":
    sys.exit(main())
