"""Paths, settings and the IST clock. Secrets come only from config/.env; tunables from models/model_configs/*.json."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
TRAINED_DIR = MODELS_DIR / "trained_models"
CONFIG_DIR = MODELS_DIR / "model_configs"
# Overridable so tests run in a scratch directory and never touch the live engine's state, cache or logs.
CACHE_DIR = Path(os.environ.get("ATB_CACHE_DIR") or ROOT / "data" / "local_cache")
LOG_DIR = Path(os.environ.get("ATB_LOG_DIR") or ROOT / "logs")
RUN_DIR = CACHE_DIR / "run"            # pid files, heartbeats, manual-request flags
ENV_FILE = ROOT / "config" / ".env"

IST = ZoneInfo("Asia/Kolkata")
HORIZONS = tuple(range(1, 11))
CLASSES = ("bearish", "sideways", "bullish")   # label 0, 1, 2


def now_ist() -> datetime:
    return datetime.now(IST)


def load_env() -> dict[str, str]:
    out: dict[str, str] = {}
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


@dataclass(frozen=True)
class WorkerSettings:
    url: str
    secret: str
    host: str


def worker_settings() -> WorkerSettings:
    env = load_env()
    url = (os.environ.get("WORKER_URL") or env.get("WORKER_URL", "")).rstrip("/")
    secret = os.environ.get("PREDICTOR_HMAC_SECRET") or env.get("PREDICTOR_HMAC_SECRET", "")
    host = os.environ.get("ATB_HOST_LABEL") or env.get("ATB_HOST_LABEL", "laptop")
    if not url.startswith("https://"):
        raise RuntimeError("WORKER_URL in config/.env must be an https:// URL")
    if not secret:
        raise RuntimeError("PREDICTOR_HMAC_SECRET is missing in config/.env")
    return WorkerSettings(url, secret, host)


DEFAULTS: dict[str, dict] = {
    "schedule": {
        # IST, Mon–Fri on NSE trading days. intraday_every_min applies between intraday_start and intraday_end.
        "pre_market": "08:45",
        "market_open": "09:20",
        "intraday_start": "09:45",
        "intraday_end": "15:15",
        "intraday_every_min": 30,
        "eod_evaluation": "16:00",
        "retrain_weekday": 5,           # Saturday (Mon=0)
        "retrain_time": "10:00",
        "heartbeat_every_min": 15,
    },
    "validity": {
        # How long a forecast stays live on the dashboard before it is marked STALE.
        "PRE_MARKET_min": 60, "MARKET_OPEN_min": 45, "INTRADAY_min": 45, "MANUAL_min": 45, "STARTUP_min": 45,
        "after_close_until": "09:15",   # forecasts made after 15:30 stay valid until the next session opens
    },
    "labels": {
        # Sideways when |log return over h days| < k × σ_daily × √h, σ from the trailing 20-day realised volatility.
        "sideways_k": 0.25,
    },
    "training": {
        "min_train_days": 500,
        "step_days": 21,
        "calibration_frac": 0.2,
        "promotion_tolerance": 0.005,    # candidate log-loss may exceed production by at most this to be promoted
        "significance_t": 1.645,         # a model "beats baseline" only if its log-loss gain is significant (one-sided 5%)
        "n_jobs": 2,                     # keep the laptop responsive
    },
    "intraday": {
        # Today's (0d) models: a sample every step_min from first_decision to last_decision IST, each needing
        # min_bars 1-minute bars of the session. Walk-forward in whole sessions.
        "first_decision": "09:30", "last_decision": "15:15", "step_min": 15, "min_bars": 15,
        "min_train_days": 250, "step_days": 21,
    },
    "freshness": {
        # Trading days an input may lag before predictions using it are DEGRADED.
        "daily_max_lag_days": 1, "chain_max_lag_days": 2, "intraday_max_age_min": 20,
    },
    "monitor": {
        "check_every_sec": 60, "max_restarts_per_hour": 3, "stale_prediction_min": 90,
        "accuracy_window": 40, "accuracy_min_sessions": 3, "accuracy_drop": 0.10,
    },
    # The headline outlook is the next trading day (1d) only; 2–10d stay available per horizon as extra AI context.
    "combiner": {"primary_horizon": 1, "fallback_order": [1]},
    "regime": {
        # Markov-switching (hidden Markov) model on daily returns: k regimes with switching mean and variance.
        "k_regimes": 3, "refit_every_days": 63, "min_train_days": 500, "fit_window": 1000,
        # A regime is HIGH_VOLATILITY when its σ is ≥ this multiple of the calmest regime's σ; otherwise trend
        # regimes need |mean / σ| ≥ trend_sharpe (daily), else SIDEWAYS.
        "high_vol_ratio": 1.6, "trend_sharpe": 0.05,
    },
    "monte_carlo": {"paths": 10000, "seed_from_date": True, "levels_pct": [1.0, 2.0, 3.0]},
}


def settings(name: str) -> dict:
    """Defaults merged with models/model_configs/<name>.json (created on first use so it can be edited)."""
    base = dict(DEFAULTS[name])
    path = CONFIG_DIR / f"{name}.json"
    if path.exists():
        try:
            base.update(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            pass
    else:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(base, indent=2), encoding="utf-8")
    return base
