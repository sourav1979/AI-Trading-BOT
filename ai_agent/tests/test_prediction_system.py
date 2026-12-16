"""Safety, failure and staleness tests with mocked market data and API responses (no real broker or Worker calls).

    models\\.venv\\Scripts\\python -m unittest ai_agent.tests.test_prediction_system -v

Engine tests need trained models (models/trained_models) and a fixture: set ATB_TEST_FIXTURE to a JSON file in the
MockWorker format; they are skipped otherwise."""
from __future__ import annotations

import json
import os
import re
import tempfile
import unittest

# Isolate from the live engine BEFORE importing ai_agent: separate state, run flags, cache and logs.
_SCRATCH = tempfile.mkdtemp(prefix="atb-test-")
os.environ["ATB_CACHE_DIR"] = os.path.join(_SCRATCH, "cache")
os.environ["ATB_LOG_DIR"] = os.path.join(_SCRATCH, "logs")
from datetime import datetime
from pathlib import Path

from ai_agent import state
from ai_agent.config import HORIZONS, IST, ROOT
from ai_agent.data_store import freshness
from ai_agent.model_validator import InvalidOutput, validate_probs, validate_range
from ai_agent.prediction_combiner import combine
from ai_agent.worker_client import WorkerClient, WorkerError
from ai_agent.config import WorkerSettings

FIXTURE = os.environ.get("ATB_TEST_FIXTURE")


def _out(name, probs=None, beats=False, gain=0.01, ok=True):
    meta = {"walkforward": {str(h): {"beats_baseline": beats, "skill_test": {"mean_gain": gain}, "skill_vs_baseline": 0.01, "vol_rmse": 1.0} for h in HORIZONS}}
    res = {h: probs or {"bearish": 0.3, "sideways": 0.2, "bullish": 0.5} for h in HORIZONS}
    return {"ok": ok, "health": "HEALTHY" if ok else "UNHEALTHY", "version": f"{name}-t", "meta": meta, "result": res, "error": None if ok else "boom"}


FRESH = {"missing": ["global_markets"], "inputs": {}}


class SafetyTests(unittest.TestCase):
    def test_client_refuses_any_non_predictor_endpoint(self):
        c = WorkerClient(WorkerSettings("https://example.invalid", "x", "t"))
        for path in ("/api/ingest/broker-session", "/api/gateway/jobs", "/api/analysis/tickets/1/paper", "/api/brokers", "/api/analysis/trades/1/close", "/api/predictor/../ingest/rows/x"):
            with self.assertRaises(WorkerError, msg=path):
                c.post(path, {})

    def test_no_broker_or_order_code_in_prediction_system(self):
        bad = re.compile(r"(INGEST_HMAC_SECRET|broker-session|/api/gateway|/api/ingest|placeOrder|place_order|modify_order|cancel_order|/paper\b|openPaperTrade|smartapi|kiteconnect|angel)", re.I)
        offenders = []
        for folder in ("ai_agent", "models"):
            for f in (ROOT / folder).rglob("*.py"):
                if ".venv" in f.parts or f.name == Path(__file__).name:
                    continue
                for i, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                    if bad.search(line):
                        offenders.append(f"{f.relative_to(ROOT)}:{i}: {line.strip()[:100]}")
        self.assertEqual(offenders, [], "\n".join(offenders))

    def test_config_env_holds_no_vps_secret(self):
        """The laptop must not hold the VPS ingest secret (it unlocks broker credentials). Never prints file contents."""
        env, dev_vars = ROOT / "config" / ".env", ROOT / "worker" / ".dev.vars"
        if not (env.exists() and dev_vars.exists()):
            self.skipTest("config/.env or worker/.dev.vars not present")
        ingest = next((l.split("=", 1)[1].strip() for l in dev_vars.read_text(encoding="utf-8").splitlines() if l.startswith("INGEST_HMAC_SECRET=")), "")
        leaked = bool(ingest) and ingest in env.read_text(encoding="utf-8")
        self.assertFalse(leaked, "config/.env contains the VPS INGEST_HMAC_SECRET value")


