"""PostgreSQL persistence layer using psycopg + exact NUMERIC(24,6) observations.

Maintains one row per (company, document, metric_code, financial_year, statement_type)
with idempotency constraints and full source evidence lineage.

Aligned with migrations/002_reconcile_canonical_schema.sql:
- Adds optional integer user_id tenant ownership on financial_observations and
  document_chunks_canonical (nullable column for legacy 001 rows).
- Supports keyword FTS against both canonical document_chunks and legacy
  document_chunks_canonical via an explicit allowlist.
- Validates embedding dimensions safely without silently truncating or padding.
"""
from __future__ import annotations

import math
import re
from contextlib import contextmanager
from typing import Any, Iterator

from .config import settings

_ALLOWED_CHUNK_TABLES = frozenset({"document_chunks", "document_chunks_canonical"})


def redact_db_error(error: BaseException | str) -> str:
    raw = str(error or "Unknown database error")
    raw = re.sub(r"postgres(?:ql)?://[^\s\"'`]+", "postgresql://[REDACTED]", raw, flags=re.IGNORECASE)
    raw = re.sub(
        r"(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;\"'`&]+",
        r"\1=[REDACTED]",
        raw,
        flags=re.IGNORECASE,
    )
    raw = re.sub(r"Bearer\s+[A-Za-z0-9._\-]+", "Bearer [REDACTED]", raw, flags=re.IGNORECASE)
    raw = re.sub(
        r"(AIza[A-Za-z0-9_\-]{20,}|sk-[A-Za-z0-9_\-]{20,}|gsk_[A-Za-z0-9_\-]{20,})",
        "[REDACTED_KEY]",
        raw,
    )
    return raw[:500]


def validate_vector_dimensions(
    vector: Any,
    expected_dim: int | None = None,
) -> dict[str, Any]:
    """Validate embedding vector shape & finite numbers without truncating or padding."""
    expected = expected_dim if isinstance(expected_dim, int) and expected_dim > 0 else settings.embedding_dim
    if not isinstance(vector, (list, tuple)):
        return {"valid": False, "dimensions": None, "expected_dimensions": expected, "reason": "vector_not_sequence"}
    if len(vector) == 0:
        return {"valid": False, "dimensions": 0, "expected_dimensions": expected, "reason": "vector_empty"}
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)) for v in vector):
        return {
            "valid": False,
            "dimensions": len(vector),
            "expected_dimensions": expected,
            "reason": "vector_non_finite_values",
        }
    if expected and len(vector) != expected:
        return {
            "valid": False,
            "dimensions": len(vector),
            "expected_dimensions": expected,
            "reason": f"dimension_mismatch_expected_{expected}_got_{len(vector)}",
        }
    return {"valid": True, "dimensions": len(vector), "expected_dimensions": expected, "reason": None}


def check_vector_readiness() -> dict[str, Any]:
    warnings: list[str] = []
    expected_shared_model = "gemini-embedding-2"
    if not is_db_configured():
        warnings.append("DATABASE_URL / SQL_* not configured; PostgreSQL pgvector persistence unavailable.")
    if not isinstance(settings.embedding_dim, int) or isinstance(settings.embedding_dim, bool) or settings.embedding_dim <= 0:
        warnings.append(
            f"Invalid Python EMBEDDING_DIM={settings.embedding_dim!r}; must be a positive integer."
        )
        compat_status = "invalid_embedding_dim"
    elif settings.embedding_model == "BAAI/bge-small-en-v1.5" and settings.embedding_dim == 384:
        warnings.append(
            "Using Python default BAAI/bge-small-en-v1.5 (384 dims); verify alignment with Node EMBEDDING_MODEL before sharing vector indexes."
        )
        compat_status = "unverified_python_default"
    elif settings.embedding_model == expected_shared_model and settings.embedding_dim > 0:
        compat_status = "aligned_with_node_model"
    else:
        warnings.append(
            f"Python EMBEDDING_MODEL={settings.embedding_model} ({settings.embedding_dim} dims) differs from Node default {expected_shared_model}."
        )
        compat_status = "mismatch_risk"
    return {
        "db_configured": is_db_configured(),
        "vector_backend": settings.vector_backend,
        "embedding_model": settings.embedding_model,
        "expected_shared_model": expected_shared_model,
        "embedding_dim": settings.embedding_dim,
        "embedding_config_valid": compat_status == "aligned_with_node_model",
        "embedding_compatibility_status": compat_status,
        "migration_required_on_change": True,
        "fixed_dim_vector_index_created": False,
        "warnings": warnings,
    }


def is_db_configured() -> bool:
    return bool(settings.database_url)


@contextmanager
def get_conn() -> Iterator[Any]:
    if not settings.database_url:
        raise RuntimeError("DATABASE_URL / SQL_* PostgreSQL environment variables are not configured.")
    import psycopg

    with psycopg.connect(settings.database_url) as conn:
        yield conn


