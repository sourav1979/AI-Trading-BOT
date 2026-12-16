"""Local cache of market data fetched through the Worker (data/local_cache/market.db).

Only new days are requested; every row is validated before it is cached, and nothing missing is filled in.
ATM implied volatility is derived here from EOD settle prices (Black-Scholes, r = 6.5%, q = 0) because the
bhavcopy has no IV column."""
from __future__ import annotations

import math
import sqlite3
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import brentq
from scipy.stats import norm

from . import news as news_mod
from .config import CACHE_DIR, IST, now_ist, settings
from .worker_client import WorkerClient, WorkerError
from .learning_access import LearningAccess

DB_PATH = CACHE_DIR / "market.db"
SYMBOL_BANDS = {"NIFTY": (5_000, 60_000), "INDIAVIX": (5, 100)}
RISK_FREE = 0.065


def connect() -> sqlite3.Connection:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.executescript("""
        CREATE TABLE IF NOT EXISTS daily (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY (symbol, date));
        CREATE TABLE IF NOT EXISTS chain_daily (trade_date TEXT PRIMARY KEY, expiry TEXT, underlying_price REAL, ce_oi REAL, pe_oi REAL,
            ce_chg_oi REAL, pe_chg_oi REAL, ce_vol REAL, pe_vol REAL, ce_oi_all REAL, pe_oi_all REAL, atm_iv REAL);
        CREATE TABLE IF NOT EXISTS sync_log (at TEXT, dataset TEXT, fetched INTEGER, rejected INTEGER, detail TEXT);
        CREATE TABLE IF NOT EXISTS intraday_1m (symbol TEXT, ts TEXT, open REAL, high REAL, low REAL, close REAL, PRIMARY KEY (symbol, ts)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS news (id TEXT PRIMARY KEY, published_at TEXT, fetched_at TEXT, source TEXT, title TEXT, summary TEXT) WITHOUT ROWID;
    """)
    return con


INTRADAY_PAGE = 20_000      # rows per /data/intraday request (the Worker's page size)
INTRADAY_MAX_PAGES = 80     # ≈1.6M rows — far more than 5 years of NIFTY minutes; stops a runaway loop
NEWS_PAGE = 2000            # rows per /data/news request (the Worker's page size)
NEWS_MAX_PAGES = 50
NEWS_REREAD_DAYS = 3        # Google News surfaces stories a few days after publication; re-read so late arrivals are cached


def valid_minute(symbol: str, r: dict[str, Any]) -> bool:
    """ts is the candle start as an IST ISO string ('2026-10-12T09:15:00+05:30'), inside the 09:15–15:29 session."""
    try:
        o, h, l, c = (float(r[k]) for k in ("open", "high", "low", "close"))
        ts = str(r["ts"])
        date.fromisoformat(ts[:10])
        m = int(ts[11:13]) * 60 + int(ts[14:16])
    except (KeyError, TypeError, ValueError):
        return False
    lo, hi = SYMBOL_BANDS.get(symbol, (0, math.inf))
    return (all(map(math.isfinite, (o, h, l, c))) and lo <= c <= hi and h >= max(o, c) - 1e-6 and l <= min(o, c) + 1e-6 and l > 0
            and 9 * 60 + 15 <= m < 15 * 60 + 30)


def valid_daily(symbol: str, r: dict[str, Any]) -> bool:
    try:
        o, h, l, c = (float(r[k]) for k in ("open", "high", "low", "close"))
        date.fromisoformat(str(r["date"]))
    except (KeyError, TypeError, ValueError):
        return False
    lo, hi = SYMBOL_BANDS.get(symbol, (0, math.inf))
    return all(map(math.isfinite, (o, h, l, c))) and lo <= c <= hi and h >= max(o, c) - 1e-6 and l <= min(o, c) + 1e-6 and l > 0


def _bs_price(s: float, k: float, t: float, vol: float, call: bool) -> float:
    d1 = (math.log(s / k) + (RISK_FREE + 0.5 * vol * vol) * t) / (vol * math.sqrt(t))
    d2 = d1 - vol * math.sqrt(t)
    if call:
        return s * norm.cdf(d1) - k * math.exp(-RISK_FREE * t) * norm.cdf(d2)
    return k * math.exp(-RISK_FREE * t) * norm.cdf(-d2) - s * norm.cdf(-d1)


