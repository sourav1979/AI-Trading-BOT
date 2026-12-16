"""Writes the parity fixture for the Worker's daily feature port (worker/src/engine/daily-features.ts).

Reads the recorded NIFTY and INDIAVIX daily bars and the option-chain rows from the local cache, runs features.build_features
(the Python reference), and writes the inputs together with the expected feature values. NaN and infinity are written as null.

    models\\.venv\\Scripts\\python -m ai_agent.feature_fixture worker\\test\\fixtures\\daily-features-parity.json
"""
from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from .data_store import DB_PATH
from .features import CHAIN_FEATURES, build_features

CHAIN_COLUMNS = ["ce_oi", "pe_oi", "ce_chg_oi", "pe_chg_oi", "ce_vol", "pe_vol", "ce_oi_all", "pe_oi_all", "atm_iv"]


def _clean(values) -> list:
    out = []
    for v in values:
        f = float(v)
        out.append(None if not np.isfinite(f) else f)
    return out


def build(con: sqlite3.Connection) -> dict:
    nifty = pd.read_sql_query("SELECT date, open, high, low, close FROM daily WHERE symbol = 'NIFTY' ORDER BY date", con, parse_dates=["date"]).set_index("date")
    vix = pd.read_sql_query("SELECT date, close FROM daily WHERE symbol = 'INDIAVIX' ORDER BY date", con, parse_dates=["date"]).set_index("date")
    chain = pd.read_sql_query(f"SELECT trade_date, {', '.join(CHAIN_COLUMNS)} FROM chain_daily ORDER BY trade_date", con, parse_dates=["trade_date"]).set_index("trade_date")
    X = build_features(nifty, vix, chain)
    names = list(X.columns)
    return {
        "dates": [d.date().isoformat() for d in nifty.index],
        "nifty": {c: _clean(nifty[c]) for c in ["open", "high", "low", "close"]},
        "vix": _clean(vix["close"].reindex(nifty.index)),
        "chain": {"dates": [d.date().isoformat() for d in chain.index], **{c: _clean(chain[c]) for c in CHAIN_COLUMNS}},
        "features": names,
        "expected": {c: _clean(X[c]) for c in names},
        "chainFeatures": CHAIN_FEATURES,
    }


def main(argv: list[str]) -> int:
    out = Path(argv[0]) if argv else Path("worker/test/fixtures/daily-features-parity.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    try:
        payload = build(con)
    finally:
        con.close()
    out.write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    print(f"wrote {out} ({len(payload['dates'])} sessions, {len(payload['features'])} features)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
