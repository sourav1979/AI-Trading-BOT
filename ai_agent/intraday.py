"""Intraday (0d) features and labels: NIFTY's direction from a decision time t to today's close.

Decision times: every step_min from first_decision to last_decision IST (config "intraday", default 09:30–15:15).
Every feature at t uses only 1-minute bars that started before t (so they had closed by t) and the daily data of
the previous sessions — never the current session's daily row. Label (the daily rule, scaled to the time left):
    r = ln(C / P_t),  band = k · σ20 · √(minutes_left / 375)
    C = the session's official close (daily table), P_t = close of the last 1-minute bar before t,
    σ20 = trailing 20-day σ of daily log returns as of the previous session;
    bullish if r > band, bearish if r < −band, otherwise sideways.
Only complete sessions (bars reaching 15:25) are used for training."""
from __future__ import annotations

import math
from datetime import datetime
from typing import Any, Callable

import numpy as np
import pandas as pd

from . import news as news_mod
from .config import settings

SESSION_OPEN = 9 * 60 + 15
SESSION_CLOSE = 15 * 60 + 30
SESSION_MIN = SESSION_CLOSE - SESSION_OPEN   # 375
COMPLETE_FROM = 15 * 60 + 25

FEATURES = ["tod", "gap_z", "ret_open_z", "ret_15_z", "ret_30_z", "ret_60_z", "range_z", "pos_range", "dist_twap_z", "rv_intra_ratio",
            "sigma20", "prev_ret_1_z", "prev_ret_5_z", "prev_rsi14", "prev_dist_sma20", "vix", "vix_pct252", "dow", *news_mod.INTRADAY_FEATURES]
NewsData = tuple[pd.DataFrame, "pd.Timestamp | None"]   # (news.frame(...), feed history start)


def _hm(s: str) -> int:
    h, m = s.split(":")
    return int(h) * 60 + int(m)


def decision_times() -> list[int]:
    cfg = settings("intraday")
    return list(range(_hm(cfg["first_decision"]), _hm(cfg["last_decision"]) + 1, cfg["step_min"]))


def _rsi(close: pd.Series, n: int = 14) -> pd.Series:
    d = close.diff()
    up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / dn.replace(0, np.nan))


def daily_context(nifty: pd.DataFrame, vix: pd.DataFrame) -> pd.DataFrame:
    """Values known at the close of each daily row. Sessions use the row strictly BEFORE their date (see context_for)."""
    c = nifty["close"]
    r1 = np.log(c).diff()
    v = vix["close"].reindex(nifty.index)
    sigma = r1.rolling(20).std()
    return pd.DataFrame({
        "prev_close": c, "sigma20": sigma, "prev_ret_1_z": r1 / sigma, "prev_ret_5_z": np.log(c / c.shift(5)) / sigma,
        "prev_rsi14": _rsi(c), "prev_dist_sma20": c / c.rolling(20).mean() - 1,
        "vix": v, "vix_pct252": v.rolling(252, min_periods=120).rank(pct=True),
    }, index=nifty.index)


def context_for(ctx: pd.DataFrame, days: list[str]) -> pd.DataFrame:
    """For each session date, the daily context of the last row strictly before it (no same-day look-ahead)."""
    left = pd.DataFrame({"day": pd.to_datetime(days)}).sort_values("day")
    right = ctx.sort_index()
    out = pd.merge_asof(left, right, left_on="day", right_index=True, allow_exact_matches=False)
    out.index = out["day"].dt.strftime("%Y-%m-%d")
    return out.drop(columns="day")


def _news_at(news: NewsData | None, nifty: pd.DataFrame, day: str) -> Callable[[int], dict[str, float]]:
    """Headline features for `day` at a decision minute: published after the previous session's close and before t."""
    prev = nifty.index[nifty.index < pd.Timestamp(day)]
    win = news_mod.session_window(news[0], day, prev[-1] if len(prev) else None, news[1]) if news else None
    return lambda t: news_mod.intraday_values(win, day, t)


