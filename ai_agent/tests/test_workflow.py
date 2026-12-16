"""LangGraph cycle runner: stage order, error propagation with a trace, trace failures never breaking a cycle, and the trace reader.

    models\\.venv\\Scripts\\python -m unittest ai_agent.tests.test_workflow -v

Uses an in-memory SQLite database and stub stages; no market data, Worker calls or model files are needed."""
from __future__ import annotations

import sqlite3
import unittest
from datetime import datetime

from ai_agent.workflow import CYCLE_NODES, Cycle, build_graph, recent_runs, run_cycle


def _cycle(run_id: str = "run-1") -> Cycle:
    return Cycle(run_id=run_id, trigger="MANUAL", slot=datetime(2026, 11, 1, 10, 0), t0=0.0)


def _stub_nodes(log: list[str], fail_at: str | None = None) -> dict:
    def make(name):
        def fn(ctx: Cycle) -> None:
            log.append(name)
            ctx.v.setdefault("seen", []).append(name)
            if name == fail_at:
                raise RuntimeError(f"{name} failed")
        return fn
    return {n: make(n) for n in CYCLE_NODES}


class CycleGraphTests(unittest.TestCase):
    def test_stages_run_in_declared_order_and_are_traced(self):
        log: list[str] = []
        con = sqlite3.connect(":memory:")
        ctx = _cycle()
        out = run_cycle(build_graph(_stub_nodes(log)), ctx, con)
        self.assertEqual(log, CYCLE_NODES)
        self.assertEqual(out["seen"], CYCLE_NODES)
        self.assertEqual([s.node for s in ctx.spans], CYCLE_NODES)
        self.assertTrue(all(s.status == "OK" for s in ctx.spans))

    def test_a_failing_stage_stops_the_cycle_and_is_traced_as_error(self):
        log: list[str] = []
        con = sqlite3.connect(":memory:")
        ctx = _cycle()
        with self.assertRaisesRegex(RuntimeError, "models failed"):
            run_cycle(build_graph(_stub_nodes(log, fail_at="models")), ctx, con)
        self.assertEqual(log, ["sync", "prepare", "models"])          # nothing after the failed stage ran
        self.assertEqual([(s.node, s.status) for s in ctx.spans], [("sync", "OK"), ("prepare", "OK"), ("models", "ERROR")])
        rows = con.execute("SELECT node, status FROM workflow_spans WHERE run_id = 'run-1' ORDER BY seq").fetchall()
        self.assertEqual(rows, [("sync", "OK"), ("prepare", "OK"), ("models", "ERROR")])

    def test_a_missing_stage_is_refused_when_the_graph_is_built(self):
        nodes = _stub_nodes([])
        del nodes["store"]
        with self.assertRaisesRegex(ValueError, "store"):
            build_graph(nodes)

    def test_a_failing_trace_write_does_not_change_the_outcome(self):
        log: list[str] = []
        con = sqlite3.connect(":memory:")
        con.close()   # every trace write now fails
        out = run_cycle(build_graph(_stub_nodes(log)), _cycle(), con)
        self.assertEqual(out["seen"], CYCLE_NODES)

    def test_recent_runs_returns_each_cycles_path(self):
        con = sqlite3.connect(":memory:")
        for rid in ("run-a", "run-b"):
            run_cycle(build_graph(_stub_nodes([])), _cycle(rid), con)
        runs = recent_runs(con, limit=5)
        self.assertEqual({r["run_id"] for r in runs}, {"run-a", "run-b"})
        for r in runs:
            self.assertEqual([p["node"] for p in r["path"]], CYCLE_NODES)

    def test_the_reader_handles_a_database_without_traces(self):
        self.assertEqual(recent_runs(sqlite3.connect(":memory:"), 5), [])


if __name__ == "__main__":
    unittest.main()
