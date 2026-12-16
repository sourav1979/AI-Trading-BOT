"""Hidden Markov regime model: statsmodels Markov-switching regression on daily log returns (switching mean and
variance). hmmlearn has no Python 3.14 wheel; this is the same model class (Gaussian emissions, Markov chain).

Only FILTERED probabilities are used (P(regime_t | data up to t)) — smoothed probabilities use future data.
Labels come from each regime's fitted mean and σ (thresholds in model_configs/regime.json):
  HIGH_VOLATILITY for the most volatile regime if its σ ≥ high_vol_ratio × the calmest σ; else BULLISH_TREND / BEARISH_TREND if |μ/σ| ≥ trend_sharpe;
  else SIDEWAYS."""
from __future__ import annotations

import warnings
from typing import Any

import numpy as np
import pandas as pd
from statsmodels.tsa.regime_switching.markov_regression import MarkovRegression

from ai_agent.config import settings

NAME = "hmm"
LABEL_VERSION = 3          # bump when labelling changes so cached regime features are rebuilt
LABELS = ("BULLISH_TREND", "BEARISH_TREND", "SIDEWAYS", "HIGH_VOLATILITY")
COLS = {"BULLISH_TREND": "regime_bull", "BEARISH_TREND": "regime_bear", "SIDEWAYS": "regime_side", "HIGH_VOLATILITY": "regime_highvol"}


def _returns(close: pd.Series) -> pd.Series:
    return (np.log(close).diff().dropna() * 100).rename("r")


def fit(r: pd.Series):
    cfg = settings("regime")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        # Deterministic start + extra EM iterations: random restarts (search_reps) land on different local optima from
        # run to run; on NIFTY data this start reaches the best log-likelihood the random search finds.
        res = MarkovRegression(r.to_numpy(), k_regimes=cfg["k_regimes"], trend="c", switching_variance=True).fit(disp=False, search_reps=0, em_iter=50)
    if not np.all(np.isfinite(res.params)):
        raise RuntimeError("regime model produced non-finite parameters")
    return res


def regime_labels(res) -> list[str]:
    cfg = settings("regime")
    k = cfg["k_regimes"]
    names = list(res.model.param_names)
    mu = np.array([res.params[names.index(f"const[{i}]")] for i in range(k)])
    sd = np.sqrt([res.params[names.index(f"sigma2[{i}]")] for i in range(k)])
    calm, wild = sd.min(), int(np.argmax(sd))
    out = []
    for i in range(k):
        if i == wild and sd[i] >= cfg["high_vol_ratio"] * calm:   # only the most volatile regime can be HIGH_VOLATILITY
            out.append("HIGH_VOLATILITY")
        elif mu[i] / sd[i] >= cfg["trend_sharpe"]:
            out.append("BULLISH_TREND")
        elif mu[i] / sd[i] <= -cfg["trend_sharpe"]:
            out.append("BEARISH_TREND")
        else:
            out.append("SIDEWAYS")
    return out


def _filtered_frame(res, labels: list[str], index: pd.Index) -> pd.DataFrame:
    fp = np.asarray(res.filtered_marginal_probabilities)
    if fp.shape[0] != len(index):
        fp = fp.T
    df = pd.DataFrame(0.0, index=index, columns=list(COLS.values()))
    for i, lab in enumerate(labels):
        df[COLS[lab]] += fp[:, i]
    return df


def describe(res, labels: list[str]) -> list[dict[str, Any]]:
    names = list(res.model.param_names)
    return [{"label": labels[i], "mean_pct": round(float(res.params[names.index(f"const[{i}]")]), 4),
             "sigma_pct": round(float(np.sqrt(res.params[names.index(f"sigma2[{i}]")])), 4)} for i in range(len(labels))]


def current(close: pd.Series) -> dict[str, Any]:
    """Fit on the most recent window and return the current regime (filtered, causal)."""
    cfg = settings("regime")
    r = _returns(close).iloc[-cfg["fit_window"]:]
    res = fit(r)
    labels = regime_labels(res)
    probs = _filtered_frame(res, labels, r.index).iloc[-1]
    by_label = {lab: round(float(probs[COLS[lab]]), 4) for lab in LABELS}
    return {"regime": max(by_label, key=by_label.get), "probabilities": by_label, "regimes": describe(res, labels), "as_of": str(r.index[-1].date())}


def causal_features(nifty: pd.DataFrame) -> pd.DataFrame:
    """Regime probabilities usable as model features without look-ahead: parameters are re-estimated every
    refit_every_days on data before the block, and within the block only filtered probabilities are used."""
    cfg = settings("regime")
    r = _returns(nifty["close"])
    out = pd.DataFrame(np.nan, index=nifty.index, columns=list(COLS.values()))
    start, step = cfg["min_train_days"], cfg["refit_every_days"]
    for i in range(start, len(r), step):
        train = r.iloc[max(0, i - cfg["fit_window"]):i]
        try:
            res = fit(train)
        except Exception:
            continue
        labels = regime_labels(res)
        block = r.iloc[max(0, i - cfg["fit_window"]):min(i + step, len(r))]
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            fres = MarkovRegression(block.to_numpy(), k_regimes=cfg["k_regimes"], trend="c", switching_variance=True).filter(res.params)
        fr = _filtered_frame(fres, labels, block.index).iloc[len(train):]
        out.loc[fr.index, fr.columns] = fr.to_numpy()
    return out


def evaluate(nifty: pd.DataFrame, feats: pd.DataFrame) -> dict[str, Any]:
    """No ground truth exists for regimes; check that they mean something out of sample: realised forward 10-day
    σ and return by the regime that was most likely at the time."""
    close = nifty["close"]
    r1 = np.log(close).diff()
    fwd_sd = r1[::-1].rolling(10).std()[::-1].shift(-1) * 100
    fwd_ret = np.log(close.shift(-10) / close) * 100
    lab = feats.dropna().idxmax(axis=1)
    inv = {v: k for k, v in COLS.items()}
    out = {}
    for col, grp in lab.groupby(lab):
        idx = grp.index
        out[inv[col]] = {"n": int(len(idx)), "fwd10_sigma_pct": round(float(fwd_sd.reindex(idx).mean()), 3), "fwd10_ret_pct": round(float(fwd_ret.reindex(idx).mean()), 3)}
    return out