def implied_vol(price: float, s: float, k: float, t: float, call: bool) -> float | None:
    if not (price and price > 0 and s > 0 and t > 0):
        return None
    intrinsic = max(0.0, s - k * math.exp(-RISK_FREE * t)) if call else max(0.0, k * math.exp(-RISK_FREE * t) - s)
    if price <= intrinsic + 1e-6:
        return None
    try:
        return brentq(lambda v: _bs_price(s, k, t, v, call) - price, 1e-3, 3.0, maxiter=100)
    except (ValueError, RuntimeError):
        return None


def atm_iv(rows: list[dict[str, Any]], spot: float | None, trade_date: str, expiry: str | None) -> float | None:
    """Mean of call and put IV at the strike nearest spot. None if the inputs are incomplete or expiry is today."""
    if not rows or not spot or not expiry:
        return None
    t = (date.fromisoformat(expiry) - date.fromisoformat(trade_date)).days / 365
    if t < 1 / 365:
        return None
    strike = min({r["strike"] for r in rows}, key=lambda k: abs(k - spot))
    ivs = []
    for r in rows:
        if r["strike"] != strike:
            continue
        price = r.get("settle") or r.get("close")
        iv = implied_vol(float(price), spot, strike, t, r["option_type"] == "CE") if price else None
        if iv:
            ivs.append(iv)
    return round(float(np.mean(ivs)) * 100, 3) if ivs else None


@dataclass
class SyncResult:
    fetched: dict[str, int] = field(default_factory=dict)
    rejected: dict[str, int] = field(default_factory=dict)
    latest: dict[str, Any] = field(default_factory=dict)