def check_health() -> dict[str, Any]:
    if not settings.database_url:
        return {"configured": False, "connected": False, "detail": "DATABASE_URL not set"}
    try:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("SELECT version();")
            row = cur.fetchone()
            return {"configured": True, "connected": True, "version": str(row[0]) if row else "unknown"}
    except Exception as exc:
        return {
            "configured": True,
            "connected": False,
            "detail": f"PostgreSQL connection failed: {redact_db_error(exc)}",
        }


def persist_observations(
    observations: list[dict[str, Any]],
    *,
    user_id: int | None = None,
) -> int:
    """Idempotently persist one-row-per-observation records using exact NUMERIC values."""
    if not observations:
        return 0
    if user_id is not None and (not isinstance(user_id, int) or isinstance(user_id, bool) or user_id <= 0):
        raise ValueError("user_id must be a positive integer when provided.")

    sanitized = [
        {
            **obs,
            "user_id": user_id if user_id is not None else obs.get("user_id"),
            "financial_year": str(obs.get("financial_year") or ""),
        }
        for obs in observations
    ]
    sql = """
        INSERT INTO financial_observations (
            user_id, company_id, document_id, metric_code, metric_label,
            financial_year, period_type, statement_type,
            value_raw_text, value_numeric, currency, unit, scale_factor,
            source_page, table_id, row_index, column_index,
            row_label, column_header, evidence_text, validation_status, review_reason
        )
        VALUES (
            %(user_id)s, %(company_id)s, %(document_id)s, %(metric_code)s, %(metric_label)s,
            %(financial_year)s, %(period_type)s, %(statement_type)s,
            %(value_raw_text)s, %(value_numeric)s, %(currency)s, %(unit)s, %(scale_factor)s,
            %(source_page)s, %(table_id)s, %(row_index)s, %(column_index)s,
            %(row_label)s, %(column_header)s, %(evidence_text)s, %(validation_status)s, %(review_reason)s
        )
        ON CONFLICT (company_id, document_id, metric_code, financial_year, statement_type)
        DO UPDATE SET
            value_raw_text = EXCLUDED.value_raw_text,
            value_numeric = EXCLUDED.value_numeric,
            validation_status = EXCLUDED.validation_status,
            review_reason = EXCLUDED.review_reason,
            updated_at = NOW()
        WHERE financial_observations.validation_status <> 'VERIFIED'
          AND (financial_observations.user_id IS NULL OR financial_observations.user_id = EXCLUDED.user_id);
    """
    with get_conn() as conn:
        try:
            with conn.cursor() as cur:
                cur.executemany(sql, sanitized)
            conn.commit()
        except Exception as exc:
            conn.rollback()
            raise RuntimeError(f"Observation persistence failed: {redact_db_error(exc)}") from None
    return len(sanitized)


def search_chunks_fts(
    query: str,
    document_id: str | None = None,
    limit: int = 8,
    *,
    user_id: int | None = None,
    table: str = "document_chunks_canonical",
) -> list[dict[str, Any]]:
    """PostgreSQL Full-Text Search (tsvector/tsquery) keyword retrieval with tenant scoping."""
    if table not in _ALLOWED_CHUNK_TABLES:
        raise ValueError(f"Unsupported chunk table: {table}")
    if user_id is not None and (not isinstance(user_id, int) or isinstance(user_id, bool) or user_id <= 0):
        raise ValueError("user_id must be a positive integer when provided.")

    safe_limit = max(1, min(int(limit or 8), 50))
    if table == "document_chunks":
        sql = """
            SELECT id AS chunk_id, document_id, chunk_type, page AS page_start, section, table_id,
                   reporting_scope AS statement_type, currency, unit, text,
                   ts_rank_cd(
                       to_tsvector('english', coalesce(section_heading, '') || ' ' || text),
                       plainto_tsquery('english', %(q)s)
                   ) AS fts_score
            FROM document_chunks
            WHERE (%(user_id)s::int IS NULL OR user_id = %(user_id)s)
              AND (%(doc_id)s::text IS NULL OR document_id = %(doc_id)s)
              AND to_tsvector('english', coalesce(section_heading, '') || ' ' || text)
                  @@ plainto_tsquery('english', %(q)s)
            ORDER BY fts_score DESC
            LIMIT %(limit)s;
        """
    else:
        sql = """
            SELECT chunk_id, document_id, chunk_type, page_start, section, table_id,
                   statement_type, currency, unit, text,
                   ts_rank_cd(search_vector, plainto_tsquery('english', %(q)s)) AS fts_score
            FROM document_chunks_canonical
            WHERE (%(user_id)s::int IS NULL OR user_id = %(user_id)s)
              AND (%(doc_id)s::text IS NULL OR document_id = %(doc_id)s)
              AND search_vector @@ plainto_tsquery('english', %(q)s)
            ORDER BY fts_score DESC
            LIMIT %(limit)s;
        """
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            sql,
            {"q": str(query or ""), "doc_id": document_id, "user_id": user_id, "limit": safe_limit},
        )
        cols = [d.name for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]
