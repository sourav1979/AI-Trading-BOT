"""Writes the parity fixture for the Worker's news and intraday feature ports (worker/src/engine/news.ts, intraday.ts).

Reference values come from the Python modules ai_agent/news.py and ai_agent/intraday.py, run on the recorded data in the
local cache: headlines, NIFTY and INDIAVIX daily bars, and NIFTY 1-minute bars. NaN and infinity are written as null.

    models\\.venv\\Scripts\\python -m ai_agent.market_feature_fixture worker\\test\\fixtures\\market-features-parity.json
"""
from __future__ import annotations

import json
import math
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

from . import intraday, news as news_mod
from .config import IST
from .data_store import DB_PATH

SESSIONS_KEPT = 40   # intraday sessions in the fixture (the most recent complete ones)


def _clean(values) -> list:
    out = []
    for v in values:
        f = float(v)
        out.append(None if not math.isfinite(f) else f)
    return out


def _ms(ts: pd.Timestamp) -> int:
    return int(pd.Timestamp(ts).value // 1_000_000)   # tz-aware timestamps store UTC nanoseconds


def build(con: sqlite3.Connection) -> dict:
    nifty = pd.read_sql_query("SELECT date, open, high, low, close FROM daily WHERE symbol = 'NIFTY' ORDER BY date", con, parse_dates=["date"]).set_index("date")
    vix = pd.read_sql_query("SELECT date, close FROM daily WHERE symbol = 'INDIAVIX' ORDER BY date", con, parse_dates=["date"]).set_index("date")
    raw = con.execute("SELECT published_at, fetched_at, source, title FROM news").fetchall()
    first = con.execute("SELECT MIN(fetched_at) FROM news").fetchone()[0]
    history_start = pd.Timestamp(first).tz_convert(IST) if first else None
    news_df = news_mod.frame(raw)
    sessions = [d.date().isoformat() for d in nifty.index]

    daily = news_mod.daily_features(news_df, nifty.index, history_start)
    expected_daily = {c: _clean(daily[c]) for c in news_mod.DAILY_FEATURES}

    bars = pd.read_sql_query("SELECT ts, open, high, low, close FROM intraday_1m WHERE symbol = 'NIFTY' ORDER BY ts", con)
    bars["day"] = bars["ts"].str.slice(0, 10)
    bars["m"] = bars["ts"].str.slice(11, 13).astype(int) * 60 + bars["ts"].str.slice(14, 16).astype(int)
    bars = bars.drop(columns="ts")
    complete = sorted(d for d, g in bars.groupby("day") if g["m"].max() >= intraday.COMPLETE_FROM and d in set(sessions))
    kept = complete[-SESSIONS_KEPT:]
    X, _y, info = intraday.dataset(bars, nifty, vix, (news_df, history_start))
    rows = []
    for idx, rec in info.iterrows():
        if rec["day"] not in kept:
            continue
        rows.append({"day": rec["day"], "t": int(rec["t"]), **{c: float(X.loc[idx, c]) if math.isfinite(float(X.loc[idx, c])) else None for c in intraday.FEATURES}})

    day_bars = {d: g.sort_values("m")[["m", "open", "high", "low", "close"]].to_dict("list") for d, g in bars[bars["day"].isin(kept)].groupby("day")}
    live_day = kept[-1]
    live_t = 11 * 60
    live_now = datetime.fromisoformat(f"{live_day}T11:00:00").replace(tzinfo=IST)
    live = intraday.live_row(bars[bars["day"] == live_day], nifty, vix, live_now, (news_df, history_start))

    return {
        "dates": sessions,
        "nifty": {c: _clean(nifty[c]) for c in ["open", "high", "low", "close"]},
        "vix": _clean(vix["close"].reindex(nifty.index)),
        "news": {"rows": [{"published_at": r[0], "fetched_at": r[1], "source": r[2], "title": r[3]} for r in raw],
                 "historyStart": _ms(history_start) if history_start is not None else None,
                 "scores": [news_mod.score(r[3]) for r in raw],   # original row order, aligned with titles
                 "titles": [r[3] for r in raw]},
        "dailyNews": {"features": list(news_mod.DAILY_FEATURES), "expected": expected_daily},
        "intraday": {
            "features": list(intraday.FEATURES),
            "days": kept,
            "bars": {d: {k: _clean(v) if k != "m" else [int(x) for x in v] for k, v in cols.items()} for d, cols in day_bars.items()},
            "rows": rows,
            "live": {"day": live_day, "t": live_t, "expected": ({"X": {c: (None if not math.isfinite(float(live["X"][c][0])) else float(live["X"][c][0])) for c in intraday.FEATURES},
                                                             "p": float(live["p"]), "minutes_left": float(live["minutes_left"])} if "X" in live else {"unavailable": live["unavailable"]})},
        },
    }


def main(argv: list[str]) -> int:
    out = Path(argv[0]) if argv else Path("worker/test/fixtures/market-features-parity.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    try:
        payload = build(con)
    finally:
        con.close()
    out.write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    print(f"wrote {out}: {len(payload['news']['rows'])} headlines, {len(payload['intraday']['rows'])} intraday rows over {len(payload['intraday']['days'])} sessions")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
