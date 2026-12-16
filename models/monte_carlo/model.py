"""Monte Carlo price paths by filtered historical simulation (FHS) on the GARCH(1,1) fit.

Each path draws standardised residuals z from NIFTY's own history (bootstrap, so fat tails and skew are kept),
and evolves σ²_{t+1} = ω + α ε²_t + β σ²_t with ε = σ z, r = μ + ε (μ = the fitted constant mean).
These are SIMULATED probabilities under the model's assumptions — not observed market probabilities, and the
up/down split mostly reflects μ, which is small and noisy. Walk-forward checks report how often outcomes fell
inside the simulated 90% interval and the Brier score of P(up) vs a constant 50% baseline."""
from __future__ import annotations

import math
import warnings
from typing import Any

import numpy as np
import pandas as pd

from ai_agent.config import HORIZONS, settings
from models.garch import model as garch

NAME = "monte_carlo"
QUANTILES = (5, 25, 50, 75, 95)


def simulate(res, paths: int, horizon: int, seed: int) -> np.ndarray:
    """Cumulative log returns (in %), shape (paths, horizon)."""
    p = res.params
    mu, omega, alpha, beta = p["mu"], p["omega"], p["alpha[1]"], p["beta[1]"]
    z = np.asarray(res.std_resid)
    z = z[np.isfinite(z)]
    rng = np.random.default_rng(seed)
    sig2 = np.full(paths, float(res.conditional_volatility.iloc[-1]) ** 2)
    eps_last = float(res.resid.iloc[-1])
    sig2 = omega + alpha * eps_last ** 2 + beta * sig2
    out = np.empty((paths, horizon))
    cum = np.zeros(paths)
    for t in range(horizon):
        eps = np.sqrt(sig2) * rng.choice(z, size=paths)
        cum += mu + eps
        out[:, t] = cum
        sig2 = omega + alpha * eps ** 2 + beta * sig2
    return out


def summarize(spot: float, sims: np.ndarray, levels_pct: list[float]) -> dict[int, dict[str, Any]]:
    out = {}
    for h in HORIZONS:
        end = sims[:, h - 1]
        path_max = sims[:, :h].max(axis=1)
        path_min = sims[:, :h].min(axis=1)
        q = np.percentile(end, QUANTILES)
        touch = {}
        for lv in levels_pct:
            up_lvl, dn_lvl = math.log(1 + lv / 100) * 100, math.log(1 - lv / 100) * 100
            touch[f"+{lv:g}%"] = {"level": round(spot * (1 + lv / 100), 1), "p_touch": round(float(np.mean(path_max >= up_lvl)), 4)}
            touch[f"-{lv:g}%"] = {"level": round(spot * (1 - lv / 100), 1), "p_touch": round(float(np.mean(path_min <= dn_lvl)), 4)}
        out[h] = {"p_up": round(float(np.mean(end > 0)), 4), "p_down": round(float(np.mean(end < 0)), 4),
                  "quantiles": {f"p{k}": round(spot * math.exp(v / 100), 1) for k, v in zip(QUANTILES, q)}, "touch": touch}
    return out


def run(close: pd.Series, spot: float, seed: int) -> dict[str, Any]:
    cfg = settings("monte_carlo")
    res = garch.fit(close, "garch")
    sims = simulate(res, cfg["paths"], max(HORIZONS), seed)
    return {"paths": cfg["paths"], "seed": seed, "anchor": round(spot, 2), "horizons": summarize(spot, sims, cfg["levels_pct"]),
            "assumptions": "FHS on GARCH(1,1)-t; bootstrap of standardised residuals; μ = fitted mean"}


def walk_forward(close: pd.Series, paths: int = 2000, origin_every: int = 5) -> dict[int, dict[str, Any]]:
    cfg = settings("training")
    r = garch.returns_pct(close)
    cum = r.cumsum().to_numpy()
    n = len(r)
    rows: dict[int, list[tuple[float, float, float, float]]] = {h: [] for h in HORIZONS}
    params = None
    for i in range(cfg["min_train_days"], n - 1, origin_every):
        if params is None or (i - cfg["min_train_days"]) % cfg["step_days"] < origin_every:   # refit ~every step_days
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                fit = garch.spec(r.iloc[max(0, i - garch.FIT_WINDOW):i], "garch").fit(disp="off", show_warning=False)
            if fit.convergence_flag == 0:
                params = fit.params
        if params is None:
            continue
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            res = garch.spec(r.iloc[max(0, i - garch.FIT_WINDOW):i], "garch").fix(params)
        sims = simulate(res, paths, max(HORIZONS), seed=i)
        t = i - 1
        for h in HORIZONS:
            if t + h >= n:
                continue
            realised = cum[t + h] - cum[t]
            lo, hi = np.percentile(sims[:, h - 1], [5, 95])
            rows[h].append((realised, lo, hi, float(np.mean(sims[:, h - 1] > 0))))
    out = {}
    for h, lst in rows.items():
        if not lst:
            out[h] = {"n": 0}
            continue
        a = np.array(lst)
        up = (a[:, 0] > 0).astype(float)
        brier = float(np.mean((a[:, 3] - up) ** 2))
        out[h] = {"n": int(len(a)), "coverage90": round(float(np.mean((a[:, 0] >= a[:, 1]) & (a[:, 0] <= a[:, 2]))), 3),
                  "p_up_brier": round(brier, 4), "baseline_brier": round(float(np.mean((0.5 - up) ** 2)), 4), "beats_baseline": brier < float(np.mean((0.5 - up) ** 2))}
    return out
