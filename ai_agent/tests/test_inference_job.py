"""Round trip of one cycle's model inputs through JSON (ai_agent/inference_job.py). Run: python -m unittest ai_agent.tests.test_inference_job"""
import json
import math
import unittest

import pandas as pd

from ai_agent.inference_job import decode_inputs, encode_inputs


def _mctx(intraday):
    idx = pd.date_range("2026-10-28", periods=3, freq="D")
    X = pd.DataFrame({"ret1": [0.1, math.nan, -0.333333333333], "vix": [14.2, 15.1, 16.0]}, index=idx)
    close = pd.Series([22000.5, 22110.25, 21987.125], index=idx)
    return {"X": X, "close": close, "spot": 21990.0, "as_of": "2026-10-30", "intraday": intraday}


def _mctx_nan_last():
    m = _mctx({"unavailable": "x"})
    m["X"].iloc[-1, m["X"].columns.get_loc("ret1")] = math.nan
    return m


class InferenceJobRoundTrip(unittest.TestCase):
    def test_features_close_and_scalars_survive_json_exactly(self):
        idx = pd.date_range("2026-10-28 09:30", periods=2, freq="min")
        live = {"X": pd.DataFrame({"ret1": [0.25, -0.1234567890123]}, index=idx), "p": 0.0031, "minutes_left": 201.5, "t": "11:00"}
        payload = json.loads(json.dumps(encode_inputs(_mctx(live))))
        back = decode_inputs(payload)
        self.assertEqual(back["X"].iloc[-1]["vix"], 16.0)
        self.assertEqual(back["X"].iloc[-1]["ret1"], -0.333333333333)
        nan_last = decode_inputs(json.loads(json.dumps(encode_inputs(_mctx_nan_last()))))
        self.assertTrue(math.isnan(nan_last["X"].iloc[-1]["ret1"]))       # NaN goes out as null and comes back as NaN
        self.assertEqual(list(back["close"].values), [22000.5, 22110.25, 21987.125])
        self.assertEqual(back["as_of"], "2026-10-30")
        self.assertEqual(back["spot"], 21990.0)
        self.assertEqual(back["intraday"]["X"].iloc[-1]["ret1"], -0.1234567890123)
        self.assertEqual((back["intraday"]["p"], back["intraday"]["minutes_left"], back["intraday"]["t"]), (0.0031, 201.5, "11:00"))

    def test_latest_row_index_and_column_order_are_kept(self):
        payload = json.loads(json.dumps(encode_inputs(_mctx({"unavailable": "market closed"}))))
        back = decode_inputs(payload)
        self.assertEqual(list(back["X"].columns), ["ret1", "vix"])
        self.assertEqual(back["X"].index[-1], pd.Timestamp("2026-10-30"))

    def test_unavailable_intraday_is_kept_as_unavailable(self):
        payload = json.loads(json.dumps(encode_inputs(_mctx({"unavailable": "market closed"}))))
        self.assertEqual(decode_inputs(payload)["intraday"], {"unavailable": "market closed"})


if __name__ == "__main__":
    unittest.main()
