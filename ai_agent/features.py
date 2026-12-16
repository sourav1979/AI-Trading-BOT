"""Daily features and labels. Every feature at date t uses only data available at the close of t (no look-ahead).

Label for horizon h at date t (documented assumption, config labels.sideways_k):
    r = ln(C[t+h] / C[t]),  band = k · σ20[t] · √h   (σ20 = trailing 20-day std of daily log returns)
    bullish if r > band, bearish if r < −band, otherwise sideways.
The last h rows have no label (their outcome is not known yet)."""
from __future__ import annotations

import numpy as np
import pandas as pd

from .config import HORIZONS, settings

CHAIN_FEATURES = ["pcr_oi_near", "pcr_oi_all", "pcr_vol_near", "chg_oi_skew", "atm_iv", "iv_minus_vix"]


def _rsi(close: pd.Series, n: int = 14) -> pd.Series:
    d = close.diff()
    up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / dn.replace(0, np.nan))


def build_features(nifty: pd.DataFrame, vix: pd.DataFrame, chain: pd.DataFrame | None) -> pd.DataFrame:
    df = nifty[["open", "high", "low", "close"]].copy()
    c = df["close"]
    r1 = np.log(c).diff()
    f = pd.DataFrame(index=df.index)
    for n in (1, 2, 3, 5, 10, 20):
        f[f"ret_{n}"] = np.log(c / c.shift(n))
    for n in (5, 10, 20):
        f[f"rv_{n}"] = r1.rolling(n).std()
    f["rv_ratio"] = f["rv_5"] / f["rv_20"]
    tr = pd.concat([df["high"] - df["low"], (df["high"] - c.shift()).abs(), (df["low"] - c.shift()).abs()], axis=1).max(axis=1)
    f["atr14_pct"] = tr.rolling(14).mean() / c
    f["rsi14"] = _rsi(c)
    ema12, ema26 = c.ewm(span=12, adjust=False).mean(), c.ewm(span=26, adjust=False).mean()
    macd = ema12 - ema26
    f["macd_hist_pct"] = (macd - macd.ewm(span=9, adjust=False).mean()) / c
    for n in (20, 50, 200):
        f[f"dist_sma{n}"] = c / c.rolling(n).mean() - 1
    f["range_pct"] = (df["high"] - df["low"]) / c
    f["gap_pct"] = df["open"] / c.shift() - 1
    f["close_loc"] = ((c - df["low"]) / (df["high"] - df["low"]).replace(0, np.nan))
    f["dow"] = df.index.dayofweek

    v = vix["close"].reindex(df.index)
    f["vix"] = v
    f["vix_chg1"] = np.log(v / v.shift())
    f["vix_chg5"] = np.log(v / v.shift(5))
    f["vix_pct252"] = v.rolling(252, min_periods=120).rank(pct=True)
    f["vix_minus_rv20"] = v / 100 / np.sqrt(252) - f["rv_20"]

    if chain is not None and len(chain):
        ch = chain.reindex(df.index)
        f["pcr_oi_near"] = ch["pe_oi"] / ch["ce_oi"]
        f["pcr_oi_all"] = ch["pe_oi_all"] / ch["ce_oi_all"]
        f["pcr_vol_near"] = ch["pe_vol"] / ch["ce_vol"]
        denom = ch["pe_chg_oi"].abs() + ch["ce_chg_oi"].abs()
        f["chg_oi_skew"] = (ch["pe_chg_oi"] - ch["ce_chg_oi"]) / denom.replace(0, np.nan)
        f["atm_iv"] = ch["atm_iv"]
        f["iv_minus_vix"] = ch["atm_iv"] - v
    else:
        for k in CHAIN_FEATURES:
            f[k] = np.nan
    return f.replace([np.inf, -np.inf], np.nan)


def labels(close: pd.Series, rv20: pd.Series, h: int) -> pd.Series:
    k = settings("labels")["sideways_k"]
    fwd = np.log(close.shift(-h) / close)
    band = k * rv20 * np.sqrt(h)
    y = pd.Series(np.where(fwd > band, 2, np.where(fwd < -band, 0, 1)), index=close.index, dtype="float")
    y[fwd.isna() | band.isna()] = np.nan
    return y


def dataset(nifty: pd.DataFrame, vix: pd.DataFrame, chain: pd.DataFrame | None, extra: pd.DataFrame | None = None):
    """Returns (features, {h: labels}, forward log returns {h: series})."""
    X = build_features(nifty, vix, chain)
    if extra is not None:
        X = X.join(extra, how="left")
    close = nifty["close"]
    Y = {h: labels(close, X["rv_20"], h) for h in HORIZONS}
    R = {h: np.log(close.shift(-h) / close) for h in HORIZONS}
    # Rows without the core features (warm-up) are dropped; chain/regime NaNs stay (trees handle missing values).
    core = ["ret_20", "rv_20", "atr14_pct", "dist_sma50", "vix"]
    X = X[X[core].notna().all(axis=1)]
    return X, {h: y.reindex(X.index) for h, y in Y.items()}, {h: r.reindex(X.index) for h, r in R.items()}
