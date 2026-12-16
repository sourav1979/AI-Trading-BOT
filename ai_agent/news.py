"""Macro news → sentiment scores, model features and a short analysis for the AI.

Headlines come from the Worker's macro_news_feed (Google News NIFTY/global/Fed/RBI queries plus RBI and Fed press
releases). Each headline gets a deterministic finance-lexicon score in [-1, 1] from the point of view of Indian
equities: "crude rises", "yields jump" or "inflation rises" are negative, "crude falls" or "inflation eases" positive.

No look-ahead: the daily row for session t uses headlines published after the previous session's close (15:30 IST)
up to t's close; an intraday row at minute m uses headlines published after the previous close and before m.
Before the first fetch the feed history is incomplete, so those rows stay NaN (missing), never 0."""
from __future__ import annotations

import re
from datetime import timedelta
from typing import Any

import numpy as np
import pandas as pd

from .config import IST

DAILY_FEATURES = ["news_n", "news_sent", "news_sent_india", "news_sent_global", "news_neg_share", "news_sent_3d"]
INTRADAY_FEATURES = ["news_n", "news_sent", "news_sent_60"]
CLOSE_MIN = 15 * 60 + 30

POS = {"rally", "rallies", "rallied", "surge", "surges", "surged", "soar", "soars", "soared", "jump", "jumps", "jumped", "gain", "gains", "gained",
       "rise", "rises", "rising", "rose", "climb", "climbs", "climbed", "higher", "high", "highs", "bullish", "upbeat", "rebound", "rebounds",
       "recover", "recovers", "recovery", "boost", "boosts", "strong", "stronger", "beat", "beats", "upgrade", "upgrades", "inflow", "inflows",
       "optimism", "optimistic", "ease", "eases", "eased", "easing", "cool", "cools", "cooling", "cut", "cuts", "stimulus", "outperform",
       "outperforms", "outshines", "advance", "advances", "positive", "record", "buy", "buying", "green", "relief", "steady", "robust", "dovish"}
NEG = {"fall", "falls", "fell", "falling", "slip", "slips", "slipped", "slump", "slumps", "plunge", "plunges", "plunged", "tank", "tanks", "tanked",
       "crash", "crashes", "drop", "drops", "dropped", "decline", "declines", "declined", "lower", "low", "loss", "losses", "selloff", "sell-off",
       "bearish", "weak", "weaker", "fear", "fears", "worry", "worries", "concern", "concerns", "outflow", "outflows", "selling", "downgrade",
       "downgrades", "miss", "misses", "recession", "war", "tension", "tensions", "tariff", "tariffs", "sanction", "sanctions", "hike", "hikes",
       "volatile", "volatility", "uncertainty", "crisis", "default", "slowdown", "red", "drag", "drags", "dragged", "sinks", "sink", "tumble",
       "tumbles", "underperform", "negative", "pressure", "risk", "risks", "turmoil", "escalation", "attack", "panic", "hawkish", "tighten",
       "tightens", "tightening", "pinch", "costly"}
# Subjects whose rise is bad for Indian equities: a direction word next to them flips sign.
INVERSE = {"crude", "oil", "brent", "wti", "inflation", "yield", "yields", "dollar", "vix", "unemployment", "jobless", "cpi", "wpi",
           "rate", "rates", "repo", "mortgage", "borrowing", "costs", "cost", "treasury"}
# Only plain up/down movement words flip next to those subjects ("crude rises" is bad, "crude falls" good); words that
# already say which way is good ("inflation eases", "oil supply fears") keep their sign.
MOVES = {"rise", "rises", "rising", "rose", "jump", "jumps", "jumped", "surge", "surges", "surged", "soar", "soars", "soared", "climb", "climbs",
         "climbed", "higher", "high", "highs", "gain", "gains", "gained", "advance", "advances", "fall", "falls", "fell", "falling", "drop", "drops",
         "dropped", "decline", "declines", "declined", "slip", "slips", "slipped", "slump", "slumps", "plunge", "plunges", "plunged", "lower", "low",
         "tumble", "tumbles", "sink", "sinks", "crash", "crashes"}
WORD = re.compile(r"[a-z]+")


def score(title: str) -> float:
    """Lexicon sentiment of one headline in [-1, 1] (0 = neutral or no signal)."""
    text = re.sub(r"\s+-\s+[^-]{2,60}$", "", title).lower()   # drop Google News' " - Publisher"
    words = WORD.findall(re.sub(r"sell[\s-]off", "selloff", text).replace("-", " "))
    pos = neg = 0
    for i, w in enumerate(words):
        s = 1 if w in POS else -1 if w in NEG else 0
        if not s:
            continue
        near = words[max(0, i - 4):i + 3]
        if w in MOVES and any(n in INVERSE for n in near):
            s = -s
        if i and words[i - 1] in ("no", "not", "without"):
            s = -s
        pos, neg = pos + (s > 0), neg + (s < 0)
    return 0.0 if pos + neg == 0 else (pos - neg) / (pos + neg)


def bucket(source: str) -> str:
    return "india" if source in ("google-news:nifty", "rbi", "google-news:rbi") else "global"


