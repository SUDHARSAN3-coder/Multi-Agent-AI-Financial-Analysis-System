"""SQLite-persisted comparison results with a small process-local read cache."""

from __future__ import annotations

from copy import deepcopy
import json
from threading import RLock
from typing import Any
import uuid

from fastapi.encoders import jsonable_encoder
from sqlalchemy import select

from backend.database.base import Base
from backend.database import connection
from backend.models.comparison import ComparisonRecord

_lock = RLock()
_results: dict[str, dict[str, Any]] = {}
_MAX_RESULTS = 100


def save_comparison(result: dict[str, Any], *, comparison_id: str | None = None) -> str:
    identifier = comparison_id or uuid.uuid4().hex
    stored = jsonable_encoder({**result, "comparison_id": identifier})
    Base.metadata.create_all(bind=connection.engine)
    with connection.SessionLocal() as db:
        row = db.get(ComparisonRecord, identifier)
        if row is None:
            row = ComparisonRecord(comparison_id=identifier, mode=str(stored.get("mode") or "unknown"),
                                   document_ids_json="[]", result_json="{}")
            db.add(row)
        row.mode = str(stored.get("mode") or "unknown")
        row.comparison_kind = str(stored.get("comparison_kind") or "peer")
        row.document_ids_json = json.dumps(stored.get("document_ids") or [], separators=(",", ":"))
        row.result_json = json.dumps(stored, ensure_ascii=False, separators=(",", ":"))
        db.commit()
    with _lock:
        _results[identifier] = deepcopy(stored)
        while len(_results) > _MAX_RESULTS:
            _results.pop(next(iter(_results)))
    return identifier


def get_comparison(comparison_id: str) -> dict[str, Any] | None:
    with _lock:
        value = _results.get(comparison_id)
        if value is not None:
            return deepcopy(value)
    with connection.SessionLocal() as db:
        row = db.get(ComparisonRecord, comparison_id)
        if row is None:
            return None
        try:
            value = json.loads(row.result_json)
        except (ValueError, TypeError):
            return None
    with _lock:
        _results[comparison_id] = deepcopy(value)
    return value


def clear_memory_cache() -> None:
    """Clear only the process cache (used by restart-persistence tests)."""
    with _lock:
        _results.clear()


def list_comparisons(*, comparison_kind: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
    with connection.SessionLocal() as db:
        query = select(ComparisonRecord).order_by(ComparisonRecord.created_at.desc()).limit(max(1, min(limit, 200)))
        if comparison_kind:
            query = query.where(ComparisonRecord.comparison_kind == comparison_kind)
        rows = db.scalars(query).all()
        output = []
        for row in rows:
            try:
                value = json.loads(row.result_json)
            except (ValueError, TypeError):
                continue
            output.append({"comparison_id": row.comparison_id, "comparison_kind": row.comparison_kind,
                           "mode": row.mode, "document_ids": json.loads(row.document_ids_json or "[]"),
                           "status": value.get("status"), "summary": value.get("summary"),
                           "created_at": row.created_at.isoformat() if row.created_at else None})
        return output
