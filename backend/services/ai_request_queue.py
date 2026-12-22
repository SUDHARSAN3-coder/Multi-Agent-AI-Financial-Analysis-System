"""SQLite-backed request state. Request payloads are private and never logged."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from backend.database import connection
from backend.models.ai_request import AIRequest


class RequestAlreadyInProgress(RuntimeError):
    pass


STALE_AFTER_SECONDS = 300


def _is_stale(timestamp: datetime | None) -> bool:
    if timestamp is None:
        return True
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - timestamp).total_seconds() >= STALE_AFTER_SECONDS


def begin_request(request_id: str, operation: str, request: dict[str, Any], *, document_id: str | None = None, batch_id: str | None = None) -> tuple[bool, dict[str, Any] | None]:
    """Return cached successful output, otherwise mark this idempotent request active."""
    with connection.SessionLocal() as db:
        row = db.get(AIRequest, request_id)
        if row and row.status == "completed" and row.response_json:
            try:
                return True, json.loads(row.response_json)
            except (ValueError, TypeError):
                # A corrupted cache is not trusted; the request can be performed again.
                row.status = "pending"
                row.response_json = None
        if row and row.status == "pending" and row.response_json:
            try:
                cached_payload = json.loads(row.response_json)
                row.status = "in_progress"
                row.attempt_count = (row.attempt_count or 0) + 1
                row.updated_at = datetime.now(timezone.utc)
                db.commit()
                return True, cached_payload
            except (ValueError, TypeError):
                row.response_json = None
        if row and row.status == "in_progress":
            if _is_stale(row.updated_at):
                row.status = "pending"
                if row.response_json:
                    try:
                        cached_payload = json.loads(row.response_json)
                    except (ValueError, TypeError):
                        row.response_json = None
                    else:
                        row.status = "in_progress"
                        row.attempt_count = (row.attempt_count or 0) + 1
                        row.updated_at = datetime.now(timezone.utc)
                        db.commit()
                        return True, cached_payload
            else:
                raise RequestAlreadyInProgress("Identical request is already in progress.")
        if row is None:
            row = AIRequest(
                request_id=request_id, document_id=document_id, batch_id=batch_id,
                operation=operation, status="pending",
                request_json=json.dumps(request, ensure_ascii=False, separators=(",", ":")),
            )
            db.add(row)
        prior_status = row.status
        row.status = "in_progress"
        row.attempt_count = (row.attempt_count or 0) + 1
        row.last_error = None
        if prior_status == "failed":
            row.response_json = None
        row.updated_at = datetime.now(timezone.utc)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise RequestAlreadyInProgress("Identical request is already in progress.") from None
        return False, None


def set_provider(request_id: str, provider: str) -> None:
    with connection.SessionLocal() as db:
        row = db.get(AIRequest, request_id)
        if row:
            row.provider = provider
            row.updated_at = datetime.now(timezone.utc)
            db.commit()


def finish_request(request_id: str, *, response: dict[str, Any] | None = None,
                   error: str | None = None, pending: bool = False) -> None:
    with connection.SessionLocal() as db:
        row = db.get(AIRequest, request_id)
        if row:
            row.status = "completed" if response is not None else "pending" if pending else "failed"
            row.response_json = json.dumps(response, ensure_ascii=False, separators=(",", ":")) if response is not None else None
            row.last_error = (error or "")[:300] or None
            row.updated_at = datetime.now(timezone.utc)
            db.commit()


def store_unvalidated_response(request_id: str, response: dict[str, Any]) -> None:
    with connection.SessionLocal() as db:
        row = db.get(AIRequest, request_id)
        if row:
            row.status = "in_progress"
            row.response_json = json.dumps(response, ensure_ascii=False, separators=(",", ":"))
            row.updated_at = datetime.now(timezone.utc)
            db.commit()


def recover_interrupted_requests() -> int:
    with connection.SessionLocal() as db:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=STALE_AFTER_SECONDS)
        rows = db.scalars(select(AIRequest).where(
            AIRequest.status == "in_progress", AIRequest.updated_at < cutoff,
        )).all()
        for row in rows:
            row.status = "pending"
            row.last_error = "interrupted; safe retry is available"
            row.updated_at = datetime.now(timezone.utc)
        db.commit()
        return len(rows)


def list_request_states(limit: int = 100) -> list[dict[str, Any]]:
    with connection.SessionLocal() as db:
        rows = db.scalars(select(AIRequest).order_by(AIRequest.updated_at.desc()).limit(max(1, min(limit, 500)))).all()
        return [{"request_id": row.request_id, "document_id": row.document_id, "batch_id": row.batch_id,
                 "operation": row.operation, "status": row.status, "provider": row.provider,
                 "attempt_count": row.attempt_count, "last_error": row.last_error,
                 "created_at": row.created_at.isoformat() if row.created_at else None,
                 "updated_at": row.updated_at.isoformat() if row.updated_at else None}
                for row in rows]
