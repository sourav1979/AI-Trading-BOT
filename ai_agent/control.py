"""START / STOP / RESTART / STATUS for the local prediction system (used by the .bat files).

    python -m ai_agent.control start | stop | restart | status | predict | retrain | ensure

ensure: starts the system if it is not running (used by the scheduled autostart task), unless it was stopped with stop.

STOP only signals and, if needed, terminates processes whose PID file AND command line identify them as this
system's engine or monitor — never other Python programs, the broker gateway or the website."""
from __future__ import annotations

import sys
import time

from . import state
from .config import RUN_DIR, now_ist
from .health_monitor import assess
from .logging_setup import event, get_logger
from .procs import PID_FILES, resource_usage, spawn, verified_process

log = get_logger("ai_agent")
STOP_FLAG = RUN_DIR / "stop.flag"
# Written by `stop`, cleared by `start`. While it exists the system was stopped on purpose, so `ensure` leaves it stopped.
USER_STOP_FLAG = RUN_DIR / "user_stopped.flag"
MODELS = ["xgboost", "lightgbm", "garch", "egarch", "hmm", "monte_carlo", "xgboost_intraday", "lightgbm_intraday"]


def start() -> int:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    engine, monitor = verified_process("engine"), verified_process("monitor")
    if engine and monitor:
        print(f"Already running (engine PID {engine.pid}, monitor PID {monitor.pid}). Nothing started.")
        return 0
    STOP_FLAG.unlink(missing_ok=True)
    USER_STOP_FLAG.unlink(missing_ok=True)
    event(log, 20, "start requested", engine_running=bool(engine), monitor_running=bool(monitor))
    if not engine:
        state.update(engine_status="STARTING", starting_since=now_ist().isoformat(timespec="seconds"), last_prediction_error=None)
        spawn("engine")
        print("Engine starting …")
    if not monitor:
        spawn("monitor")
        print("Monitor starting …")
    # Wait for the startup checks (first run also trains every model, which takes a few minutes).
    shown = set()
    for _ in range(900):
        st = state.read()
        s = st.get("engine_status")
        startup = st.get("startup") or {}
        for k in ("worker", "d1_data", "models", "first_prediction"):
            if k in startup and k not in shown:
                shown.add(k)
                print(f"  {k:<17} {startup[k]}")
        if s == "TRAINING" and "training" not in shown:
            shown.add("training")
            print("  training          first run — training and walk-forward testing all models (≈5 min) …")
        if s in ("RUNNING", "ERROR") and "first_prediction" in startup or s == "ERROR":
            break
        if not verified_process("engine") and s not in ("STARTING", "TRAINING") and _ > 10:
            print("  engine exited — see logs\\errors.log and logs\\engine_console.log")
            break
        time.sleep(1)
    for _ in range(15):   # let the monitor take its lock and record its PID before reporting
        if verified_process("monitor"):
            break
        time.sleep(1)
    return status()


def ensure() -> int:
    """For the Windows scheduled task: start the system if it is not running (after a crash, a reboot or logon), unless
    it was stopped on purpose with `stop`. Quiet when there is nothing to do."""
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    if verified_process("engine") and verified_process("monitor"):
        return 0
    if USER_STOP_FLAG.exists():
        return 0
    event(log, 20, "autostart: system not running, starting it")
    return start()


def stop() -> int:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    USER_STOP_FLAG.write_text(now_ist().isoformat(timespec="seconds"), encoding="utf-8")   # a deliberate stop: ensure leaves it stopped
    engine, monitor = verified_process("engine"), verified_process("monitor")
    if not engine and not monitor:
        print("Not running.")
        state.update(engine_status="STOPPED")
        return 0
    STOP_FLAG.write_text(now_ist().isoformat(timespec="seconds"), encoding="utf-8")
    event(log, 20, "stop requested", engine_pid=engine.pid if engine else None, monitor_pid=monitor.pid if monitor else None)
    print("Stopping (finishing the current task, up to 60 s) …")
    for _ in range(60):
        if not verified_process("engine") and not verified_process("monitor"):
            break
        time.sleep(1)
    for role in ("engine", "monitor"):
        p = verified_process(role)
        if p:   # still alive: terminate only this verified process
            print(f"  {role} did not exit in time — terminating PID {p.pid}")
            p.terminate()
            try:
                p.wait(10)
            except Exception:
                p.kill()
            PID_FILES[role].unlink(missing_ok=True)
    state.update(engine_status="STOPPED")
    event(log, 20, "system stopped")
    print("Stopped.")
    return 0


def restart() -> int:
    stop()
    time.sleep(2)
    return start()


def status() -> int:
    engine, monitor = verified_process("engine"), verified_process("monitor")
    st = state.read()
    a = assess(engine is not None, st)
    print()
    print(f"  OVERALL STATUS     {a['overall']}")
    print(f"  AI engine          {'RUNNING (PID %d)' % engine.pid if engine else 'STOPPED'}" + (f"  cpu {u.get('cpu_pct')}%  mem {u.get('rss_mb')} MB" if engine and (u := resource_usage(engine)) else ""))
    print(f"  Monitor agent      {'RUNNING (PID %d)' % monitor.pid if monitor else 'STOPPED'}")
    print(f"  Worker connection  {'OK' if st.get('worker_ok') else 'FAILED: ' + str(st.get('worker_error')) if st.get('worker_ok') is False else 'unknown'}")
    print(f"  Last D1 read       {st.get('last_d1_read') or 'never'}")
    print(f"  Last D1 write      {st.get('last_d1_write') or 'never'}")
    print(f"  Last prediction    {st.get('last_prediction') or 'never'}  {st.get('last_prediction_id') or ''} {st.get('last_outlook') or ''} {st.get('last_status') or ''}")
    print(f"  Last training      {st.get('last_training') or 'never'}")
    print(f"  Last evaluation    {st.get('last_evaluation') or 'never'}")
    print()
    print("  MODEL              STATUS           VERSION                       DETAIL")
    for n in MODELS:
        m = st.get("models", {}).get(n, {})
        print(f"  {n:<18} {m.get('status', 'UNKNOWN'):<16} {str(m.get('version') or ''):<29} {str(m.get('detail') or '')[:70]}")
    if a["issues"]:
        print("\n  ISSUES")
        for i in a["issues"][:12]:
            print(f"   - {i}")
    errs = st.get("recent_errors", [])[:5]
    if errs:
        print("\n  LATEST ERRORS (full detail in logs\\errors.log)")
        for e in errs:
            print(f"   {e['at']}  {e['source']}: {e['error'][:110]}")
    print()
    return 0 if a["overall"] in ("RUNNING", "DEGRADED", "STOPPED") else 1


def request(flag: str, label: str) -> int:
    if not verified_process("engine"):
        print("Engine is not running — start it first (start_models.bat).")
        return 1
    (RUN_DIR / flag).write_text(now_ist().isoformat(timespec="seconds"), encoding="utf-8")
    print(f"{label} requested; the engine picks it up within ~20 s. Check model_status.bat or logs\\prediction.log.")
    return 0


def main(argv: list[str]) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except AttributeError:
        pass
    cmd = argv[1] if len(argv) > 1 else "status"
    actions = {"start": start, "stop": stop, "restart": restart, "status": status, "ensure": ensure,
               "predict": lambda: request("manual_request.flag", "Manual prediction"), "retrain": lambda: request("retrain_request.flag", "Retraining")}
    if cmd not in actions:
        print(__doc__)
        return 2
    return actions[cmd]()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
