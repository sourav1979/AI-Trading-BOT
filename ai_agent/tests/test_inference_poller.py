"""The laptop poller (ai_agent/inference_poller.py): one job in, one answer out, matching the direct model run.
Run: python -m unittest ai_agent.tests.test_inference_poller"""
import json
import math
import unittest
from datetime import datetime

import numpy as np
import pandas as pd

from ai_agent.inference_job import encode_inputs
from ai_agent.inference_poller import poll_once, to_jsonable


class FakeWorker:
    """Hands out queued jobs and records every answer, like the Worker's claim and result routes."""
    def __init__(self, jobs):
        self.jobs = list(jobs)
        self.answers = []

    def post(self, path, payload=None):
        if path.endswith("/infer/claim"):
            return {"job": self.jobs.pop(0) if self.jobs else None}
        if path.endswith("/infer/result"):
            self.answers.append(json.loads(json.dumps(payload, allow_nan=False)))   # strict JSON, as the Worker receives it
            return {"ok": True}
        raise AssertionError(path)


def _mctx():
    rng = np.random.default_rng(7)
    idx = pd.bdate_range("2021-01-01", periods=900)
    close = pd.Series(22000 * np.exp(np.cumsum(rng.normal(0, 0.01, len(idx)))), index=idx)
    return {"X": pd.DataFrame({"ret_1": [0.0]}, index=idx[-1:]), "close": close, "spot": float(close.iloc[-1]),
            "as_of": idx[-1].date().isoformat(), "intraday": {"unavailable": "market closed"}}


class PollerJobs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from ai_agent.prediction_agent import Engine
        cls.engine = Engine(FakeWorker([]))
        cls.engine.load_models()

    def test_a_job_is_answered_with_the_same_output_as_a_direct_run(self):
        mctx = _mctx()
        direct = self.engine._infer("monte_carlo", mctx)
        job = {"id": "job_1", "cycleId": "cyc_1", "model": "monte_carlo", "input": json.loads(json.dumps(encode_inputs(mctx), allow_nan=False))}
        worker = FakeWorker([job])
        self.assertTrue(poll_once(worker, self.engine))
        self.assertEqual(len(worker.answers), 1)
        answer = worker.answers[0]
        self.assertEqual(answer["jobId"], "job_1")
        self.assertNotIn("error", answer)
        self.assertEqual(answer["result"]["result"]["horizons"], json.loads(json.dumps(to_jsonable(direct["result"]["horizons"]))))

    def test_a_model_that_is_not_loaded_is_reported_as_an_error(self):
        job = {"id": "job_2", "model": "no_such_model", "input": json.loads(json.dumps(encode_inputs(_mctx()), allow_nan=False))}
        worker = FakeWorker([job])
        poll_once(worker, self.engine)
        self.assertIn("error", worker.answers[0])
        self.assertIn("not loaded", worker.answers[0]["error"])

    def test_an_empty_queue_does_nothing(self):
        worker = FakeWorker([])
        self.assertFalse(poll_once(worker, self.engine))
        self.assertEqual(worker.answers, [])


class JsonForm(unittest.TestCase):
    def test_nan_and_infinity_become_null_and_numpy_values_become_plain_numbers(self):
        out = to_jsonable({"a": math.nan, "b": np.float64(1.5), "c": [np.inf, np.int64(3)], "d": {1: "x"}})
        self.assertEqual(out, {"a": None, "b": 1.5, "c": [None, 3], "d": {"1": "x"}})


if __name__ == "__main__":
    unittest.main()
