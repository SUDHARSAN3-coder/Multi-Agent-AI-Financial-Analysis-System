"""Four-strategy context-preserving chunking for financial documents.

Strategies:
1. narrative   - Paragraph/sentence boundary chunks carrying document/page/section headers.
2. table       - Structured table chunks repeating title, headers, units, currency, and periods on every split.
3. observation - Individual metric-period searchable chunk linking back to exact source cell.
4. evidence    - Verbatim source row/passage chunk for verification and exact citations.
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Optional

from .table_ir import StructuredTableIR


@dataclass
class ChunkIR:
    chunk_id: str
    document_id: str
    company_name: str
    chunk_type: str  # narrative | table | observation | evidence
    page_start: Optional[int]
    page_end: Optional[int]
    section: str
    statement_type: str
    currency: Optional[str]
    unit: Optional[str]
    periods: list[str]
    text: str
    table_id: Optional[str] = None
    metric_code: Optional[str] = None
    metric_label: Optional[str] = None
    metadata: dict[str, object] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        return {
            "chunk_id": self.chunk_id,
            "document_id": self.document_id,
            "company_name": self.company_name,
            "chunk_type": self.chunk_type,
            "page_start": self.page_start,
            "page_end": self.page_end,
            "section": self.section,
            "statement_type": self.statement_type,
            "currency": self.currency,
            "unit": self.unit,
            "periods": self.periods,
            "table_id": self.table_id,
            "metric_code": self.metric_code,
            "metric_label": self.metric_label,
            "text": self.text,
            "metadata": self.metadata,
        }


def _stable_chunk_id(doc_id: str, chunk_type: str, key: str) -> str:
    digest = hashlib.sha256(f"{doc_id}|{chunk_type}|{key}".encode("utf-8")).hexdigest()[:16]
    return f"{doc_id}_{chunk_type}_{digest}"


def build_narrative_chunks(
    document_id: str,
    filename: str,
    company_name: str,
    page_number: int,
    section: str,
    statement_type: str,
    text: str,
    max_chars: int = 1200,
    overlap_lines: int = 2,
) -> list[ChunkIR]:
    lines = [ln.strip() for ln in str(text or "").splitlines() if ln.strip()]
    if not lines:
        return []
    chunks: list[ChunkIR] = []
    start = 0
    seq = 0
    while start < len(lines):
        end = start
        size = 0
        while end < len(lines) and (size + len(lines[end]) <= max_chars or end == start):
            size += len(lines[end]) + 1
            end += 1
        header = (
            f"Company: {company_name} | Document: {filename} | Page: {page_number} "
            f"| Section: {section} | Statement: {statement_type}"
        )
        body = "\n".join(lines[start:end])
        chunks.append(
            ChunkIR(
                chunk_id=_stable_chunk_id(document_id, "narrative", f"p{page_number}_{seq}"),
                document_id=document_id,
                company_name=company_name,
                chunk_type="narrative",
                page_start=page_number,
                page_end=page_number,
                section=section,
                statement_type=statement_type,
                currency=None,
                unit=None,
                periods=[],
                text=f"{header}\n{body}",
                metadata={"source": filename, "chunk_index": seq},
            )
        )
        if end >= len(lines):
            break
        start = max(start + 1, end - overlap_lines)
        seq += 1
    return chunks


def build_table_chunks(
    filename: str,
    company_name: str,
    table: StructuredTableIR,
    rows_per_chunk: int = 25,
) -> list[ChunkIR]:
    if not table.rows:
        return []
    header_line = " | ".join(table.headers)
    periods = [h for h in table.headers if any(tag in h.upper() for tag in ("FY", "202", "Q1", "Q2", "Q3", "Q4"))]
    chunks: list[ChunkIR] = []
    for part_idx, offset in enumerate(range(0, len(table.rows), rows_per_chunk)):
        slice_rows = table.rows[offset : offset + rows_per_chunk]
        context_header = " | ".join(
            p
            for p in [
                f"Company: {company_name}",
                f"Document: {filename}",
                f"Page: {table.page_number}",
                f"Table: {table.title}",
                f"TableID: {table.table_id}",
                f"Statement: {table.statement_type}",
                f"Currency: {table.currency}" if table.currency else None,
                f"Unit: {table.unit}" if table.unit else None,
                f"Periods: {', '.join(periods)}" if periods else None,
            ]
            if p
        )
        row_lines = [" | ".join(str(c) for c in row) for row in slice_rows]
        body = "\n".join([context_header, header_line, *row_lines])
        chunks.append(
            ChunkIR(
                chunk_id=_stable_chunk_id(table.document_id, "table", f"{table.table_id}_{part_idx}"),
                document_id=table.document_id,
                company_name=company_name,
                chunk_type="table",
                page_start=table.page_number,
                page_end=table.page_number,
                section=table.title,
                statement_type=table.statement_type,
                currency=table.currency,
                unit=table.unit,
                periods=periods,
                table_id=table.table_id,
                text=body,
                metadata={
                    "source": filename,
                    "part_index": part_idx,
                    "column_headings": table.headers,
                    "row_headings": [str(r[0]) for r in slice_rows if r],
                },
            )
        )
    return chunks


def build_observation_and_evidence_chunks(
    filename: str,
    company_name: str,
    observations: list[dict[str, object]],
) -> list[ChunkIR]:
    chunks: list[ChunkIR] = []
    for idx, obs in enumerate(observations):
        doc_id = str(obs["document_id"])
        metric_code = str(obs.get("metric_code") or "")
        metric_label = str(obs.get("metric_label") or "")
        period = str(obs.get("financial_year") or "")
        raw_val = str(obs.get("value_raw_text") or "")
        currency = str(obs.get("currency") or "") or None
        unit = str(obs.get("unit") or "") or None
        stmt = str(obs.get("statement_type") or "unknown")
        page = obs.get("source_page")
        page_int = int(page) if isinstance(page, int) else None
        table_id = str(obs.get("table_id") or "") or None
        evidence_text = str(obs.get("evidence_text") or "")

        obs_text = "\n".join(
            p
            for p in [
                f"Company: {company_name}",
                f"Statement: {stmt}",
                f"Metric: {metric_label} ({metric_code})",
                f"Financial period: {period}" if period else None,
                f"Value as reported: {raw_val}",
                f"Currency: {currency}" if currency else None,
                f"Unit: {unit}" if unit else None,
                f"Source: {filename}, page {page_int}" + (f", {table_id}" if table_id else ""),
            ]
            if p
        )
        chunks.append(
            ChunkIR(
                chunk_id=_stable_chunk_id(doc_id, "observation", f"{metric_code}_{period}_{stmt}_{idx}"),
                document_id=doc_id,
                company_name=company_name,
                chunk_type="observation",
                page_start=page_int,
                page_end=page_int,
                section=table_id or "Financial Observation",
                statement_type=stmt,
                currency=currency,
                unit=unit,
                periods=[period] if period else [],
                table_id=table_id,
                metric_code=metric_code,
                metric_label=metric_label,
                text=obs_text,
                metadata={"source": filename, "raw_value_text": raw_val, "validation_status": obs.get("validation_status")},
            )
        )
        if evidence_text:
            chunks.append(
                ChunkIR(
                    chunk_id=_stable_chunk_id(doc_id, "evidence", f"{metric_code}_{period}_{stmt}_{idx}"),
                    document_id=doc_id,
                    company_name=company_name,
                    chunk_type="evidence",
                    page_start=page_int,
                    page_end=page_int,
                    section=table_id or "Evidence",
                    statement_type=stmt,
                    currency=currency,
                    unit=unit,
                    periods=[period] if period else [],
                    table_id=table_id,
                    metric_code=metric_code,
                    metric_label=metric_label,
                    text=f"Evidence for {metric_label} ({period}): {evidence_text}",
                    metadata={"source": filename, "raw_value_text": raw_val},
                )
            )
    return chunks