def frame(rows: list[tuple]) -> pd.DataFrame:
    """rows = (published_at, fetched_at, source, title) → DataFrame with IST timestamp `ts`, `sent`, `bucket`."""
    df = pd.DataFrame(rows, columns=["published_at", "fetched_at", "source", "title"])
    if df.empty:
        return df.assign(ts=pd.Series(dtype="datetime64[ns, Asia/Kolkata]"), sent=pd.Series(dtype=float), bucket=pd.Series(dtype=str))
    ts = pd.to_datetime(df["published_at"].fillna(df["fetched_at"]), utc=True, errors="coerce", format="ISO8601")
    df = df.assign(ts=ts.dt.tz_convert(IST)).dropna(subset=["ts"])
    df["sent"] = df["title"].map(score)
    df["bucket"] = df["source"].map(bucket)
    return df.sort_values("ts").reset_index(drop=True)


def session_close(day: pd.Timestamp) -> pd.Timestamp:
    return pd.Timestamp(day.date(), tz=IST) + timedelta(minutes=CLOSE_MIN)


def _agg(g: pd.DataFrame) -> dict[str, float]:
    if g.empty:
        return {"news_n": 0.0, "news_sent": np.nan, "news_sent_india": np.nan, "news_sent_global": np.nan, "news_neg_share": np.nan}
    signal = g[g["sent"] != 0]
    by = lambda b: signal.loc[signal["bucket"] == b, "sent"].mean() if (signal["bucket"] == b).any() else np.nan
    return {"news_n": float(np.log1p(len(g))), "news_sent": signal["sent"].mean() if len(signal) else 0.0,
            "news_sent_india": by("india"), "news_sent_global": by("global"), "news_neg_share": float((g["sent"] < 0).mean())}


def daily_features(news: pd.DataFrame, sessions: pd.DatetimeIndex, history_start: pd.Timestamp | None) -> pd.DataFrame:
    """One row per session date: headlines in (previous close, this close]. NaN before the feed history starts."""
    out = pd.DataFrame(np.nan, index=sessions, columns=DAILY_FEATURES)
    if news.empty or history_start is None or not len(sessions):
        return out
    closes = [session_close(d) for d in sessions]
    ts = news["ts"].dt.tz_convert("UTC").dt.tz_localize(None).to_numpy()
    utc = lambda x: x.tz_convert("UTC").tz_localize(None).to_datetime64()
    for i in range(1, len(sessions)):
        lo, hi = closes[i - 1], closes[i]
        if lo < history_start:
            continue
        a, b = np.searchsorted(ts, utc(lo), "right"), np.searchsorted(ts, utc(hi), "right")
        for k, v in _agg(news.iloc[a:b]).items():
            out.iat[i, out.columns.get_loc(k)] = v
    out["news_sent_3d"] = out["news_sent"].rolling(3, min_periods=1).mean()
    out.loc[out["news_n"].isna(), "news_sent_3d"] = np.nan
    return out


def session_window(news: pd.DataFrame, day: str, prev_day: pd.Timestamp | None, history_start: pd.Timestamp | None) -> pd.DataFrame | None:
    """Headlines from the previous session's close to this session's close, or None when the history does not cover it."""
    if prev_day is None or history_start is None or news.empty:
        return None
    lo = session_close(pd.Timestamp(prev_day))
    if lo < history_start:
        return None
    hi = session_close(pd.Timestamp(day))
    return news[(news["ts"] > lo) & (news["ts"] <= hi)]


def intraday_values(window: pd.DataFrame | None, day: str, t: int) -> dict[str, float]:
    """Features at decision minute t (IST minute of day) from headlines published before t."""
    if window is None:
        return {k: np.nan for k in INTRADAY_FEATURES}
    cut = pd.Timestamp(day, tz=IST) + timedelta(minutes=t)
    g = window[window["ts"] < cut]
    sig = g[g["sent"] != 0]
    last = sig[sig["ts"] >= cut - timedelta(minutes=60)]
    return {"news_n": float(np.log1p(len(g))), "news_sent": sig["sent"].mean() if len(sig) else 0.0,
            "news_sent_60": last["sent"].mean() if len(last) else np.nan}


def analysis(news: pd.DataFrame, now: pd.Timestamp, prev_close: pd.Timestamp | None) -> dict[str, Any] | None:
    """Compact summary for the AI: headline sentiment since the previous session's close, and the strongest movers."""
    if news.empty:
        return None
    lo = prev_close if prev_close is not None else now - timedelta(hours=18)
    g = news[(news["ts"] > lo) & (news["ts"] <= now)]
    prior = news[(news["ts"] > lo - timedelta(days=1)) & (news["ts"] <= lo)]
    a, p = _agg(g), _agg(prior)
    r = lambda v: None if v is None or (isinstance(v, float) and not np.isfinite(v)) else round(float(v), 3)
    def top(negative: bool) -> list[str]:
        side = g[g["sent"] < 0] if negative else g[g["sent"] > 0]
        return [f"{x.ts:%d %b %H:%M} {x.title[:160]} ({x.source}, {x.sent:+.2f})" for x in side.sort_values("sent", ascending=negative).head(3).itertuples()]
    return {
        "window_from": lo.isoformat(timespec="minutes"), "headlines": int(len(g)),
        "sentiment": r(a["news_sent"]), "india": r(a["news_sent_india"]), "global": r(a["news_sent_global"]),
        "negative_share": r(a["news_neg_share"]), "previous_day_sentiment": r(p["news_sent"]),
        "most_negative": top(True), "most_positive": top(False),
        "method": "finance-lexicon score per headline in [-1, 1] for Indian equities (rising crude/yields/inflation count as negative); mean over headlines with a signal",
    }
