"""Signed HTTPS client for laptop → Worker calls. Signature = hex(HMAC-SHA256(secret, f"{ts}.{path}.{body}")),
the same scheme as vps/lib/worker-client.mjs, but with PREDICTOR_HMAC_SECRET.

Only /api/predictor/* paths are allowed here: the engine has no way to call broker, gateway, ingest or trade routes."""
from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any

import requests

from . import state
from .config import WorkerSettings, worker_settings

ALLOWED_PREFIX = "/api/predictor/"
READ_PATHS = {"/api/predictor/ping", "/api/predictor/data/daily", "/api/predictor/data/chain-daily", "/api/predictor/data/intraday",
              "/api/predictor/data/latest", "/api/predictor/data/news", "/api/predictor/data/chart", "/api/predictor/data/intel",
              "/api/predictor/retrain/claim"}
WRITE_PATHS = {"/api/predictor/predictions", "/api/predictor/metrics", "/api/predictor/status",
               "/api/predictor/infer/claim", "/api/predictor/infer/result"}
READ_PATHS |= {f"/api/predictor/learning/{operation}" for operation in ("catalog", "read", "knowledge", "search", "context")}


class WorkerError(RuntimeError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class WorkerClient:
    def __init__(self, cfg: WorkerSettings | None = None, session: requests.Session | None = None, timeout: float = 25.0, retries: int = 3):
        self.cfg = cfg or worker_settings()
        self.http = session or requests.Session()
        self.timeout = timeout
        self.retries = retries

    def post(self, path: str, payload: dict[str, Any] | None = None) -> Any:
        if not path.startswith(ALLOWED_PREFIX) or path not in READ_PATHS | WRITE_PATHS:
            raise WorkerError(f"refused: {path} is outside the prediction engine's allowed endpoints")
        body = json.dumps(payload or {}, separators=(",", ":"))
        last: Exception | None = None
        for attempt in range(1, self.retries + 1):
            ts = str(int(time.time() * 1000))
            sig = hmac.new(self.cfg.secret.encode(), f"{ts}.{path}.{body}".encode(), hashlib.sha256).hexdigest()
            try:
                r = self.http.post(self.cfg.url + path, data=body, timeout=self.timeout, headers={
                    "Content-Type": "application/json", "X-ATB-Timestamp": ts, "X-ATB-Signature": sig, "X-ATB-Host": self.cfg.host,
                })
            except requests.RequestException as e:
                last = WorkerError(f"{path}: network error: {e}")
            else:
                if r.ok:
                    state.stamp("last_d1_write" if path in WRITE_PATHS else "last_d1_read")
                    state.update(worker_ok=True, worker_error=None)
                    return r.json() if r.text else None
                text = r.text[:300]
                last = WorkerError(f"{path} → HTTP {r.status_code}: {text}", r.status_code)
                if r.status_code in (400, 401, 403, 404):   # not retryable
                    break
            if attempt < self.retries:
                time.sleep(min(2 ** attempt, 10))
        state.update(worker_ok=False, worker_error=str(last))
        raise last  # type: ignore[misc]


def make_client():
    """The real signed client, or — when ATB_MOCK_FIXTURE points at a fixture file (tests only) — the in-memory mock."""
    import os
    fixture = os.environ.get("ATB_MOCK_FIXTURE")
    if fixture:
        from .tests.mock_worker import MockWorker
        return MockWorker(fixture, fail=set(filter(None, os.environ.get("ATB_MOCK_FAIL", "").split(","))))
    return WorkerClient()
