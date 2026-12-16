"""Shared machinery for the directional classifiers (XGBoost, LightGBM): one calibrated 3-class model per horizon,
chronological walk-forward evaluation with an h-day purge gap, and climatology/momentum baselines."""
from __future__ import annotations

import time
from typing import Any, Callable

import numpy as np
import pandas as pd
from sklearn.calibration import CalibratedClassifierCV
from sklearn.frozen import FrozenEstimator

from ai_agent.config import CLASSES, HORIZONS, settings
from ai_agent.model_validator import momentum_accuracy, score, skill_test

EstimatorFactory = Callable[[int], Any]   # n_jobs → unfitted sklearn-compatible classifier


def _fit_calibrated(make: EstimatorFactory, X: pd.DataFrame, y: pd.Series, h: int, n_jobs: int):
    """Fit on the first part, calibrate (sigmoid) on the most recent part. The h-day gap keeps calibration labels
    out of the fitting window. Returns (model, calibrated: bool)."""
    frac = settings("training")["calibration_frac"]
    n = len(X)
    cut = int(n * (1 - frac))
    fit_end = max(cut - h, 1)
    Xf, yf, Xc, yc = X.iloc[:fit_end], y.iloc[:fit_end], X.iloc[cut:], y.iloc[cut:]
    est = make(n_jobs)
    est.fit(Xf, yf.astype(int))
    if len(np.unique(yc)) == 3 and len(yc) >= 60:
        cal = CalibratedClassifierCV(FrozenEstimator(est), method="sigmoid")
        cal.fit(Xc, yc.astype(int))
        return cal, True
    return est, False


def _proba(model, X: pd.DataFrame) -> np.ndarray:
    p = model.predict_proba(X)
    if p.shape[1] != 3:
        raise ValueError(f"model returned {p.shape[1]} classes, expected 3")
    return p


def walk_forward(make: EstimatorFactory, X: pd.DataFrame, Y: dict[int, pd.Series], R: dict[int, pd.Series]) -> dict[int, dict[str, Any]]:
    """Expanding-window walk-forward. For a test block starting at i, training uses rows < i − h, so every training
    label was observable before the block starts. Returns out-of-sample metrics per horizon."""
    cfg = settings("training")
    out: dict[int, dict[str, Any]] = {}
    for h in HORIZONS:
        y = Y[h]
        mask = y.notna()
        Xh, yh = X[mask], y[mask]
        # Match the momentum baseline to the evaluated horizon even when ret_h is not a model feature.
        past = X[f"ret_{h}"] if f"ret_{h}" in X else X["ret_1"].rolling(h).sum()
        past = past[mask]
        n = len(Xh)
        start, step = cfg["min_train_days"], cfg["step_days"]
        if n < start + step:
            out[h] = {"n": 0, "error": f"only {n} labelled rows; need {start + step}"}
            continue
        ys, ps, bs, pr = [], [], [], []
        t0 = time.perf_counter()
        for i in range(start, n, step):
            tr_end = i - h
            Xtr, ytr = Xh.iloc[:tr_end], yh.iloc[:tr_end]
            if len(np.unique(ytr)) < 3:
                continue
            model, _ = _fit_calibrated(make, Xtr, ytr, h, cfg["n_jobs"])
            Xte, yte = Xh.iloc[i:i + step], yh.iloc[i:i + step]
            ps.append(_proba(model, Xte))
            ys.append(yte.to_numpy())
            freq = np.bincount(ytr.astype(int), minlength=3) / len(ytr)
            bs.append(np.tile(freq, (len(yte), 1)))
            pr.append(past.iloc[i:i + step].to_numpy())
        y_all, p_all, b_all = np.concatenate(ys), np.vstack(ps), np.vstack(bs)
        m = score(y_all, p_all, b_all)
        m["momentum_accuracy"] = momentum_accuracy(y_all, np.concatenate(pr))
        m["skill_test"] = skill_test(y_all, p_all, b_all, h)
        # Counts as skill only when the improvement is statistically significant (one-sided, t ≥ significance_t).
        m["beats_baseline"] = m["skill_test"]["t_stat"] >= cfg["significance_t"]
        m["skill_vs_baseline"] = round(1 - m["log_loss"] / m["baseline_log_loss"], 4)
        m["test_start"] = str(Xh.index[start].date())
        m["test_end"] = str(Xh.index[-1].date())
        m["eval_seconds"] = round(time.perf_counter() - t0, 1)
        out[h] = m
    return out


def fit_production(make: EstimatorFactory, X: pd.DataFrame, Y: dict[int, pd.Series]) -> dict[int, Any]:
    n_jobs = settings("training")["n_jobs"]
    models = {}
    for h in HORIZONS:
        mask = Y[h].notna()
        models[h], _ = _fit_calibrated(make, X[mask], Y[h][mask], h, n_jobs)
    return models


def predict(models: dict[int, Any], x_row: pd.DataFrame) -> dict[int, dict[str, float]]:
    out = {}
    for h, m in models.items():
        p = _proba(m, x_row)[0]
        out[int(h)] = {CLASSES[i]: float(p[i]) for i in range(3)}
    return out


def importance(models: dict[int, Any], columns: list[str], h: int, top: int = 6) -> list[dict[str, Any]]:
    """Top features of the horizon-h model (gain-based, from the underlying booster)."""
    m = models.get(h)
    est = getattr(m, "estimator", m)
    est = getattr(est, "estimator", est)   # CalibratedClassifierCV → FrozenEstimator → booster
    imp = getattr(est, "feature_importances_", None)
    if imp is None:
        return []
    order = np.argsort(imp)[::-1][:top]
    total = float(np.sum(imp)) or 1.0
    return [{"feature": columns[i], "share": round(float(imp[i]) / total, 3)} for i in order]
