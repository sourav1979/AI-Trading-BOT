"""Shared read-only research client for every local model. Text stays reference material.

Numerical models keep their validated, causal feature pipeline. This reader makes
all knowledge, D1 research pages and semantic memory available to their orchestration
and records provenance without pretending that downloading prose trains a model.
"""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import Any

from .config import CACHE_DIR


class LearningAccess:
    def __init__(self, client, path: Path | None = None):
        self.client = client
        self.path = path or CACHE_DIR / "learning_reference.json"
        self.snapshot: dict[str, Any] = {}
        self.error: str | None = None
        try:
            self.snapshot = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass

    def refresh(self, force: bool = False) -> dict[str, Any]:
        if not force and self.snapshot and time.time() - self.snapshot.get("fetched_at", 0) < 3600:
            return self.provenance()
        try:
            catalog = self.client.post("/api/predictor/learning/catalog", {})
            notes, offset, seen = [], 0, set()
            while True:
                page = self.client.post("/api/predictor/learning/knowledge", {"offset": offset, "limit": 100})
                rows = page.get("rows")
                if not isinstance(rows, list) or any(not isinstance(r, dict) or not r.get("id") or not isinstance(r.get("text"), str) for r in rows):
                    raise ValueError("invalid knowledge page")
                notes.extend(rows)
                next_offset = page.get("nextOffset")
                if next_offset is None:
                    break
                if not isinstance(next_offset, int) or next_offset <= offset or next_offset in seen or len(notes) > 10000:
                    raise ValueError("invalid knowledge cursor")
                seen.add(offset)
                offset = next_offset
            if len({r["id"] for r in notes}) != len(notes):
                raise ValueError("duplicate knowledge ids")
            context = self.client.post("/api/predictor/learning/context", {"query": "NIFTY model_metrics risk management validation volatility technical analysis"})
            expected = (context.get("knowledge") or {}).get("documents")
            if isinstance(expected, int) and expected != len(notes):
                raise ValueError(f"incomplete knowledge snapshot: expected {expected}, received {len(notes)}")
            snapshot = {"fetched_at": time.time(), "catalog": catalog, "knowledge": notes, "context": context,
                        "knowledge_hash": hashlib.sha256(json.dumps(notes, sort_keys=True).encode()).hexdigest()}
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.path.with_suffix(".tmp")
            temporary.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
            temporary.replace(self.path)
            self.snapshot, self.error = snapshot, None
        except Exception as exc:
            self.error = str(exc)
            raise
        return self.provenance()

    def provenance(self) -> dict[str, Any]:
        notes = self.snapshot.get("knowledge", [])
        return {"available": bool(self.snapshot), "fetched_at": self.snapshot.get("fetched_at"),
                "stale": not self.snapshot or time.time() - self.snapshot.get("fetched_at", 0) >= 3600,
                "knowledge_documents": len(notes), "varsity_notes": sum(r["id"].startswith("knowledge:v-") for r in notes),
                "knowledge_hash": self.snapshot.get("knowledge_hash"), "datasets": len(self.snapshot.get("catalog", {}).get("datasets", [])),
                "error": self.error, "use": "Shared research reference, not fitted text features or evidence of improved accuracy"}

    def read(self, dataset: str, offset: int = 0, limit: int = 50):
        return self.client.post("/api/predictor/learning/read", {"dataset": dataset, "offset": offset, "limit": limit})

    def search(self, query: str, limit: int = 6):
        return self.client.post("/api/predictor/learning/search", {"query": query, "limit": limit})

    def knowledge(self, topic: str | None = None):
        rows = self.snapshot.get("knowledge", [])
        return [r for r in rows if topic is None or topic.lower() in str(r.get("symbol", "")).lower()]
