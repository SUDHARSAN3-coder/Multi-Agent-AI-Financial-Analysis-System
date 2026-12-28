"""Structured Intermediate Representation (IR) for parsed financial documents and tables."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

from .decimal_parser import DecimalParseResult, parse_decimal_safe

PERIOD_RE = re.compile(
    r"\b(?:FY\s*'?\s*(?:20)?\d{2}(?:\s*[-–/]\s*(?:20)?\d{2})?|Q[1-4]\s*(?:FY\s*'?\s*)?(?:20)?\d{2}|20\d{2}\s*[-–/]\s*(?:20)?\d{2})\b",
    re.IGNORECASE,
)


def normalize_period_label(raw: Optional[str]) -> Optional[str]:
    """Normalize equivalent fiscal period labels (e.g. 'FY 25' -> 'FY2025', 'FY2024-25' -> 'FY2025')."""
    if not raw:
        return None
    cleaned = re.sub(r"\s+", "", str(raw)).upper().replace("'", "")
    # FY2024-25 / FY2024/2025 -> FY2025
    m_range = re.fullmatch(r"(?:FY)?(20\d{2})[-–/](20)?(\d{2})", cleaned)
    if m_range:
        end_yy = m_range.group(3)
        return f"FY20{end_yy}"
    # FY25 -> FY2025
    m_fy_short = re.fullmatch(r"FY(\d{2})", cleaned)
    if m_fy_short:
        return f"FY20{m_fy_short.group(1)}"
    # FY2025 -> FY2025
    m_fy_full = re.fullmatch(r"FY(20\d{2})", cleaned)
    if m_fy_full:
        return f"FY{m_fy_full.group(1)}"
    # Q1FY25 / Q1FY2025 -> Q1FY2025
    m_q = re.fullmatch(r"(Q[1-4])(?:FY)?(20)?(\d{2})", cleaned)
    if m_q:
        return f"{m_q.group(1)}FY20{m_q.group(3)}"
    return cleaned


@dataclass
class TableCellIR:
    row_index: int
    col_index: int
    row_label: str
    column_header: str
    raw_text: str
    parsed: Optional[DecimalParseResult] = None
    period: Optional[str] = None
    bbox: Optional[tuple[float, float, float, float]] = None

    def to_dict(self) -> dict[str, object]:
        return {
            "row_index": self.row_index,
            "col_index": self.col_index,
            "row_label": self.row_label,
            "column_header": self.column_header,
            "raw_text": self.raw_text,
            "period": self.period,
            "parsed": self.parsed.to_dict() if self.parsed else None,
            "bbox": list(self.bbox) if self.bbox else None,
        }


@dataclass
class StructuredTableIR:
    table_id: str
    document_id: str
    page_number: int
    title: str
    headers: list[str]
    rows: list[list[str]]
    statement_type: str = "unknown"  # consolidated | standalone | unknown
    currency: Optional[str] = None
    unit: Optional[str] = None
    table_group_id: Optional[str] = None
    continued_from_page: Optional[int] = None
    continued_from_table_id: Optional[str] = None
    parser_name: str = "pdfplumber"
    parser_version: str = "1.0"
    cells: list[TableCellIR] = field(default_factory=list)
    quality_warnings: list[str] = field(default_factory=list)

    def build_cells(self) -> list[TableCellIR]:
        """Reconstruct cell-level mappings preserving row label, column header, canonical period, and Decimal value."""
        reconstructed: list[TableCellIR] = []
        for r_idx, row in enumerate(self.rows):
            if not row:
                continue
            row_label = str(row[0] or "").strip()
            for c_idx in range(1, len(row)):
                col_header = self.headers[c_idx] if c_idx < len(self.headers) else f"col_{c_idx}"
                raw = str(row[c_idx] if row[c_idx] is not None else "").strip()
                period_match = PERIOD_RE.search(col_header)
                period = normalize_period_label(period_match.group(0)) if period_match else None
                parsed = parse_decimal_safe(raw)
                reconstructed.append(
                    TableCellIR(
                        row_index=r_idx,
                        col_index=c_idx,
                        row_label=row_label,
                        column_header=col_header,
                        raw_text=raw,
                        parsed=parsed,
                        period=period,
                    )
                )
        self.cells = reconstructed
        return reconstructed

    def validate_quality(self) -> dict[str, object]:
        """Flag tables missing headers, periods, or containing ambiguous numeric cells for review."""
        warnings: list[str] = []
        if not self.headers or len(self.headers) < 2:
            warnings.append("Missing or insufficient column headers.")
        if not self.rows:
            warnings.append("Table contains no data rows.")
        if not any(PERIOD_RE.search(h or "") for h in self.headers):
            warnings.append("No reporting period detected in column headers.")
        ambiguous = [c for c in self.cells if c.parsed and c.parsed.status == "NEEDS_REVIEW"]
        if ambiguous:
            warnings.append(f"{len(ambiguous)} ambiguous numeric cell(s) require manual review.")
        self.quality_warnings = warnings
        return {
            "table_id": self.table_id,
            "passed": len(warnings) == 0,
            "needs_review": len(warnings) > 0,
            "warnings": warnings,
            "cell_count": len(self.cells),
            "ambiguous_count": len(ambiguous),
        }

    def to_observations(self, company_id: str) -> list[dict[str, object]]:
        """Emit canonical one-row-per-observation records from reconstructed cells."""
        observations: list[dict[str, object]] = []
        for cell in self.cells:
            if not cell.parsed or cell.parsed.is_missing:
                continue
            metric_code = re.sub(r"[^a-z0-9]+", "_", cell.row_label.lower()).strip("_")
            if not metric_code:
                # Never fabricate "unknown_metric" observations from unlabeled rows
                continue
            observations.append(
                {
                    "company_id": company_id,
                    "document_id": self.document_id,
                    "metric_code": metric_code,
                    "metric_label": cell.row_label,
                    "financial_year": cell.period or "",
                    "period_type": "quarterly" if (cell.period or "").startswith("Q") else "annual",
                    "statement_type": self.statement_type,
                    "value_raw_text": cell.raw_text,
                    "value_numeric": str(cell.parsed.normalized_value) if cell.parsed.normalized_value is not None else None,
                    "currency": cell.parsed.currency or self.currency,
                    "unit": cell.parsed.unit or self.unit,
                    "scale_factor": str(cell.parsed.scale_factor),
                    "source_page": self.page_number,
                    "table_id": self.table_id,
                    "row_index": cell.row_index,
                    "column_index": cell.col_index,
                    "row_label": cell.row_label,
                    "column_header": cell.column_header,
                    "evidence_text": f"{self.title} | {cell.row_label} | {cell.column_header}: {cell.raw_text}",
                    "validation_status": cell.parsed.status,
                    "review_reason": None if cell.parsed.status == "VERIFIED" else cell.parsed.reason,
                }
            )
        return observations
