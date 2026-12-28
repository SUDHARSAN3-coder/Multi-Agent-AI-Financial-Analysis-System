"""PostgreSQL persistence layer using psycopg + exact NUMERIC(24,6) observations.

Maintains one row per (company, document, metric_code, financial_year, statement_type)
with idempotency constraints and full source evidence lineage.

NOTE: Targets migrations/001_canonical_financial_schema.sql (financial_observations,
document_chunks_canonical). Separate from the Node/Drizzle schema (extracted_metrics,
document_chunks) which uses integer user_id scoping.
"""
from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Iterator

from .config import settings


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
    except Exception:
        return {"configured": True, "connected": False, "detail": "PostgreSQL connection failed."}


def persist_observations(observations: list[dict[str, Any]]) -> int:
    """Idempotently persist one-row-per-observation records using exact NUMERIC values."""
    if not observations:
        return 0
    sanitized = [
        {**obs, "financial_year": str(obs.get("financial_year") or "")}
        for obs in observations
    ]
    sql = """
        INSERT INTO financial_observations (
            company_id, document_id, metric_code, metric_label,
            financial_year, period_type, statement_type,
            value_raw_text, value_numeric, currency, unit, scale_factor,
            source_page, table_id, row_index, column_index,
            row_label, column_header, evidence_text, validation_status, review_reason
        )
        VALUES (
            %(company_id)s, %(document_id)s, %(metric_code)s, %(metric_label)s,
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
        WHERE financial_observations.validation_status <> 'VERIFIED';
    """
    with get_conn() as conn, conn.cursor() as cur:
        cur.executemany(sql, sanitized)
        conn.commit()
    return len(sanitized)


def search_chunks_fts(query: str, document_id: str | None = None, limit: int = 8) -> list[dict[str, Any]]:
    """PostgreSQL Full-Text Search (tsvector/tsquery) keyword retrieval."""
    safe_limit = max(1, min(int(limit or 8), 50))
    sql = """
        SELECT chunk_id, document_id, chunk_type, page_start, section, table_id,
               statement_type, currency, unit, text,
               ts_rank_cd(search_vector, plainto_tsquery('english', %(q)s)) AS fts_score
        FROM document_chunks_canonical
        WHERE (%(doc_id)s::text IS NULL OR document_id = %(doc_id)s)
          AND search_vector @@ plainto_tsquery('english', %(q)s)
        ORDER BY fts_score DESC
        LIMIT %(limit)s;
    """
    with get_conn() as conn, conn.cursor() as cur:
        cur.execute(sql, {"q": str(query or ""), "doc_id": document_id, "limit": safe_limit})
        cols = [d.name for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]