def session_rows(bars: pd.DataFrame, ctx: pd.Series, times: list[int], min_bars: int,
                 news_at: Callable[[int], dict[str, float]] | None = None) -> list[dict[str, Any]]:
    """Feature rows for one session at each decision time. `bars` = that day's 1-minute bars sorted by minute
    (columns m, open, high, low, close); rows need at least `min_bars` closed bars and a usable σ20."""
    sigma, prev_close = ctx.get("sigma20"), ctx.get("prev_close")
    if not (isinstance(sigma, float) and math.isfinite(sigma) and sigma > 0 and prev_close and math.isfinite(prev_close)):
        return []
    m = bars["m"].to_numpy()
    c = bars["close"].to_numpy(dtype=float)
    hi = np.maximum.accumulate(bars["high"].to_numpy(dtype=float))
    lo = np.minimum.accumulate(bars["low"].to_numpy(dtype=float))
    csum = np.cumsum(c)
    lr = np.diff(np.log(c), prepend=np.nan)
    lr2 = np.cumsum(np.nan_to_num(lr) ** 2)
    o = float(bars["open"].iloc[0])
    dow = pd.Timestamp(ctx.name).dayofweek if ctx.name is not None else np.nan
    rows = []
    for t in times:
        k = int(np.searchsorted(m, t, side="left"))   # bars that started before t
        if k < min_bars:
            continue
        p = c[k - 1]

        def back(n: int) -> float:
            j = int(np.searchsorted(m, t - n, side="left")) - 1
            return math.log(p / c[j]) / sigma if j >= 0 else np.nan

        var_intra = lr2[k - 1] / max(k - 1, 1)
        rows.append({
            "tod": t - SESSION_OPEN, "gap_z": math.log(o / prev_close) / sigma, "ret_open_z": math.log(p / o) / sigma,
            "ret_15_z": back(15), "ret_30_z": back(30), "ret_60_z": back(60),
            "range_z": math.log(hi[k - 1] / lo[k - 1]) / sigma,
            "pos_range": (p - lo[k - 1]) / (hi[k - 1] - lo[k - 1]) if hi[k - 1] > lo[k - 1] else 0.5,
            "dist_twap_z": math.log(p / (csum[k - 1] / k)) / sigma,
            "rv_intra_ratio": math.sqrt(var_intra * SESSION_MIN) / sigma,
            "sigma20": sigma, "prev_ret_1_z": ctx["prev_ret_1_z"], "prev_ret_5_z": ctx["prev_ret_5_z"], "prev_rsi14": ctx["prev_rsi14"],
            "prev_dist_sma20": ctx["prev_dist_sma20"], "vix": ctx["vix"], "vix_pct252": ctx["vix_pct252"], "dow": dow,
            **(news_at(t) if news_at else dict.fromkeys(news_mod.INTRADAY_FEATURES, np.nan)),
            "_t": t, "_p": p,
        })
    return rows


def label(close: float, p: float, sigma: float, t: int) -> int:
    k = settings("labels")["sideways_k"]
    band = k * sigma * math.sqrt(max(SESSION_CLOSE - t, 1) / SESSION_MIN)
    r = math.log(close / p)
    return 2 if r > band else 0 if r < -band else 1


def dataset(bars: pd.DataFrame, nifty: pd.DataFrame, vix: pd.DataFrame, news: NewsData | None = None) -> tuple[pd.DataFrame, pd.Series, pd.DataFrame]:
    """Training set over complete sessions. Returns (X, y, info) — info has the session day and decision minute."""
    cfg = settings("intraday")
    times = decision_times()
    if bars.empty:
        return pd.DataFrame(columns=FEATURES), pd.Series(dtype=float), pd.DataFrame(columns=["day", "t"])
    official = nifty["close"].copy()
    official.index = official.index.strftime("%Y-%m-%d")
    days = sorted(d for d, g in bars.groupby("day") if g["m"].max() >= COMPLETE_FROM and d in official.index)
    ctx = context_for(daily_context(nifty, vix), days)
    rows, ys, info = [], [], []
    for day, g in bars[bars["day"].isin(days)].groupby("day"):
        cx = ctx.loc[day]
        cx.name = day
        for r in session_rows(g.sort_values("m"), cx, times, cfg["min_bars"], _news_at(news, nifty, day)):
            ys.append(label(float(official[day]), r["_p"], r["sigma20"], r["_t"]))
            info.append({"day": day, "t": r["_t"]})
            rows.append(r)
    X = pd.DataFrame(rows, columns=FEATURES + ["_t", "_p"])[FEATURES].replace([np.inf, -np.inf], np.nan)
    return X.reset_index(drop=True), pd.Series(ys, dtype=float), pd.DataFrame(info)


def live_row(bars_today: pd.DataFrame, nifty: pd.DataFrame, vix: pd.DataFrame, now: datetime, news: NewsData | None = None) -> dict[str, Any]:
    """Feature row for the running session at `now` (IST), or {"unavailable": reason}."""
    cfg = settings("intraday")
    t = now.hour * 60 + now.minute
    first, last = _hm(cfg["first_decision"]), _hm(cfg["last_decision"])
    if not (first <= t <= last + 5):   # a few minutes' grace for a late 15:15 run
        return {"unavailable": f"today's (0d) forecast runs {cfg['first_decision']}–{cfg['last_decision']} IST during the session"}
    day = now.strftime("%Y-%m-%d")
    g = bars_today[bars_today["day"] == day].sort_values("m") if not bars_today.empty else bars_today
    if g.empty:
        return {"unavailable": "no 1-minute bars for today's session yet"}
    ctx = context_for(daily_context(nifty, vix), [day]).loc[day]
    ctx.name = day
    rows = session_rows(g, ctx, [t], cfg["min_bars"], _news_at(news, nifty, day))
    if not rows:
        return {"unavailable": f"not enough data for today's session yet (need {cfg['min_bars']} 1-minute bars and 20 days of daily history)"}
    r = rows[0]
    X = pd.DataFrame([r])[FEATURES].replace([np.inf, -np.inf], np.nan)
    return {"X": X, "p": float(r["_p"]), "t": t, "minutes_left": SESSION_CLOSE - t, "sigma20": float(r["sigma20"])}