class ValidatorTests(unittest.TestCase):
    def test_invalid_probabilities_rejected(self):
        for p in ({"bearish": 0.9, "sideways": 0.9, "bullish": 0.9}, {"bearish": float("nan"), "sideways": 0.5, "bullish": 0.5}, {"up": 1.0}):
            with self.assertRaises(InvalidOutput):
                validate_probs(p, "t")

    def test_range_must_bracket_spot(self):
        with self.assertRaises(InvalidOutput):
            validate_range(25000, 26000, 27000, "t")
        validate_range(25000, 24000, 26000, "t")


class CombinerTests(unittest.TestCase):
    def test_all_ten_daily_horizons_have_forecast_slots(self):
        r = combine({"xgboost": _out("xgboost", beats=True)}, FRESH, 25000)
        self.assertEqual(set(r["horizons"]), {str(h) for h in HORIZONS} | {"0"})
        for h in HORIZONS:
            self.assertTrue(r["horizons"][str(h)]["reliable"])

    def test_legacy_five_horizon_artifact_does_not_invent_missing_forecasts(self):
        old = _out("xgboost", beats=True)
        old["result"] = {h: v for h, v in old["result"].items() if h in (1, 2, 3, 5, 10)}
        r = combine({"xgboost": old}, FRESH, 25000)
        self.assertEqual(r["horizons"]["4"]["outlook"], "NO_RELIABLE_PREDICTION")
        self.assertEqual(r["horizons"]["4"]["model_probabilities"], {})

    def test_invalid_skill_does_not_poison_healthy_model(self):
        for gain in (float("inf"), float("nan"), "0.02", -0.01):
            with self.subTest(gain=gain):
                result = combine({"xgboost": _out("xgboost", beats=True, gain=gain),
                                  "lightgbm": _out("lightgbm", beats=True)}, FRESH, 25000)
                self.assertEqual(result["horizons"]["5"]["weights"], {"lightgbm": 1.0})

    def test_no_validated_model_means_no_reliable_prediction(self):
        r = combine({"xgboost": _out("xgboost"), "lightgbm": _out("lightgbm")}, FRESH, 25000)
        self.assertEqual(r["outlook"], "NO_RELIABLE_PREDICTION")
        self.assertTrue(all(not h["reliable"] for h in r["horizons"].values()))
        self.assertNotIn("probabilities", r["horizons"]["5"])   # nothing invented

    def test_validated_models_combine_and_sum_to_one(self):
        r = combine({"xgboost": _out("xgboost", beats=True, gain=0.02), "lightgbm": _out("lightgbm", {"bearish": 0.5, "sideways": 0.2, "bullish": 0.3}, beats=True, gain=0.01)}, FRESH, 25000)
        p = r["horizons"]["5"]["probabilities"]
        self.assertAlmostEqual(sum(p.values()), 1, places=3)
        self.assertEqual(r["horizons"]["5"]["agreement"], "DISAGREE")
        self.assertAlmostEqual(r["horizons"]["5"]["weights"]["xgboost"], 2 / 3, places=2)

    def test_failed_model_is_excluded_and_listed(self):
        r = combine({"xgboost": _out("xgboost", beats=True), "lightgbm": _out("lightgbm", {"bearish": 1.0, "sideways": 0.0, "bullish": 0.0}, beats=True, ok=False)}, FRESH, 25000)
        self.assertEqual(r["missing_models"], ["lightgbm"])
        self.assertEqual(r["horizons"]["5"]["probabilities"]["bullish"], 0.5)   # unaffected by the failed model's output
        self.assertEqual(r["status"], "DEGRADED")

    def test_quarantined_model_is_excluded_even_when_shadow_inference_succeeds(self):
        from ai_agent.prediction_agent import _model_votes

        for health in ("ACCURACY_DROP", "VALIDATING"):
            flagged = {**_out("xgboost", beats=True), "health": health}
            r = combine({"xgboost": flagged, "lightgbm": _out("lightgbm", beats=True)}, FRESH, 25000)
            self.assertEqual(r["missing_models"], ["xgboost"])
            self.assertEqual(r["horizons"]["5"]["weights"], {"lightgbm": 1.0})
            self.assertNotIn("xgboost", r["horizons"]["5"]["model_probabilities"])
            self.assertNotIn("xgboost", [v["model"] for v in _model_votes({"xgboost": flagged})])

    def test_today_explains_closed_market_when_models_are_validating(self):
        intr = {"ok": True, "health": "VALIDATING", "result": None, "note": "market closed"}
        r = combine({"xgboost_intraday": intr}, FRESH, 25000)
        self.assertEqual(r["horizons"]["0"]["reason"], "market closed")

    def test_stale_daily_data_blocks_direction(self):
        r = combine({"xgboost": _out("xgboost", beats=True)}, {"missing": ["nifty_daily"], "inputs": {}}, 25000)
        self.assertEqual(r["outlook"], "NO_RELIABLE_PREDICTION")
        self.assertIn("stale", r["horizons"]["5"]["reason"])


