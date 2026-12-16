"""Writes the parity fixture for the Worker's option-chain port (worker/src/engine/chain.ts).

Reads the raw chain rows for recent sessions from the Worker's chain route (read-only: the same call the laptop sync makes),
computes the chain rows the way the sync does (ai_agent/data_store.py, implied_vol and atm_iv), and writes the raw rows with the
Python results. NaN and infinity are written as null.

    models\\.venv\\Scripts\\python -m ai_agent.chain_fixture worker\\test\\fixtures\\chain-parity.json
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import sqlite3

from .data_store import DB_PATH, atm_iv
from .inference_poller import to_jsonable

SINCE_DAYS = 40


def build(client) -> dict:
    from datetime import date, timedelta

    since = (date.today() - timedelta(days=SINCE_DAYS)).isoformat()
    res = client.post("/api/predictor/data/chain-daily", {"since": since})
    all_by_day = {r["trade_date"]: r for r in res["all"]}
    atm_by_day: dict[str, list] = {}
    for r in res["atm"]:
        atm_by_day.setdefault(r["trade_date"], []).append(r)
    con = sqlite3.connect(DB_PATH)
    dailyClose = {d: c for d, c in con.execute("SELECT date, close FROM daily WHERE symbol = 'NIFTY'")}
    con.close()
    rows = []
    for r in res["near"]:
        ce, pe = r.get("ce_oi"), r.get("pe_oi")
        if not ce or not pe or ce <= 0 or pe <= 0:
            continue
        spot = r.get("underlying_price") or dailyClose.get(r["trade_date"])
        a = all_by_day.get(r["trade_date"], {})
        iv = atm_iv(atm_by_day.get(r["trade_date"], []), spot, r["trade_date"], r["expiry"])
        rows.append({"trade_date": r["trade_date"], "expiry": r["expiry"], "underlying_price": spot, "ce_oi": ce, "pe_oi": pe,
                     "ce_chg_oi": r.get("ce_chg_oi"), "pe_chg_oi": r.get("pe_chg_oi"), "ce_vol": r.get("ce_vol"), "pe_vol": r.get("pe_vol"),
                     "ce_oi_all": a.get("ce_oi_all"), "pe_oi_all": a.get("pe_oi_all"), "atm_iv": iv})
    return {
        "since": since,
        "near": res["near"],
        "all": res["all"],
        "atm": res["atm"],
        "dailyClose": {r["trade_date"]: dailyClose.get(r["trade_date"]) for r in res["near"] if dailyClose.get(r["trade_date"]) is not None},
        "expected": to_jsonable(rows),
    }


def main(argv: list[str]) -> int:
    from .worker_client import make_client

    out = Path(argv[0]) if argv else Path("worker/test/fixtures/chain-parity.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = build(make_client())
    out.write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    withiv = sum(1 for r in payload["expected"] if r["atm_iv"] is not None)
    print(f"wrote {out}: {len(payload['expected'])} chain rows ({withiv} with ATM IV)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
