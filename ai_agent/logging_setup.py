"""Rotating, structured log files with IST timestamps: ai_agent, prediction, model_health, errors."""
from __future__ import annotations

import json
import logging
from logging.handlers import RotatingFileHandler

from .config import LOG_DIR, now_ist

_configured: set[str] = set()


class IstJsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {"ts": now_ist().isoformat(timespec="seconds"), "level": record.levelname, "logger": record.name, "msg": record.getMessage()}
        extra = getattr(record, "fields", None)
        if extra:
            entry.update(extra)
        if record.exc_info:
            entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(entry, default=str, ensure_ascii=False)


def _handler(filename: str, level: int) -> RotatingFileHandler:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    h = RotatingFileHandler(LOG_DIR / filename, maxBytes=2_000_000, backupCount=5, encoding="utf-8")
    h.setLevel(level)
    h.setFormatter(IstJsonFormatter())
    return h


def get_logger(name: str) -> logging.Logger:
    """name: 'ai_agent' | 'prediction' | 'model_health'. Every logger also sends ERROR+ to errors.log."""
    log = logging.getLogger(f"atb.{name}")
    if name in _configured:
        return log
    log.setLevel(logging.INFO)
    log.propagate = False
    log.addHandler(_handler(f"{name}.log", logging.INFO))
    log.addHandler(_handler("errors.log", logging.ERROR))
    _configured.add(name)
    return log


def event(log: logging.Logger, level: int, msg: str, exc_info=None, **fields) -> None:
    log.log(level, msg, extra={"fields": fields}, exc_info=exc_info)