class FreshnessTests(unittest.TestCase):
    def test_stale_daily_and_live_detected(self):
        now = datetime(2026, 10, 14, 11, 0, tzinfo=IST)   # Wednesday, market open
        f = freshness({"niftyDaily": "2026-10-09", "vixDaily": "2026-10-13", "chainEod": "2026-10-13",
                       "nifty1m": {"ts": "2026-10-14T10:20:00+05:30", "close": 25000}, "holidays": []}, now)
        self.assertIn("nifty_daily", f["missing"])          # 2 sessions behind
        self.assertNotIn("vix_daily", f["missing"])
        self.assertIn("nifty_live", f["missing"])           # 40 min old during market hours

    def test_weekend_is_not_stale(self):
        now = datetime(2026, 10, 11, 12, 0, tzinfo=IST)     # Sunday
        f = freshness({"niftyDaily": "2026-10-09", "vixDaily": "2026-10-09", "chainEod": "2026-10-09", "nifty1m": None, "holidays": []}, now)
        self.assertEqual([m for m in f["missing"] if m != "global_markets"], [])

    def test_global_markets_freshness(self):
        now = datetime(2026, 10, 12, 16, 15, tzinfo=IST)    # Monday 10:45 UTC
        q = lambda ts: {"niftyDaily": "2026-10-09", "vixDaily": "2026-10-09", "chainEod": "2026-10-09", "holidays": [],
                        "globalQuotes": [{"instrument": "WTI", "ts": ts}, {"instrument": "SPX", "ts": "2026-10-11T09:15:00.000Z"}]}
        self.assertTrue(freshness(q("2026-10-12T10:30:00.000Z"), now)["inputs"]["global_markets"]["ok"])   # 15 min old
        self.assertIn("global_markets", freshness(q("2026-10-12T08:30:00.000Z"), now)["missing"])          # 2 h without any update
        self.assertTrue(freshness(q("2026-10-09T20:00:00.000Z"), datetime(2026, 10, 11, 12, 0, tzinfo=IST))["inputs"]["global_markets"]["ok"])   # weekend


def _intraday_fixture(days=30, seed=3):
    """Synthetic daily history plus full 1-minute sessions for the last `days` weekdays."""
    import numpy as np
    import pandas as pd
    rng = np.random.default_rng(seed)
    idx = pd.bdate_range("2025-01-01", periods=120 + days)
    close = 24000 * np.exp(np.cumsum(rng.normal(0, 0.009, len(idx))))
    nifty = pd.DataFrame({"open": close, "high": close * 1.004, "low": close * 0.996, "close": close}, index=idx)
    vix = pd.DataFrame({"close": 13 + rng.normal(0, 0.5, len(idx))}, index=idx)
    rows = []
    for i, d in enumerate(idx[-days:]):
        prev = close[len(idx) - days + i - 1]
        path = prev * np.exp(np.cumsum(rng.normal(0, 0.0004, 375)))
        for j, p in enumerate(path):
            rows.append({"day": d.strftime("%Y-%m-%d"), "m": 555 + j, "open": p, "high": p * 1.0002, "low": p * 0.9998, "close": p})
        nifty.loc[d, ["open", "close"]] = [path[0], path[-1]]
    return pd.DataFrame(rows), nifty, vix


