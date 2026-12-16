"""Per-model shadow votes in the published payload (orchestration step 2). Run: python -m unittest ai_agent.tests.test_model_votes"""
import unittest

from ai_agent.prediction_agent import _model_votes


class ModelVotes(unittest.TestCase):
    def test_directional_models_contribute_one_row_per_horizon(self):
        outputs = {
            "xgboost": {"ok": True, "result": {1: {"bullish": 0.5, "bearish": 0.3, "sideways": 0.2}, 2: {"bullish": 0.4, "bearish": 0.4, "sideways": 0.2}}},
            "xgboost_intraday": {"ok": True, "result": {0: {"bullish": 0.1, "bearish": 0.7, "sideways": 0.2}}},
        }
        votes = _model_votes(outputs)
        self.assertEqual(len(votes), 3)
        self.assertIn({"model": "xgboost_intraday", "horizon": 0, "bullish": 0.1, "bearish": 0.7, "sideways": 0.2}, votes)

    def test_failed_unavailable_and_non_directional_models_are_left_out(self):
        outputs = {
            "xgboost": {"ok": False, "result": {1: {"bullish": 0.5, "bearish": 0.3, "sideways": 0.2}}},
            "lightgbm_intraday": {"ok": True, "result": None, "note": "market closed"},
            "garch": {"ok": True, "result": {1: {"range95": [1, 2]}}},
        }
        self.assertEqual(_model_votes(outputs), [])


if __name__ == "__main__":
    unittest.main()
