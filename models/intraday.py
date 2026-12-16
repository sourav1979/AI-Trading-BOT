"""Today's (0d) directional models (XGBoost, LightGBM on intraday features): calibrated bearish / sideways /
bullish probabilities from a decision time to the session close.

Validation works in whole sessions: a test block of sessions is predicted by a model trained only on earlier
sessions, and calibration uses the most recent training sessions (never part of a session). The baseline is the
class frequency per decision time in the training sessions — the label band shrinks through the day, so a model
must beat "what usually happens at this time of day", not just learn the clock. Samples from one session share
its close, so the skill test counts sessions, not samples."""
from __future__ import annotations

import time
from typing import Any

import numpy as np
import pandas as pd
from sklearn.calibration import CalibratedClassifierCV
from sklearn.frozen import FrozenEstimator

from ai_agent.config import settings
from ai_agent.model_validator import momentum_accuracy, score, skill_test

from .directional import EstimatorFactory, _proba


def fit_calibrated(make: EstimatorFactory, X: pd.DataFrame, y: pd.Series, day: pd.Series, n_jobs: int):
    days = np.sort(day.unique())
    cut = days[int(len(days) * (1 - settings("training")["calibration_frac"]))]
    fit, cal = (day < cut).to_numpy(), (day >= cut).to_numpy()
    est = make(n_jobs)
    est.fit(X[fit], y[fit].astype(int))
    if len(np.unique(y[cal])) == 3 and cal.sum() >= 300:
        c = CalibratedClassifierCV(FrozenEstimator(est), method="sigmoid")
        c.fit(X[cal], y[cal].astype(int))
        return c
    return est


def slot_baseline(t_train: pd.Series, y_train: pd.Series, t_test: pd.Series) -> np.ndarray:
    """Class frequencies per decision minute (Laplace-smoothed); the overall frequency for an unseen minute."""
    overall = (np.bincount(y_train.astype(int), minlength=3) + 1) / (len(y_train) + 3)
    freq = {}
    for t, g in y_train.groupby(t_train.to_numpy()):
        freq[t] = (np.bincount(g.astype(int), minlength=3) + 1) / (len(g) + 3)
    return np.vstack([freq.get(t, overall) for t in t_test])


def walk_forward(make: EstimatorFactory, X: pd.DataFrame, y: pd.Series, info: pd.DataFrame) -> dict[str, Any]:
    cfg, n_jobs = settings("intraday"), settings("training")["n_jobs"]
    day, t = info["day"], info["t"]
    days = np.sort(day.unique())
    start, step = cfg["min_train_days"], cfg["step_days"]
    if len(days) < start + step:
        return {"n": 0, "error": f"only {len(days)} complete intraday sessions; need {start + step}"}
    ys, ps, bs, mom, tested = [], [], [], [], 0
    t0 = time.perf_counter()
    for i in range(start, len(days), step):
        tr = (day < days[i]).to_numpy()
        te = day.isin(days[i:i + step]).to_numpy()
        if len(np.unique(y[tr])) < 3 or not te.any():
            continue
        model = fit_calibrated(make, X[tr], y[tr], day[tr], n_jobs)
        ps.append(_proba(model, X[te]))
        ys.append(y[te].to_numpy())
        bs.append(slot_baseline(t[tr], y[tr], t[te]))
        mom.append(X["ret_open_z"][te].to_numpy())
        tested += int(day[te].nunique())
    if not ys:
        return {"n": 0, "error": "no walk-forward block could be evaluated"}
    y_all, p_all, b_all = np.concatenate(ys), np.vstack(ps), np.vstack(bs)
    m = score(y_all, p_all, b_all)
    m["momentum_accuracy"] = momentum_accuracy(y_all, np.concatenate(mom))
    m["skill_test"] = skill_test(y_all, p_all, b_all, max(round(len(y_all) / max(tested, 1)), 1))   # n_eff ≈ sessions
    m["beats_baseline"] = m["skill_test"]["t_stat"] >= settings("training")["significance_t"]
    m["skill_vs_baseline"] = round(1 - m["log_loss"] / m["baseline_log_loss"], 4)
    m["sessions_tested"] = tested
    m["test_start"], m["test_end"] = str(days[start]), str(days[-1])
    m["eval_seconds"] = round(time.perf_counter() - t0, 1)
    return m


def fit_production(make: EstimatorFactory, X: pd.DataFrame, y: pd.Series, info: pd.DataFrame) -> dict[int, Any]:
    """Stored as {0: model} so the daily helpers (directional.predict / importance) work unchanged with h = 0."""
    return {0: fit_calibrated(make, X, y, info["day"], settings("training")["n_jobs"])}
