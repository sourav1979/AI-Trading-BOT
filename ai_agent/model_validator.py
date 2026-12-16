"""Output validation and scoring. A model output that fails validation is excluded from the combined forecast."""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from sklearn.metrics import accuracy_score, balanced_accuracy_score, log_loss

EPS = 1e-6


class InvalidOutput(ValueError):
    pass


def validate_probs(p: dict[str, float], where: str) -> dict[str, float]:
    keys = ("bearish", "sideways", "bullish")
    if set(p) != set(keys):
        raise InvalidOutput(f"{where}: expected keys {keys}, got {sorted(p)}")
    vals = [p[k] for k in keys]
    if not all(isinstance(v, (int, float)) and math.isfinite(v) and -EPS <= v <= 1 + EPS for v in vals):
        raise InvalidOutput(f"{where}: probabilities must be finite and in [0, 1]: {vals}")
    s = sum(vals)
    if abs(s - 1) > 0.01:
        raise InvalidOutput(f"{where}: probabilities sum to {s:.4f}, not 1")
    return {k: round(min(max(p[k] / s, 0.0), 1.0), 4) for k in keys}


def validate_range(spot: float, lo: float, hi: float, where: str) -> None:
    if not (math.isfinite(lo) and math.isfinite(hi) and 0 < lo < spot < hi and hi / lo < 2):
        raise InvalidOutput(f"{where}: implausible range {lo:.1f}–{hi:.1f} around {spot:.1f}")


def validate_sigma(sigma_pct: float, where: str) -> None:
    if not (math.isfinite(sigma_pct) and 0.05 < sigma_pct < 25):
        raise InvalidOutput(f"{where}: implausible volatility {sigma_pct}%")


def multiclass_brier(y: np.ndarray, p: np.ndarray) -> float:
    onehot = np.eye(3)[y.astype(int)]
    return float(np.mean(np.sum((p - onehot) ** 2, axis=1)))


def score(y: np.ndarray, p: np.ndarray, baseline: np.ndarray) -> dict[str, Any]:
    """y: labels 0/1/2; p and baseline: (n, 3) probability matrices."""
    y = y.astype(int)
    p = np.clip(p, EPS, 1)
    p = p / p.sum(axis=1, keepdims=True)
    b = np.clip(baseline, EPS, 1)
    b = b / b.sum(axis=1, keepdims=True)
    pred = p.argmax(axis=1)
    return {
        "n": int(len(y)),
        "accuracy": round(float(accuracy_score(y, pred)), 4),
        "balanced_accuracy": round(float(balanced_accuracy_score(y, pred)), 4),
        "brier": round(multiclass_brier(y, p), 4),
        "log_loss": round(float(log_loss(y, p, labels=[0, 1, 2])), 4),
        "baseline_log_loss": round(float(log_loss(y, b, labels=[0, 1, 2])), 4),
        "baseline_accuracy": round(float(accuracy_score(y, b.argmax(axis=1))), 4),
        "calibration": calibration_table(y, p),
    }


def calibration_table(y: np.ndarray, p: np.ndarray, bins: int = 5) -> list[dict[str, float]]:
    """Reliability of the top-class probability: mean predicted vs observed hit rate per bin."""
    top = p.max(axis=1)
    hit = (p.argmax(axis=1) == y).astype(float)
    edges = np.linspace(top.min(), top.max() + EPS, bins + 1)
    out = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (top >= lo) & (top < hi)
        if m.sum() >= 5:
            out.append({"p_mean": round(float(top[m].mean()), 3), "hit_rate": round(float(hit[m].mean()), 3), "n": int(m.sum())})
    return out


def skill_test(y: np.ndarray, p: np.ndarray, baseline: np.ndarray, h: int) -> dict[str, float]:
    """One-sided test that the model's log-loss is lower than the baseline's (Diebold-Mariano style on per-sample
    loss differences). Overlapping h-day labels are not independent, so the effective sample size is n / h."""
    idx = np.arange(len(y)), y.astype(int)
    lm = -np.log(np.clip(p[idx], EPS, 1))
    lb = -np.log(np.clip(baseline[idx], EPS, 1))
    d = lb - lm
    n_eff = max(len(d) / max(h, 1), 2.0)
    sd = float(np.std(d, ddof=1))
    t = float(np.mean(d) / (sd / np.sqrt(n_eff))) if sd > 0 else 0.0
    return {"mean_gain": round(float(np.mean(d)), 5), "t_stat": round(t, 3), "n_eff": round(n_eff, 1)}


def momentum_accuracy(y: np.ndarray, past_ret: np.ndarray) -> float:
    """Naive baseline: predict the direction of the trailing move (never sideways)."""
    pred = np.where(past_ret > 0, 2, 0)
    return round(float(np.mean(pred == y.astype(int))), 4)


def accuracy_deteriorated(recent_hits: list[int], walkforward_acc: float | None, window: int, drop: float) -> bool:
    """True when live accuracy over the last `window` judged predictions is `drop` below the walk-forward accuracy."""
    if walkforward_acc is None or len(recent_hits) < window:
        return False
    return float(np.mean(recent_hits[-window:])) < walkforward_acc - drop
