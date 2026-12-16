import json
import os
import tempfile
import unittest
from pathlib import Path

_SCRATCH = tempfile.mkdtemp(prefix="atb-learning-test-")
os.environ["ATB_CACHE_DIR"] = str(Path(_SCRATCH) / "cache")
os.environ["ATB_LOG_DIR"] = str(Path(_SCRATCH) / "logs")

from ai_agent.learning_access import LearningAccess
from ai_agent.worker_client import READ_PATHS


class FakeWorker:
    def __init__(self):
        self.calls = []
        self.fail = False

    def post(self, path, payload):
        self.calls.append((path, payload))
        if self.fail:
            raise RuntimeError("research unavailable")
        operation = path.rsplit("/", 1)[-1]
        if operation == "catalog":
            return {"datasets": ["rag_documents", "model_metrics", "paper_trades"]}
        if operation == "knowledge":
            notes = [{"id": f"knowledge:v-{i}", "text": f"Summary {i}"} for i in range(120)]
            start, size = payload["offset"], payload["limit"]
            return {"rows": notes[start:start + size], "nextOffset": start + size if start + size < len(notes) else None}
        return {"mode": "READ_ONLY_REFERENCE"}


class LearningAccessTests(unittest.TestCase):
    def test_complete_cache_and_on_demand_access(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = FakeWorker()
            reader = LearningAccess(worker, Path(directory) / "learning.json")
            provenance = reader.refresh()
            self.assertEqual(provenance["varsity_notes"], 120)
            self.assertFalse(provenance["stale"])
            self.assertEqual(len(reader.knowledge()), 120)
            self.assertEqual(len(json.loads(reader.path.read_text())["knowledge"]), 120)
            calls = len(worker.calls)
            reader.refresh()
            self.assertEqual(len(worker.calls), calls)
            reader.read("paper_trades", 50, 20)
            reader.search("gamma")
            self.assertEqual(worker.calls[-2][1], {"dataset": "paper_trades", "offset": 50, "limit": 20})

    def test_failed_refresh_preserves_previous_complete_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = FakeWorker()
            reader = LearningAccess(worker, Path(directory) / "learning.json")
            reader.refresh()
            previous = reader.path.read_text()
            worker.fail = True
            with self.assertRaises(RuntimeError):
                reader.refresh(force=True)
            self.assertEqual(reader.path.read_text(), previous)
            self.assertEqual(reader.provenance()["varsity_notes"], 120)
            self.assertEqual(reader.provenance()["error"], "research unavailable")

    def test_research_endpoints_are_read_only_client_operations(self):
        for operation in ("catalog", "read", "knowledge", "context", "search"):
            self.assertIn(f"/api/predictor/learning/{operation}", READ_PATHS)

    def test_training_artifacts_record_reference_provenance(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from ai_agent.training import _save_candidate
        learning = SimpleNamespace(provenance=lambda: {"varsity_notes": 120, "available": True})
        meta = {"features": ["return_1d"], "walkforward": {}}
        with patch("ai_agent.training.registry.save_candidate") as save:
            _save_candidate(SimpleNamespace(learning=learning), "garch", "candidate", {}, meta)
        self.assertEqual(meta["learningAccess"]["varsity_notes"], 120)
        self.assertEqual(meta["features"], ["return_1d"])
        save.assert_called_once()

    def test_local_monitor_has_the_same_research_reader(self):
        from ai_agent.health_monitor import Monitor
        worker = FakeWorker()
        monitor = Monitor(worker)
        self.assertIs(monitor.learning.client, worker)
        self.assertIsInstance(monitor.learning, LearningAccess)


if __name__ == "__main__":
    unittest.main()