class IntradayTests(unittest.TestCase):
    def test_features_use_only_bars_before_the_decision_time(self):
        from ai_agent import intraday
        bars, nifty, vix = _intraday_fixture()
        X, y, info = intraday.dataset(bars, nifty, vix)
        self.assertGreater(len(X), 0)
        self.assertEqual(sorted(info["t"].unique())[0], 9 * 60 + 30)
        day = info["day"].iloc[-1]
        before = X[(info["day"] == day).to_numpy()].reset_index(drop=True)
        later = bars.copy()
        sel = (later["day"] == day) & (later["m"] >= 11 * 60)
        later.loc[sel, ["open", "high", "low", "close"]] *= 1.05   # change the future after 11:00
        X2, _, info2 = intraday.dataset(later, nifty, vix)
        after = X2[(info2["day"] == day).to_numpy()].reset_index(drop=True)
        upto = (info[info["day"] == day]["t"] <= 11 * 60).to_numpy()
        self.assertTrue(before[upto].equals(after[upto]), "features at or before 11:00 changed when later bars changed")
        self.assertFalse(before[~upto].equals(after[~upto]))   # and later decision times do see the change

    def test_label_follows_close_versus_price_with_shrinking_band(self):
        from ai_agent.intraday import label
        self.assertEqual(label(24100, 24000, 0.01, 10 * 60), 2)    # +0.41% vs band 0.25%·√(330/375) ≈ 0.23%
        self.assertEqual(label(24010, 24000, 0.01, 10 * 60), 1)
        self.assertEqual(label(23900, 24000, 0.01, 10 * 60), 0)
        self.assertEqual(label(24010, 24000, 0.01, 15 * 60 + 25), 2)   # 5 min left: band ≈ 0.029%, +0.042% is bullish

    def test_live_row_outside_session_is_unavailable(self):
        from ai_agent import intraday
        bars, nifty, vix = _intraday_fixture()
        self.assertIn("unavailable", intraday.live_row(bars, nifty, vix, datetime(2026, 10, 14, 9, 20, tzinfo=IST)))

    def test_combiner_adds_today_horizon_without_degrading_headline(self):
        probs = {"bearish": 0.2, "sideways": 0.3, "bullish": 0.5}
        intr = {"ok": True, "health": "HEALTHY", "version": "x", "result": {0: probs}, "anchor": 25000.0, "minutes_left": 120,
                "meta": {"walkforward": {"0": {"beats_baseline": True, "skill_test": {"mean_gain": 0.01}, "skill_vs_baseline": 0.02}}}}
        daily = {"xgboost": _out("xgboost", beats=True), "lightgbm": _out("lightgbm", beats=True)}
        r = combine({**daily, "xgboost_intraday": intr, "lightgbm_intraday": {"ok": False, "health": "NOT_TRAINED", "error": "x"}}, FRESH, 25000)
        self.assertEqual(r["horizons"]["0"]["outlook"], "BULLISH")
        self.assertEqual(r["horizons"]["0"]["model_probabilities"], {"xgboost": probs})
        self.assertEqual(r["primary_horizon"], 1)                    # the headline stays the next trading day
        self.assertIn("lightgbm_intraday", r["missing_models"])      # listed …
        self.assertEqual(r["status"], "OK")                          # … but does not degrade the daily forecast
        closed = combine({"xgboost": _out("xgboost"), "xgboost_intraday": {**intr, "result": None, "note": "market closed"}}, FRESH, 25000)
        self.assertEqual(closed["horizons"]["0"]["reason"], "market closed")


@unittest.skipUnless(FIXTURE and (ROOT / "models" / "trained_models" / "registry.json").exists(), "needs ATB_TEST_FIXTURE and trained models")
class EngineFailureTests(unittest.TestCase):
    def setUp(self):
        from ai_agent.prediction_agent import FAULT_FILE, Engine
        from ai_agent.tests.mock_worker import MockWorker
        self.FAULT_FILE = FAULT_FILE
        self.mw = MockWorker(FIXTURE)
        self.engine = Engine(self.mw)
        self.engine.load_models()
        state.update(model_restarts={})

    def tearDown(self):
        self.FAULT_FILE.unlink(missing_ok=True)
        self.engine.store.close()

    def _predict(self):
        from ai_agent.config import now_ist
        return self.engine.predict("MANUAL", now_ist().replace(second=0, microsecond=0))

    def test_invalid_output_is_detected_and_excluded(self):
        self.FAULT_FILE.write_text(json.dumps({"model": "lightgbm", "mode": "invalid"}), encoding="utf-8")
        p = self._predict()
        self.assertFalse(p["models"]["lightgbm"]["ok"])
        self.assertEqual(p["models"]["lightgbm"]["health"], "INVALID_OUTPUT")
        self.assertIn("lightgbm", p["data"]["missingModels"])
        self.assertNotIn("lightgbm", p["horizons"]["5"]["model_probabilities"])
        self.assertEqual(state.read()["models"]["lightgbm"]["status"], "INVALID_OUTPUT")
        self.assertIn("lightgbm", json.dumps(state.read()["recent_errors"][:3]))

    def test_crashing_model_gets_limited_restarts(self):
        self.FAULT_FILE.write_text(json.dumps({"model": "garch", "mode": "error"}), encoding="utf-8")
        for _ in range(5):
            p = self._predict()
        self.assertFalse(p["models"]["garch"]["ok"])
        self.assertEqual(p["models"]["garch"]["health"], "UNHEALTHY")
        self.assertLessEqual(len(state.read()["model_restarts"]["garch"]), 3)   # no infinite restart loop
        self.assertTrue(p["models"]["egarch"]["ok"])                             # other models keep working
        self.assertIn("expected_range", p["horizons"]["5"])                      # EGARCH takes over the range

    def test_worker_outage_is_reported_not_hidden(self):
        self.mw.fail = {"/api/predictor/data/daily"}
        with self.assertRaises(WorkerError):
            self._predict()
        self.assertFalse(state.read()["worker_ok"])

    def test_prediction_written_once_per_slot(self):
        p = self._predict()
        writes = [w for w in self.mw.writes if w[0] == "/api/predictor/predictions"]
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0][1]["id"], p["id"])
        self.assertGreater(datetime.fromisoformat(p["valid_until"]), datetime.fromisoformat(p["created_at"]))


