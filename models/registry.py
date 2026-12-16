"""Versioned model artifacts in models/trained_models/<model>/ and the production registry.

A candidate becomes production only after its walk-forward evaluation passes (see ai_agent.training.promote);
the previous production artifact is kept so a rollback is always possible."""
from __future__ import annotations

import json
import os
from datetime import datetime
from pathlib import Path
from typing import Any

import joblib

from ai_agent.config import IST, TRAINED_DIR

REGISTRY = TRAINED_DIR / "registry.json"


def new_version(model: str) -> str:
    return f"{model}-{datetime.now(IST):%Y%m%d-%H%M%S}"


def read_registry() -> dict[str, Any]:
    try:
        return json.loads(REGISTRY.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_registry(reg: dict[str, Any]) -> None:
    TRAINED_DIR.mkdir(parents=True, exist_ok=True)
    tmp = REGISTRY.with_suffix(".tmp")
    tmp.write_text(json.dumps(reg, indent=2, default=str), encoding="utf-8")
    os.replace(tmp, REGISTRY)


def artifact_path(model: str, version: str) -> Path:
    return TRAINED_DIR / model / f"{version}.joblib"


def save_candidate(model: str, version: str, obj: Any, meta: dict[str, Any]) -> Path:
    path = artifact_path(model, version)
    path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump({"meta": meta, "obj": obj}, path, compress=3)
    (path.with_suffix(".json")).write_text(json.dumps(meta, indent=2, default=str), encoding="utf-8")
    return path


def promote(model: str, version: str, meta: dict[str, Any]) -> None:
    reg = read_registry()
    prev = reg.get(model, {})
    reg[model] = {"production": version, "previous": prev.get("production"), "promoted_at": datetime.now(IST).isoformat(timespec="seconds"), "meta": meta}
    _write_registry(reg)


def record_rejection(model: str, version: str, reason: str) -> None:
    reg = read_registry()
    entry = reg.setdefault(model, {})
    entry["last_rejected"] = {"version": version, "reason": reason, "at": datetime.now(IST).isoformat(timespec="seconds")}
    _write_registry(reg)


def load_production(model: str) -> tuple[Any, dict[str, Any]]:
    """Raises FileNotFoundError when the model has never been trained/promoted."""
    reg = read_registry().get(model)
    if not reg or not reg.get("production"):
        raise FileNotFoundError(f"{model}: no production model (not trained yet)")
    data = joblib.load(artifact_path(model, reg["production"]))
    return data["obj"], data["meta"]


def prune(model: str, keep: int = 6) -> None:
    """Deletes old candidate files, never the production or previous version."""
    reg = read_registry().get(model, {})
    protected = {reg.get("production"), reg.get("previous")}
    files = sorted((TRAINED_DIR / model).glob("*.joblib"))
    for f in files[:-keep]:
        if f.stem not in protected:
            f.unlink(missing_ok=True)
            f.with_suffix(".json").unlink(missing_ok=True)
