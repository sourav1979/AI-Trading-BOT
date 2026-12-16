"""In-memory stand-in for the Worker's /api/predictor routes (tests and offline runs). Records every write."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ai_agent import state
from ai_agent.worker_client import READ_PATHS, WRITE_PATHS, WorkerError


class MockWorker:
    def __init__(self, fixture: dict[str, Any] | str | Path, fail: set[str] | None = None):
        self.fx = json.loads(Path(fixture).read_text(encoding="utf-8")) if isinstance(fixture, (str, Path)) else fixture
        self.fail = fail or set()
        self.writes: list[tuple[str, Any]] = []
        self.calls: list[str] = []

    def post(self, path: str, payload: dict[str, Any] | None = None) -> Any:
        payload = payload or {}
        self.calls.append(path)
        if path not in READ_PATHS | WRITE_PATHS:
            raise WorkerError(f"refused: {path} is outside the prediction engine's allowed endpoints")
        if path in self.fail or "*" in self.fail:
            state.update(worker_ok=False, worker_error=f"{path} → HTTP 503: simulated outage")
            raise WorkerError(f"{path} → HTTP 503: simulated outage", 503)
        state.stamp("last_d1_write" if path in WRITE_PATHS else "last_d1_read")
        state.update(worker_ok=True, worker_error=None)
        if path == "/api/predictor/ping":
            return {"ok": True}
        if path.startswith("/api/predictor/learning/"):
            operation = path.rsplit("/", 1)[-1]
            if operation == "catalog":
                return {"datasets": ["rag_documents", "model_metrics"], "mode": "READ_ONLY"}
            if operation == "knowledge":
                offset, limit = payload.get("offset", 0), payload.get("limit", 100)
                rows = self.fx.get("knowledge", [])
                return {"rows": rows[offset:offset + limit], "nextOffset": offset + limit if len(rows) > offset + limit else None}
            if operation == "context":
                return {"mode": "READ_ONLY_REFERENCE"}
            if operation == "search":
                return {"memories": []}
            return {"rows": [], "nextOffset": None}
        if path == "/api/predictor/data/daily":
            since = payload.get("since", "0000-00-00")
            return {"symbol": payload["symbol"], "rows": [r for r in self.fx["daily"].get(payload["symbol"], []) if r["date"] > since]}
        if path == "/api/predictor/data/chain-daily":
            since = payload.get("since", "0000-00-00")
            return {k: [r for r in self.fx[k] if r["trade_date"] > since] for k in ("near", "all", "atm")}
        if path == "/api/predictor/data/intraday":
            since = payload.get("since", "0000")
            return {"symbol": payload["symbol"], "rows": [r for r in self.fx.get("intraday", {}).get(payload["symbol"], []) if r["ts"] > since], "limit": 20000}
        if path == "/api/predictor/data/news":
            since = payload.get("since", "0000")
            return {"rows": [r for r in self.fx.get("news", []) if r["published_at"] > since], "limit": 2000}
        if path == "/api/predictor/data/chart":
            return self.fx.get("chart", {"sessionDate": None, "consensus": {"up": 0, "down": 0, "sideways": 0}, "frames": []})
        if path == "/api/predictor/data/latest":
            d = self.fx["daily"]
            return {"nifty1m": None, "vix1m": None, "globalQuotes": [], "holidays": [], **self.fx.get("latest", {}),
                    "niftyDaily": d["NIFTY"][-1]["date"] if d.get("NIFTY") else None, "vixDaily": d["INDIAVIX"][-1]["date"] if d.get("INDIAVIX") else None,
                    "chainEod": self.fx["near"][-1]["trade_date"] if self.fx.get("near") else None, "chainIntraday": None}
        self.writes.append((path, payload))
        return {"ok": True, "duplicate": False}
