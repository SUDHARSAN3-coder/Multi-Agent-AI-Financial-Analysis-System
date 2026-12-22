"""Durable local execution snapshots with an in-process read cache."""

from __future__ import annotations

from copy import deepcopy
import json
from threading import RLock
from typing import Any

from fastapi.encoders import jsonable_encoder
from sqlalchemy import select

from backend.database.base import Base
from backend.database import connection
from backend.models.execution import ExecutionSnapshot

_lock = RLock()
_results: dict[str, dict[str, Any]] = {}
_latest_id: str | None = None
_content_results: dict[str, str] = {}


def save_execution(execution_id: str, result: dict[str, Any], content_hash: str | None = None) -> None:
    global _latest_id
    safe_result = jsonable_encoder(result)
    snapshot_json = json.dumps(safe_result, ensure_ascii=False, separators=(",", ":"))
    # Additive metadata creation; existing tables and records are never rewritten.
    Base.metadata.create_all(bind=connection.engine)
    with connection.SessionLocal() as db:
        row = db.get(ExecutionSnapshot, execution_id)
        if row is None:
            row = ExecutionSnapshot(execution_id=execution_id, result_json=snapshot_json)
            db.add(row)
        row.result_json = snapshot_json
        if content_hash:
            collision = db.scalar(select(ExecutionSnapshot).where(
                ExecutionSnapshot.content_hash == content_hash,
                ExecutionSnapshot.execution_id != execution_id,
            ))
            if collision is None:
                row.content_hash = content_hash
        db.commit()
    with _lock:
        _results[execution_id] = deepcopy(safe_result)
        _latest_id = execution_id
        if content_hash:
            _content_results[content_hash] = execution_id


def get_execution(execution_id: str) -> dict[str, Any] | None:
    with _lock:
        result = _results.get(execution_id)
        if result is not None:
            return deepcopy(result)
    with connection.SessionLocal() as db:
        row = db.get(ExecutionSnapshot, execution_id)
        if row is None:
            return None
        try:
            result = json.loads(row.result_json)
        except (ValueError, TypeError):
            return None
    with _lock:
        _results[execution_id] = deepcopy(result)
    return result


def list_executions() -> list[dict[str, Any]]:
    with connection.SessionLocal() as db:
        rows = db.scalars(select(ExecutionSnapshot).order_by(ExecutionSnapshot.created_at.desc()).limit(500)).all()
        persisted = []
        for row in rows:
            try:
                persisted.append(json.loads(row.result_json))
            except (ValueError, TypeError):
                continue
    with _lock:
        for item in persisted:
            execution_id = item.get("execution_id")
            if execution_id:
                _results.setdefault(execution_id, deepcopy(item))
        merged = {item.get("execution_id"): item for item in persisted if item.get("execution_id")}
        merged.update({key: deepcopy(value) for key, value in _results.items()})
    return list(merged.values())


def get_latest_execution() -> dict[str, Any] | None:
    global _latest_id
    with _lock:
        latest = _results.get(_latest_id) if _latest_id is not None else None
        if latest is not None:
            return deepcopy(latest)
    with connection.SessionLocal() as db:
        row = db.scalar(select(ExecutionSnapshot).order_by(ExecutionSnapshot.created_at.desc()).limit(1))
        if row is None:
            return None
        try:
            result = json.loads(row.result_json)
        except (ValueError, TypeError):
            return None
    with _lock:
        _results[result.get("execution_id", row.execution_id)] = deepcopy(result)
        _latest_id = result.get("execution_id", row.execution_id)
    return result


def get_execution_by_content_hash(content_hash: str) -> dict[str, Any] | None:
    with _lock:
        execution_id = _content_results.get(content_hash)
        result = _results.get(execution_id) if execution_id else None
        if result is not None:
            return deepcopy(result)
    with connection.SessionLocal() as db:
        row = db.scalar(select(ExecutionSnapshot).where(ExecutionSnapshot.content_hash == content_hash))
        if row is None:
            return None
        try:
            result = json.loads(row.result_json)
        except (ValueError, TypeError):
            return None
    with _lock:
        _results[row.execution_id] = deepcopy(result)
        _content_results[content_hash] = row.execution_id
    return result


def clear_memory_cache() -> None:
    """Clear only this process's read cache; durable snapshots remain untouched."""
    global _latest_id
    with _lock:
        _results.clear()
        _content_results.clear()
        _latest_id = None