if __name__ == "__main__":
    unittest.main()


class NewsTests(unittest.TestCase):
    def test_lexicon_polarity_for_indian_equities(self):
        from ai_agent.news import score
        self.assertLess(score("Sensex tanks 547 points as crude prices rise - Livemint"), 0)
        self.assertGreater(score("Nifty rallies to record high as crude oil falls"), 0)
        self.assertGreater(score("India inflation eases in September"), 0)
        self.assertLess(score("Inflation rises more than expected"), 0)
        self.assertEqual(score("RBI announces OMO schedule"), 0.0)
        self.assertLess(score("Mortgage rates hit a 3-year high"), 0)
        self.assertLess(score("RBI tightens liquidity after rate rise"), 0)
        self.assertLess(score("Tech sell-off deepens"), 0)

    def test_daily_and_intraday_features_have_no_look_ahead(self):
        import numpy as np
        import pandas as pd
        from ai_agent import news
        rows = [("2026-10-08T12:00:00.000Z", "2026-10-08T12:00:00.000Z", "google-news:nifty", "Nifty slumps on war fears"),   # 17:30 IST 8 Oct
                ("2026-10-09T03:00:00.000Z", "2026-10-09T03:00:00.000Z", "google-news:global", "US stocks rally"),          # 08:30 IST 9 Oct
                ("2026-10-09T06:00:00.000Z", "2026-10-09T06:00:00.000Z", "google-news:nifty", "Nifty falls"),               # 11:30 IST 9 Oct
                ("2026-10-09T11:00:00.000Z", "2026-10-09T11:00:00.000Z", "google-news:nifty", "Nifty surges")]              # 16:30 IST 9 Oct (after close)
        df = news.frame(rows)
        start = pd.Timestamp("2026-10-08T09:00:00Z").tz_convert(IST)
        days = pd.DatetimeIndex(["2026-10-07", "2026-10-08", "2026-10-09"])
        d = news.daily_features(df, days, start)
        self.assertTrue(np.isnan(d.loc["2026-10-08", "news_n"]))           # window starts before the feed history: missing, not 0
        self.assertAlmostEqual(d.loc["2026-10-09", "news_n"], np.log1p(3))  # 8 Oct 17:30, 9 Oct 08:30 and 11:30; not 16:30
        win = news.session_window(df, "2026-10-09", pd.Timestamp("2026-10-08"), start)
        at_10 = news.intraday_values(win, "2026-10-09", 10 * 60)
        self.assertAlmostEqual(at_10["news_n"], np.log1p(2))                # the 11:30 headline is not visible at 10:00
        self.assertAlmostEqual(at_10["news_sent"], 0.0)                     # -1 (slumps, fears) and +1 (rally)
        self.assertTrue(np.isnan(at_10["news_sent_60"]))                   # nothing in 09:00–10:00
        self.assertEqual(news.intraday_values(win, "2026-10-09", 12 * 60)["news_sent_60"], -1.0)   # the 11:30 "falls"
