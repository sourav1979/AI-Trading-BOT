"""GARCH(1,1) volatility model (Student-t errors) — and the shared code EGARCH reuses.

Volatility is NOT a directional prediction. Documented assumptions for the price ranges:
  • daily log returns r_t = μ + ε_t, ε_t = σ_t z_t, z_t ~ standardised Student-t (fitted ν);
  • the h-day log return has variance Σ_{i=1..h} σ²_{t+i} (sum of the conditional variance forecasts) and mean 0
    (μ is negligible over ≤ 10 days and is not used directionally);
  • ranges are spot · exp(± q · σ_h) with q from the standard normal (68% → 1.0, 95% → 1.96); coverage is checked
    in the walk-forward test and reported, so the user can see whether the bands are too wide or too narrow."""
from __future__ import annotations

import math
import warnings
from typing import Any

import numpy as np
import pandas as pd
from arch import arch_model

from ai_agent.config import HORIZONS, settings

NAME = "garch"
FIT_WINDOW = 1000          # most recent daily returns used per fit
Z = {"68": 1.0, "95": 1.96}


def spec(returns_pct: pd.Series, kind: str):
    if kind == "egarch":
        return arch_model(returns_pct, mean="Constant", vol="EGARCH", p=1, o=1, q=1, dist="t", rescale=False)
    return arch_model(returns_pct, mean="Constant", vol="GARCH", p=1, q=1, dist="t", rescale=False)


def returns_pct(close: pd.Series) -> pd.Series:
    return (np.log(close).diff().dropna() * 100).rename("r")


def fit(close: pd.Series, kind: str = "garch"):
    r = returns_pct(close).iloc[-FIT_WINDOW:]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        res = spec(r, kind).fit(disp="off", show_warning=False)
    if res.convergence_flag != 0:
        raise RuntimeError(f"{kind} fit did not converge (flag {res.convergence_flag})")
    return res


def egarch_seeded_variance(res, horizon: int, seed: int, simulations: int = 2000) -> np.ndarray:
    """EGARCH(1,1,1) variance forecast by simulation with a seeded generator, for live inference only.

    arch's own EGARCH simulation ignores random_state and the global NumPy seed in this version, so the same inputs gave
    different numbers on each run. Here the recursion is written out with the fitted parameters:
        ln σ²_{t+1} = ω + β·ln σ²_t + α·(|z_t| − c) + γ·z_t,   z_t standardized t(ν) innovations.
    Step 1 is fully known from the last observation, and c is solved from arch's own one-step forecast, so step 1 equals
    arch's value. Later steps average the simulated paths with a seeded generator."""
    p = res.params
    omega, alpha, gamma, beta, nu = float(p["omega"]), float(p["alpha[1]"]), float(p["gamma[1]"]), float(p["beta[1]"]), float(p["nu"])
    z_last = float(res.std_resid.iloc[-1])
    ln_var_last = math.log(float(res.conditional_volatility.iloc[-1]) ** 2)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        one = float(res.forecast(horizon=1, reindex=False, method="simulation", simulations=2000).variance.values[-1][0])
    c = (omega + beta * ln_var_last + alpha * abs(z_last) + gamma * z_last - math.log(one)) / alpha
    rng = np.random.default_rng(seed)
    z = rng.standard_t(nu, size=(simulations, horizon)) * math.sqrt((nu - 2) / nu)
    logv = np.full(simulations, ln_var_last)
    z_prev = np.full(simulations, z_last)
    out = np.zeros(horizon)
    for k in range(horizon):
        logv = omega + beta * logv + alpha * (np.abs(z_prev) - c) + gamma * z_prev
        out[k] = float(np.exp(logv).mean())
        z_prev = z[:, k]
    return out


def horizon_sigmas(res, kind: str, seed: int | None = None) -> dict[int, float]:
    """σ of the h-day log return, in percent, for each supported horizon. Live inference passes `seed` for EGARCH so the
    result is reproducible; training and checks call it without a seed and keep arch's simulation."""
    hmax = max(HORIZONS)
    if kind == "egarch" and seed is not None:
        var = egarch_seeded_variance(res, hmax, seed)
        return {h: float(math.sqrt(var[:h].sum())) for h in HORIZONS}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        fc = res.forecast(horizon=hmax, reindex=False, method="analytic" if kind == "garch" else "simulation", simulations=2000)
    var = fc.variance.values[-1]
    return {h: float(math.sqrt(var[:h].sum())) for h in HORIZONS}


def ranges(spot: float, sig: dict[int, float]) -> dict[int, dict[str, Any]]:
    out = {}
    for h, s in sig.items():
        sd = s / 100
        out[h] = {"sigma_pct": round(s, 3), "expected_move_pts": round(spot * (math.exp(sd) - 1), 1),
                  **{f"range{k}": [round(spot * math.exp(-z * sd), 1), round(spot * math.exp(z * sd), 1)] for k, z in Z.items()}}
    return out


def walk_forward(close: pd.Series, kind: str = "garch") -> dict[int, dict[str, Any]]:
    """Refit every step_days on data up to the block start (params frozen within the block); compare the h-day σ
    forecast with the realised h-day return: band coverage and RMSE of σ vs |r|·√(π/2), against a naive baseline
    (trailing 20-day realised σ · √h)."""
    cfg = settings("training")
    r = returns_pct(close)
    n = len(r)
    start, step = cfg["min_train_days"], cfg["step_days"]
    hmax = max(HORIZONS)
    rows: dict[int, list[tuple[float, float, float]]] = {h: [] for h in HORIZONS}
    cum = r.cumsum().to_numpy()
    rv20 = r.rolling(20).std().to_numpy()
    for i in range(start, n - 1, step):
        train = r.iloc[max(0, i - FIT_WINDOW):i]
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            res = spec(train, kind).fit(disp="off", show_warning=False)
            if res.convergence_flag != 0:
                continue
            block = r.iloc[max(0, i - FIT_WINDOW):min(i + step, n)]
            fixed = spec(block, kind).fix(res.params)
            fc = fixed.forecast(horizon=hmax, start=len(train) - 1, reindex=False,
                                method="analytic" if kind == "garch" else "simulation", simulations=500)
        var = fc.variance.values               # row j = forecast made at block position len(train)-1+j
        for j in range(min(var.shape[0], step)):   # the next block starts at the following origin
            t = i - 1 + j                      # index in r of the forecast origin
            for h in HORIZONS:
                if t + h >= n:
                    continue
                realised = (cum[t + h] - cum[t])
                sig = math.sqrt(var[j, :h].sum())
                base = rv20[t] * math.sqrt(h) if np.isfinite(rv20[t]) else np.nan
                rows[h].append((realised, sig, base))
    out = {}
    for h, lst in rows.items():
        if not lst:
            out[h] = {"n": 0}
            continue
        a = np.array(lst, dtype=float)
        a = a[np.isfinite(a).all(axis=1)]
        real, sig, base = a[:, 0], a[:, 1], a[:, 2]
        target = np.abs(real) * math.sqrt(math.pi / 2)
        rmse = float(np.sqrt(np.mean((sig - target) ** 2)))
        rmse_base = float(np.sqrt(np.mean((base - target) ** 2)))
        out[h] = {"n": int(len(a)), "coverage68": round(float(np.mean(np.abs(real) <= sig)), 3),
                  "coverage95": round(float(np.mean(np.abs(real) <= 1.96 * sig)), 3),
                  "vol_rmse": round(rmse, 4), "baseline_vol_rmse": round(rmse_base, 4), "beats_baseline": rmse < rmse_base}
    return out