class DataStore:
    def __init__(self, client: WorkerClient):
        self.client = client
        self.learning = LearningAccess(client)
        self.con = connect()

    def close(self) -> None:
        self.con.close()

    def _max(self, sql: str, *args) -> str | None:
        return self.con.execute(sql, args).fetchone()[0]

    def _log(self, dataset: str, fetched: int, rejected: int, detail: str = "") -> None:
        self.con.execute("INSERT INTO sync_log VALUES (?, ?, ?, ?, ?)", (now_ist().isoformat(timespec="seconds"), dataset, fetched, rejected, detail))

    def sync(self) -> SyncResult:
        """Fetches only days after the cached ones (re-reads the last week so corrected candles replace old ones)."""
        out = SyncResult()
        for symbol in ("NIFTY", "INDIAVIX"):
            last = self._max("SELECT MAX(date) FROM daily WHERE symbol = ?", symbol)
            since = (date.fromisoformat(last) - timedelta(days=7)).isoformat() if last else None
            res = self.client.post("/api/predictor/data/daily", {"symbol": symbol, **({"since": since} if since else {})})
            ok = [r for r in res["rows"] if valid_daily(symbol, r)]
            self.con.executemany("INSERT OR REPLACE INTO daily VALUES (?, ?, ?, ?, ?, ?, ?)",
                                 [(symbol, r["date"], r["open"], r["high"], r["low"], r["close"], r.get("volume")) for r in ok])
            out.fetched[symbol], out.rejected[symbol] = len(ok), len(res["rows"]) - len(ok)
            self._log(symbol, len(ok), out.rejected[symbol])

        last = self._max("SELECT MAX(trade_date) FROM chain_daily")
        since = (date.fromisoformat(last) - timedelta(days=5)).isoformat() if last else None
        res = self.client.post("/api/predictor/data/chain-daily", {"since": since} if since else {})
        all_by_day = {r["trade_date"]: r for r in res["all"]}
        atm_by_day: dict[str, list] = {}
        for r in res["atm"]:
            atm_by_day.setdefault(r["trade_date"], []).append(r)
        rows, rejected = [], 0
        for r in res["near"]:
            ce, pe = r.get("ce_oi"), r.get("pe_oi")
            if not ce or not pe or ce <= 0 or pe <= 0:
                rejected += 1
                continue
            spot = r.get("underlying_price") or self._max("SELECT close FROM daily WHERE symbol = 'NIFTY' AND date = ?", r["trade_date"])
            a = all_by_day.get(r["trade_date"], {})
            rows.append((r["trade_date"], r["expiry"], spot, ce, pe, r.get("ce_chg_oi"), r.get("pe_chg_oi"), r.get("ce_vol"), r.get("pe_vol"),
                         a.get("ce_oi_all"), a.get("pe_oi_all"), atm_iv(atm_by_day.get(r["trade_date"], []), spot, r["trade_date"], r["expiry"])))
        self.con.executemany("INSERT OR REPLACE INTO chain_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
        out.fetched["chain"], out.rejected["chain"] = len(rows), rejected
        self._log("chain", len(rows), rejected)

        out.fetched["NIFTY_1m"], out.rejected["NIFTY_1m"] = self.sync_intraday("NIFTY")
        try:   # news is an optional input: a failed news sync leaves the news features missing, never blocks a forecast
            out.fetched["news"], out.rejected["news"] = self.sync_news()
        except WorkerError as e:
            self._log("news", 0, 0, f"failed: {e}")

        out.latest = self.client.post("/api/predictor/data/latest", {})
        try:
            research = self.learning.refresh()
            out.fetched["knowledge"] = research["knowledge_documents"]
        except Exception as e:  # Keep the last complete reference; never invent a successful sync.
            self._log("learning_reference", 0, 0, f"failed: {e}")
        out.latest["learningAccess"] = self.learning.provenance()
        self.con.commit()
        return out

    def sync_intraday(self, symbol: str) -> tuple[int, int]:
        """1-minute bars, paged. Re-reads from the start of the last cached day so today's newer bars replace old ones."""
        last = self._max("SELECT MAX(ts) FROM intraday_1m WHERE symbol = ?", symbol)
        since = f"{last[:10]}T00:00" if last else None
        fetched = rejected = 0
        for _ in range(INTRADAY_MAX_PAGES):
            res = self.client.post("/api/predictor/data/intraday", {"symbol": symbol, **({"since": since} if since else {})})
            rows = res.get("rows") or []
            ok = [r for r in rows if valid_minute(symbol, r)]
            self.con.executemany("INSERT OR REPLACE INTO intraday_1m VALUES (?, ?, ?, ?, ?, ?)",
                                 [(symbol, r["ts"], r["open"], r["high"], r["low"], r["close"]) for r in ok])
            fetched, rejected = fetched + len(ok), rejected + len(rows) - len(ok)
            if len(rows) < int(res.get("limit") or INTRADAY_PAGE):
                break
            since = rows[-1]["ts"]
            self.con.commit()
        self._log(f"{symbol}_1m", fetched, rejected)
        return fetched, rejected

    def sync_news(self) -> tuple[int, int]:
        """Headlines by published_at, paged; re-reads the last few days so late arrivals and corrected times are cached."""
        last = self._max("SELECT MAX(published_at) FROM news")
        since = (datetime.fromisoformat(last.replace("Z", "+00:00")) - timedelta(days=NEWS_REREAD_DAYS)).strftime("%Y-%m-%dT%H:%M:%S.000Z") if last else None
        fetched = rejected = 0
        for _ in range(NEWS_MAX_PAGES):
            res = self.client.post("/api/predictor/data/news", {"since": since} if since else {})
            rows = res.get("rows") or []
            ok = [r for r in rows if r.get("id") and r.get("title") and r.get("published_at")]
            self.con.executemany("INSERT OR REPLACE INTO news VALUES (?, ?, ?, ?, ?, ?)",
                                 [(r["id"], r["published_at"], r.get("fetched_at"), r.get("source") or "", r["title"], r.get("summary")) for r in ok])
            fetched, rejected = fetched + len(ok), rejected + len(rows) - len(ok)
            if len(rows) < int(res.get("limit") or NEWS_PAGE):
                break
            since = rows[-1]["published_at"]
        self._log("news", fetched, rejected)
        self.con.commit()
        return fetched, rejected

    def news(self) -> tuple[pd.DataFrame, pd.Timestamp | None]:
        """Scored headlines (see news.frame) and the time the feed history starts (first fetch, IST)."""
        rows = self.con.execute("SELECT published_at, fetched_at, source, title FROM news").fetchall()
        first = self._max("SELECT MIN(fetched_at) FROM news")
        return news_mod.frame(rows), (pd.Timestamp(first).tz_convert(IST) if first else None)

    def daily(self, symbol: str) -> pd.DataFrame:
        df = pd.read_sql_query("SELECT date, open, high, low, close, volume FROM daily WHERE symbol = ? ORDER BY date", self.con, params=(symbol,))
        df["date"] = pd.to_datetime(df["date"])
        return df.set_index("date")

    def intraday(self, symbol: str, day: str | None = None) -> pd.DataFrame:
        """Session 1-minute bars: columns day ('YYYY-MM-DD'), m (IST minute of day), open, high, low, close."""
        sql, args = "SELECT ts, open, high, low, close FROM intraday_1m WHERE symbol = ?", [symbol]
        if day:
            sql, args = sql + " AND ts >= ? AND ts < ?", args + [day, f"{day}T99"]
        df = pd.read_sql_query(sql + " ORDER BY ts", self.con, params=args)
        df["day"] = df["ts"].str.slice(0, 10)
        df["m"] = df["ts"].str.slice(11, 13).astype(int) * 60 + df["ts"].str.slice(14, 16).astype(int)
        return df.drop(columns="ts")

    def chain(self) -> pd.DataFrame:
        df = pd.read_sql_query("SELECT * FROM chain_daily ORDER BY trade_date", self.con)
        df["trade_date"] = pd.to_datetime(df["trade_date"])
        return df.set_index("trade_date")


def _parse_ts(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        d = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=IST)
    except ValueError:
        return None


def trading_days_between(a: date, b: date, holidays: set[str]) -> int:
    """Trading sessions strictly after a up to and including b."""
    n, d = 0, a
    while d < b:
        d += timedelta(days=1)
        if d.weekday() < 5 and d.isoformat() not in holidays:
            n += 1
    return n


def last_completed_session(now: datetime, holidays: set[str]) -> date:
    d = now.date()
    if not (d.weekday() < 5 and d.isoformat() not in holidays and now.hour * 60 + now.minute >= 15 * 60 + 45):
        d -= timedelta(days=1)
    while d.weekday() >= 5 or d.isoformat() in holidays:
        d -= timedelta(days=1)
    return d


def is_trading_day(d: date, holidays: set[str]) -> bool:
    return d.weekday() < 5 and d.isoformat() not in holidays


def freshness(latest: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """Per-input freshness. 'missing' lists inputs that are absent or stale — affected outputs are marked DEGRADED."""
    cfg = settings("freshness")
    now = now or now_ist()
    holidays = set(latest.get("holidays") or [])
    expected = last_completed_session(now, holidays)
    items: dict[str, dict[str, Any]] = {}

    def daily_item(key: str, value: str | None, max_lag: int):
        if not value:
            items[key] = {"ok": False, "last": None, "reason": "no data"}
            return
        lag = trading_days_between(date.fromisoformat(value), expected, holidays)
        items[key] = {"ok": lag <= max_lag, "last": value, "lag_sessions": lag, **({} if lag <= max_lag else {"reason": f"{lag} session(s) behind"})}

    daily_item("nifty_daily", latest.get("niftyDaily"), cfg["daily_max_lag_days"])
    daily_item("vix_daily", latest.get("vixDaily"), cfg["daily_max_lag_days"])
    daily_item("option_chain_eod", latest.get("chainEod"), cfg["chain_max_lag_days"])

    market_open = is_trading_day(now.date(), holidays) and 9 * 60 + 15 <= now.hour * 60 + now.minute <= 15 * 60 + 30
    # Only the live NIFTY price is used (as the range anchor); the models use daily VIX, so no live-VIX check.
    for key, src in (("nifty_live", "nifty1m"),):
        bar = latest.get(src) or {}
        ts = _parse_ts(bar.get("ts"))
        age = (now - ts).total_seconds() / 60 if ts else None
        if not market_open:
            items[key] = {"ok": True, "last": bar.get("ts"), "note": "market closed — not required"}
        else:
            ok = age is not None and age <= cfg["intraday_max_age_min"]
            items[key] = {"ok": ok, "last": bar.get("ts"), "age_min": None if age is None else round(age, 1), **({} if ok else {"reason": "stale or missing"})}
    quotes = latest.get("globalQuotes") or []
    # Context only (history too short to be a model input). The VPS stores a quote only when it changed, and oil, gold
    # and DXY trade nearly round the clock on weekdays, so the newest quote of any instrument shows the feed is alive.
    g_last = max((q["ts"] for q in quotes), default=None)
    g_ts = _parse_ts(g_last)
    g_age = (now - g_ts).total_seconds() / 60 if g_ts else None
    g_note = "context only — not a model input yet"
    if now.astimezone(timezone.utc).weekday() >= 5:
        items["global_markets"] = {"ok": True, "last": g_last, "note": f"weekend — global markets closed; {g_note}"}
    else:
        g_ok = g_age is not None and g_age <= cfg.get("global_max_age_min", 60)
        items["global_markets"] = {"ok": g_ok, "last": g_last, "age_min": None if g_age is None else round(g_age, 1),
                                   **({"note": g_note} if g_ok else {"reason": "no global quote update in the last hour" if g_ts else "no global quotes"})}
    return {"expected_session": expected.isoformat(), "market_open": market_open, "inputs": items,
            "missing": [k for k, v in items.items() if not v["ok"]]}
