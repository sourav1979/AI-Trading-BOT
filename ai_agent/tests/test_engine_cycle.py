"""One prediction cycle through the sequential workflow, with real models and a fixture (ATB_TEST_FIXTURE, a MockWorker JSON).

    set ATB_TEST_FIXTURE=<fixture.json>
    models\\.venv\\Scripts\\python -m unittest ai_agent.tests.test_engine_cycle -v

Skipped unless the fixture and trained models exist. Runs in an isolated cache directory, never the live one."""
from __future__ import annotations

import os
import sqlite3
import tempfile

_SCRATCH = tempfile.mkdtemp(prefix="atb-cycle-")
os.environ["ATB_CACHE_DIR"] = os.path.join(_SCRATCH, "cache")
os.environ["ATB_LOG_DIR"] = os.path.join(_SCRATCH, "logs")

import unittest
from pathlib import Path

from ai_agent import state
from ai_agent.config import ROOT, now_ist
from ai_agent.workflow import CYCLE_NODES, recent_runs

FIXTURE = os.environ.get("ATB_TEST_FIXTURE")


@unittest.skipUnless(FIXTURE and (ROOT / "models" / "trained_models" / "registry.json").exists(), "needs ATB_TEST_FIXTURE and trained models")
class EngineCycleTests(unittest.TestCase):
    def setUp(self):
        from ai_agent.prediction_agent import Engine
        from ai_agent.tests.mock_worker import MockWorker
        self.mw = MockWorker(FIXTURE)
        self.engine = Engine(self.mw)
        self.engine.load_models()
        state.update(model_restarts={})

    def tearDown(self):
        self.engine.store.close()

    def test_a_cycle_runs_every_stage_in_order_and_publishes_once(self):
        slot = now_ist().replace(second=0, microsecond=0)
        payload = self.engine.predict("MANUAL", slot)
        self.assertEqual(len([w for w in self.mw.writes if w[0] == "/api/predictor/predictions"]), 1)
        run = next(r for r in recent_runs(self.engine.store.con, limit=5) if r["path"][0]["node"] == "sync")
        self.assertEqual([p["node"] for p in run["path"]], CYCLE_NODES)
        self.assertTrue(all(p["status"] == "OK" for p in run["path"]))
        self.assertEqual(payload["trigger"], "MANUAL")

    def test_a_worker_outage_stops_at_sync_and_is_traced(self):
        from ai_agent.worker_client import WorkerError
        self.mw.fail = {"/api/predictor/data/daily"}
        with self.assertRaises(WorkerError):
            self.engine.predict("MANUAL", now_ist().replace(second=0, microsecond=0))
        run = recent_runs(self.engine.store.con, limit=1)[0]
        self.assertEqual(run["path"][0]["node"], "sync")
        self.assertEqual(run["path"][0]["status"], "ERROR")
        self.assertEqual(len(run["path"]), 1)   # nothing after sync ran


if __name__ == "__main__":
    unittest.main()
