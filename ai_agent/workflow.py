"""Sequential workflow for one local prediction cycle: a fixed list of stages run in order, and each stage is traced.

The stage bodies live in prediction_agent.py (Engine methods). This module runs them in order (plain Python; LangGraph and
LangChain are not used and must not be installed on the laptop), records one span per stage (start, duration, OK or ERROR)
in the local SQLite store, so a cycle's real path can be read back with `python -m ai_agent.workflow`. Tracing never changes
a cycle: a failed trace write is logged and ignored, and a stage error stops the cycle and propagates."""
from __future__ import annotations

import logging
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from .logging_setup import event, get_logger

log = get_logger("workflow")

# The cycle as data, in run order. Linear: a failed stage stops the cycle, as it always did.
CYCLE_NODES = ["sync", "prepare", "models", "combine", "enrich", "assemble", "validate", "store", "publish"]

SPAN_TABLE = """CREATE TABLE IF NOT EXISTS workflow_spans (
    run_id TEXT NOT NULL, seq INTEGER NOT NULL, node TEXT NOT NULL, started_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (run_id, seq)) WITHOUT ROWID"""


@dataclass
class Span:
    node: str
    started_at: str
    duration_ms: int
    status: str          # OK | ERROR
    detail: str = ""


@dataclass
class Cycle:
    """Per-run context. Stages read and write `v`; the runner passes this object to each stage."""
    run_id: str
    trigger: str
    slot: datetime
    t0: float
    v: dict[str, Any] = field(default_factory=dict)
    spans: list[Span] = field(default_factory=list)


class _Sequence:
    """Runs CYCLE_NODES in order. A failed stage records an ERROR span and re-raises, so the cycle stops as before."""

    def __init__(self, nodes: dict[str, Callable[[Cycle], None]]):
        self._nodes = nodes

    def invoke(self, _state: dict, config: dict) -> dict:
        ctx: Cycle = config["configurable"]["ctx"]
        for name in CYCLE_NODES:
            started = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            t = time.perf_counter()
            try:
                self._nodes[name](ctx)
            except Exception as e:
                ctx.spans.append(Span(name, started, int((time.perf_counter() - t) * 1000), "ERROR", str(e)[:300]))
                raise
            ctx.spans.append(Span(name, started, int((time.perf_counter() - t) * 1000), "OK"))
        return {}


def build_graph(nodes: dict[str, Callable[[Cycle], None]]) -> _Sequence:
    """Build the cycle runner. Every node in CYCLE_NODES must have a function."""
    missing = [n for n in CYCLE_NODES if n not in nodes]
    if missing:
        raise ValueError(f"workflow: no function for {missing}")
    return _Sequence(nodes)


def run_cycle(graph, ctx: Cycle, con: sqlite3.Connection | None) -> dict[str, Any]:
    """Run one cycle and save its trace. Stage errors propagate; trace errors never do."""
    try:
        graph.invoke({}, config={"configurable": {"ctx": ctx}})
    finally:
        if con is not None:
            save_spans(con, ctx.run_id, ctx.spans)
    return ctx.v


def save_spans(con: sqlite3.Connection, run_id: str, spans: list[Span]) -> None:
    try:
        con.execute(SPAN_TABLE)
        con.executemany("INSERT INTO workflow_spans (run_id, seq, node, started_at, duration_ms, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        [(run_id, i, s.node, s.started_at, s.duration_ms, s.status, s.detail[:300]) for i, s in enumerate(spans)])
        # Keep only the most recent 200 cycles so the local database stays small.
        con.execute("DELETE FROM workflow_spans WHERE run_id NOT IN (SELECT run_id FROM workflow_spans GROUP BY run_id ORDER BY MAX(started_at) DESC LIMIT 200)")
        con.commit()
    except Exception as e:   # monitoring only
        event(log, logging.WARNING, "workflow trace not saved", error=str(e))


def recent_runs(con: sqlite3.Connection, limit: int = 10) -> list[dict[str, Any]]:
    try:
        rows = con.execute("SELECT run_id, seq, node, started_at, duration_ms, status, detail FROM workflow_spans "
                           "WHERE run_id IN (SELECT run_id FROM workflow_spans GROUP BY run_id ORDER BY MAX(started_at) DESC LIMIT ?) "
                           "ORDER BY run_id, seq", (limit,)).fetchall()
    except sqlite3.OperationalError:   # no cycle has written a trace yet
        return []
    runs: dict[str, dict[str, Any]] = {}
    for run_id, _seq, node, started, ms, status, detail in rows:
        r = runs.setdefault(run_id, {"run_id": run_id, "started_at": started, "path": []})
        r["path"].append({"node": node, "status": status, "durationMs": ms, "detail": detail})
    return list(runs.values())


def _main(argv: list[str]) -> int:
    """Print the most recent cycles and the path each one took: python -m ai_agent.workflow [count]"""
    import json
    from .data_store import DB_PATH
    limit = int(argv[0]) if argv else 10
    con = sqlite3.connect(DB_PATH)
    try:
        print(json.dumps(recent_runs(con, limit), indent=2, default=str))
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(_main(sys.argv[1:]))
