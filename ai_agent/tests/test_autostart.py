"""Autostart rules: a crash or reboot restarts the system, a deliberate stop does not, and the off-hours startup cycle is named STARTUP.

    models\\.venv\\Scripts\\python -m unittest ai_agent.tests.test_autostart -v

Uses the isolated cache directory; nothing is spawned and no process is started."""
from __future__ import annotations

import os
import tempfile

_SCRATCH = tempfile.mkdtemp(prefix="atb-autostart-")
os.environ["ATB_CACHE_DIR"] = os.path.join(_SCRATCH, "cache")
os.environ["ATB_LOG_DIR"] = os.path.join(_SCRATCH, "logs")

import unittest
from datetime import datetime
from unittest import mock

from ai_agent import control
from ai_agent.config import IST


class StartupTriggerTests(unittest.TestCase):
    def test_off_hours_startup_uses_a_trigger_the_worker_accepts(self):
        from ai_agent.prediction_agent import Engine
        sunday = datetime(2026, 11, 1, 14, 3, tzinfo=IST)   # not a trading day
        self.assertEqual(Engine.startup_trigger(object(), sunday, set()), "STARTUP")

    def test_trading_hours_startup_keeps_its_session_name(self):
        from ai_agent.prediction_agent import Engine
        monday = datetime(2026, 11, 2, 9, 30, tzinfo=IST)
        self.assertEqual(Engine.startup_trigger(object(), monday, set()), "MARKET_OPEN")

    def test_reloading_same_artifact_keeps_accuracy_drop(self):
        from ai_agent import state
        from ai_agent.prediction_agent import Engine

        state.set_model_health("xgboost_intraday", "ACCURACY_DROP", "live accuracy deteriorated", version="current")
        engine = object.__new__(Engine)
        engine.models = {}
        meta = {"version": "current", "trained_at": "2026-11-01T10:00:00+05:30"}
        with mock.patch("ai_agent.prediction_agent.registry.load_production", return_value=(object(), meta)):
            engine.load_models()
        self.assertEqual(state.read()["models"]["xgboost_intraday"]["status"], "ACCURACY_DROP")

    def test_reloading_artifact_keeps_validation_quarantine(self):
        from ai_agent import state
        from ai_agent.prediction_agent import Engine

        state.set_model_health("xgboost_intraday", "VALIDATING", "new artifact awaiting live validation", version="current")
        engine = object.__new__(Engine)
        engine.models = {}
        meta = {"version": "current", "trained_at": "2026-11-04T20:00:00+05:30"}
        with mock.patch("ai_agent.prediction_agent.registry.load_production", return_value=(object(), meta)):
            engine.load_models()
        self.assertEqual(state.read()["models"]["xgboost_intraday"]["status"], "VALIDATING")

    def test_successful_startup_retires_only_prior_resolved_errors(self):
        from ai_agent import state

        old = "2026-11-01T14:10:00+05:30"
        started = "2026-11-04T22:00:00+05:30"
        later = "2026-11-04T22:01:00+05:30"
        state.update(recent_errors=[
            {"at": old, "source": "startup", "error": '/api/predictor/predictions HTTP 400: {"error":"bad trigger"}'},
            {"at": old, "source": "engine", "error": "[WinError 32] file busy"},
            {"at": old, "source": "sync", "error": "other failure"},
            {"at": later, "source": "startup", "error": '/api/predictor/predictions HTTP 400: {"error":"bad trigger"}'},
        ])
        state.resolve_startup_errors(started)
        self.assertEqual([e["source"] for e in state.read()["recent_errors"]], ["sync", "startup"])

    def test_retraining_marks_engine_busy_and_restores_running_on_failure(self):
        from ai_agent import state
        from ai_agent.prediction_agent import Engine

        engine = object.__new__(Engine)
        engine.store = mock.Mock()
        engine.client = mock.Mock()
        with mock.patch("ai_agent.prediction_agent.train_all", side_effect=lambda *_: self.assertEqual(state.read()["engine_status"], "TRAINING")), \
                mock.patch.object(engine, "load_models"):
            engine.retrain()
        self.assertEqual(state.read()["engine_status"], "RUNNING")
        with mock.patch.object(engine.store, "sync", side_effect=RuntimeError("sync failed")):
            with self.assertRaises(RuntimeError):
                engine.retrain()
        self.assertEqual(state.read()["engine_status"], "RUNNING")


class EnsureTests(unittest.TestCase):
    def setUp(self):
        control.RUN_DIR.mkdir(parents=True, exist_ok=True)
        control.USER_STOP_FLAG.unlink(missing_ok=True)

    def tearDown(self):
        control.USER_STOP_FLAG.unlink(missing_ok=True)

    def test_starts_a_crashed_system_that_was_not_stopped_on_purpose(self):
        with mock.patch.object(control, "verified_process", return_value=None), mock.patch.object(control, "start", return_value=0) as start:
            self.assertEqual(control.ensure(), 0)
        start.assert_called_once()

    def test_leaves_a_deliberately_stopped_system_stopped(self):
        control.USER_STOP_FLAG.write_text("2026-11-01T14:02:52+05:30", encoding="utf-8")
        with mock.patch.object(control, "verified_process", return_value=None), mock.patch.object(control, "start") as start:
            control.ensure()
        start.assert_not_called()

    def test_does_nothing_when_engine_and_monitor_are_running(self):
        with mock.patch.object(control, "verified_process", return_value=mock.Mock(pid=1)), mock.patch.object(control, "start") as start:
            control.ensure()
        start.assert_not_called()

    def test_stop_records_the_deliberate_stop_even_when_nothing_is_running(self):
        with mock.patch.object(control, "verified_process", return_value=None):
            control.stop()
        self.assertTrue(control.USER_STOP_FLAG.exists())

    def test_start_clears_the_deliberate_stop(self):
        control.USER_STOP_FLAG.write_text("x", encoding="utf-8")
        running = mock.Mock(pid=1)
        with mock.patch.object(control, "verified_process", return_value=running):
            control.start()   # already running: returns before anything else, so the marker is kept
        self.assertTrue(control.USER_STOP_FLAG.exists())   # a no-op start must not clear it
        with mock.patch.object(control, "verified_process", return_value=None), mock.patch.object(control, "spawn", return_value=1), \
                mock.patch.object(control, "status", return_value=0), mock.patch.object(control.time, "sleep"), \
                mock.patch.object(control.state, "read", return_value={"engine_status": "RUNNING", "startup": {"first_prediction": "OK"}}):
            control.start()
        self.assertFalse(control.USER_STOP_FLAG.exists())


if __name__ == "__main__":
    unittest.main()
