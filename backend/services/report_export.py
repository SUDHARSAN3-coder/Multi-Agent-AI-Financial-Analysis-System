"""Read-only PDF, JSON and CSV exports for a single stored execution."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import textwrap
from collections import OrderedDict
from threading import RLock
from typing import Any

import pymupdf


AGENTS = {"document", "extraction", "validation", "red_flag", "orchestrator", "complete"}
LABELS = {
    "document": "Document Agent", "extraction": "Extraction Agent",
    "validation": "Validation Agent", "red_flag": "Red Flag Agent",
    "orchestrator": "Sequential Orchestrator", "complete": "Complete Analysis",
}
_PDF_CACHE: OrderedDict[str, bytes] = OrderedDict()
_PDF_CACHE_LOCK = RLock()
_PDF_CACHE_MAX_BYTES = 12 * 1024 * 1024


def agent_payload(execution: dict[str, Any], agent: str) -> dict[str, Any]:
    if agent not in AGENTS:
        raise ValueError("Unknown report section")
    metadata = {key: execution.get(key) for key in ("execution_id", "filename", "upload_timestamp", "status", "orchestration_status")}

    def presented_extraction(value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        cleaned = dict(value)
        missing = cleaned.pop("missing_metrics", [])
        cleaned["missing_metric_category_count"] = len(missing or [])
        return cleaned

    def presented_evaluation(value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        cleaned = dict(value)
        cleaned.pop("missing_metrics", None)
        for key in ("issues", "warnings", "recommendations", "failed_checks"):
            items = cleaned.get(key)
            if isinstance(items, list):
                cleaned[key] = [item for item in items if not re.search(
                    r"missing metric categories|expected metrics? (?:are )?missing|(?:revenue|total debt|eps|cash flow|profit) (?:was |were )?(?:not found|missing|unavailable)",
                    str(item), re.IGNORECASE,
                )]
        return cleaned

    if agent == "complete":
        return {"document": metadata, "document_agent": execution.get("document_agent"),
                "extraction": presented_extraction(execution.get("extraction")),
                "validated_extraction": presented_extraction(execution.get("validated_extraction")),
                "validation": execution.get("validation"), "red_flags": execution.get("red_flags"),
                "orchestrator": {key: execution.get(key) for key in ("analysis", "analysis_status", "analysis_error", "stage_errors", "consolidated_analysis")},
                "evaluation": presented_evaluation(execution.get("evaluation")), "statuses": {key: execution.get(key) for key in
                    ("extraction_status", "validation_status", "red_flag_status", "rag_status", "analysis_status", "evaluation_status", "orchestration_status")}}
    if agent == "document":
        result = {"metadata": metadata, "document_agent": execution.get("document_agent"),
                  "document_processing_status": execution.get("document_processing_status"),
                  "file_type": execution.get("file_type"), "character_count": execution.get("character_count"),
                  "source_info": execution.get("source_info"), "analysis": execution.get("analysis"),
                  "analysis_status": execution.get("analysis_status")}
    elif agent == "extraction":
        result = {"metadata": metadata, "status": execution.get("extraction_status"),
                  "result": presented_extraction(execution.get("extraction")),
                  "validated_extraction": presented_extraction(execution.get("validated_extraction")),
                  "error": execution.get("extraction_error")}
    elif agent == "validation":
        extraction = execution.get("validated_extraction") or execution.get("extraction") or {}
        result = {"metadata": metadata, "status": execution.get("validation_status"),
                  "validation": execution.get("validation"), "calculations": extraction.get("calculations", []),
                  "extraction_errors": extraction.get("failed_sections", []), "error": execution.get("validation_error")}
    elif agent == "red_flag":
        result = {"metadata": metadata, "status": execution.get("red_flag_status"),
                  "findings": (execution.get("red_flags") or {}).get("findings", []),
                  "review_required": (execution.get("red_flags") or {}).get("review_required", []),
                  "error": execution.get("red_flag_error")}
    else:
        result = {"metadata": metadata, "status": execution.get("orchestration_status"),
                  "analysis": execution.get("analysis"), "consolidated_analysis": execution.get("consolidated_analysis"),
                  "stage_errors": execution.get("stage_errors"), "evaluation": presented_evaluation(execution.get("evaluation"))}
    return result


def _walk_lines(value: Any, prefix: str = "") -> list[str]:
    """Turn structured result data into readable report lines without interpreting it."""
    lines: list[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            if item is None or item == [] or item == {}:
                continue
            label = f"{prefix}{key.replace('_', ' ').title()}: "
            if isinstance(item, (dict, list)):
                lines.extend(_walk_lines(item, label))
            else:
                lines.append(label + str(item))
    elif isinstance(value, list):
        for index, item in enumerate(value, 1):
            lines.extend(_walk_lines(item, f"{prefix}{index}. ") if isinstance(item, (dict, list)) else [f"{prefix}{index}. {item}"])
    elif value not in (None, ""):
        lines.append(prefix + str(value))
    return lines


def _metric_rows(execution: dict[str, Any]) -> list[dict[str, Any]]:
    extraction = execution.get("validated_extraction") or execution.get("extraction") or {}
    return [row for row in extraction.get("metrics", []) if isinstance(row, dict)]


def _chart_groups(execution: dict[str, Any]) -> list[tuple[str, list[dict[str, Any]]]]:
    validated = execution.get("validated_extraction")
    if not isinstance(validated, dict):
        return []
    grouped: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
    for metric in (row for row in validated.get("metrics", []) if isinstance(row, dict)):
        try:
            float(metric.get("value"))
        except (TypeError, ValueError):
            continue
        period = str(metric.get("period") or "")
        if not period:
            continue
        key = (str(metric.get("name") or "Metric"), str(metric.get("reporting_scope") or "unknown"),
               str(metric.get("currency") or "unknown currency"), str(metric.get("unit") or "unknown unit"))
        grouped.setdefault(key, []).append(metric)
    charts = []
    for (name, scope, currency, unit), rows in grouped.items():
        by_period: dict[str, dict[str, Any]] = {}
        ambiguous_periods: set[str] = set()
        for row in rows:
            period = str(row["period"])
            if period in ambiguous_periods:
                continue
            if period in by_period and str(by_period[period].get("value")) != str(row.get("value")):
                by_period.pop(period, None)
                ambiguous_periods.add(period)
                continue
            by_period.setdefault(period, row)
        if len(by_period) >= 2:
            charts.append((f"{name.replace('_', ' ').title()} · {scope} · {currency} {unit}", list(by_period.values())))
    return charts


def render_pdf(execution: dict[str, Any], agent: str) -> bytes:
    payload = agent_payload(execution, agent)
    cache_key = hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")).hexdigest()
    with _PDF_CACHE_LOCK:
        cached = _PDF_CACHE.get(cache_key)
        if cached is not None:
            _PDF_CACHE.move_to_end(cache_key)
            return cached
    doc = pymupdf.open()
    toc: list[list[Any]] = []

    def new_page(title: str = ""):
        page = doc.new_page(width=595, height=842)
        page.draw_rect(pymupdf.Rect(0, 0, 595, 88), color=None, fill=(0.08, 0.20, 0.34))
        page.insert_text((42, 52), "MarketPulse", fontsize=25, fontname="hebo", color=(1, 1, 1))
        if title:
            page.insert_text((42, 118), title[:90], fontsize=17, fontname="hebo", color=(0.08, 0.20, 0.34))
        return page

    page = new_page("Financial Research Report")
    page.insert_textbox(pymupdf.Rect(42, 150, 550, 300),
        f"{LABELS[agent]}\nDocument: {execution.get('filename') or 'Unknown document'}\n"
        f"Processed: {execution.get('upload_timestamp') or 'Date unavailable'}\n"
        f"Execution status: {execution.get('orchestration_status') or execution.get('status') or 'unknown'}",
        fontsize=11, fontname="helv", lineheight=1.5, color=(0.20, 0.25, 0.31))
    page.insert_text((42, 790), "Source-backed execution export · No new analysis was generated", fontsize=8, color=(0.4, 0.45, 0.5))
    toc.append([1, "Report information", 1])

    sections = [(LABELS[agent], payload)] if agent != "complete" else [
        ("Document Agent", payload.get("document_agent") or payload.get("document")),
        ("Extraction Agent", {"status": payload.get("statuses", {}).get("extraction_status"), "extraction": payload.get("extraction"), "validated metrics": payload.get("validated_extraction")}),
        ("Validation Agent", payload.get("validation")),
        ("Red Flag Agent", payload.get("red_flags")),
        ("Sequential Orchestrator", payload.get("orchestrator")),
        ("Deterministic Evaluation", payload.get("evaluation")),
    ]
    toc.append([1, "Contents", 2])
    page = new_page("Contents")
    page.insert_textbox(pymupdf.Rect(42, 145, 550, 790), "\n".join(f"• {title}" for title, data in sections if data), fontsize=12, fontname="helv", lineheight=1.7)
    for title, data in sections:
        if not data:
            continue
        page = new_page(title)
        toc.append([1, title, doc.page_count])
        y = 150
        lines = _walk_lines(data)
        if not lines:
            lines = ["No results were returned for this stage."]
        for line in lines:
            wrapped = textwrap.wrap(line, width=88, break_long_words=True, replace_whitespace=False) or [""]
            for text in wrapped:
                if y > 785:
                    page = new_page(title + " · continued")
                    y = 145
                safe_text = text.replace("₹", "INR ").replace("•", "-")
                page.insert_text((42, y), safe_text, fontsize=8.5, fontname="helv", color=(0.18, 0.22, 0.27))
                y += 13
        if agent == "complete" and title == "Extraction Agent":
            for chart_title, rows in _chart_groups(execution):
                if y > 635:
                    page = new_page("Financial charts · " + chart_title)
                    y = 150
                page.insert_text((42, y + 5), chart_title[:85], fontsize=10, fontname="hebo")
                y += 22
                values = [float(row["value"]) for row in rows]
                max_abs = max(map(abs, values)) or 1.0
                baseline = y + 45
                page.draw_line((50, baseline), (540, baseline), color=(0.35, 0.4, 0.45), width=0.7)
                width = min(46, 350 / len(rows))
                for index, row in enumerate(sorted(rows, key=lambda r: _period_sort_key(str(r.get("period"))))):
                    value = float(row["value"])
                    height = abs(value) / max_abs * 75
                    x = 65 + index * (420 / len(rows))
                    rect = pymupdf.Rect(x, baseline - height if value >= 0 else baseline, x + width, baseline if value >= 0 else baseline + height)
                    page.draw_rect(rect, color=None, fill=(0.08, 0.55, 0.48) if value >= 0 else (0.77, 0.24, 0.22))
                    page.insert_text((x - 5, baseline + 92), str(row.get("period"))[:14], fontsize=6.5)
                    page.insert_text((x - 5, baseline - height - 4 if value >= 0 else baseline + height + 10), str(row.get("value"))[:16], fontsize=7)
                y = baseline + 120
    if agent in {"complete", "extraction"} and _metric_rows(execution):
        rows = _metric_rows(execution)
        page = new_page("Validated financial metrics table")
        toc.append([1, "Validated financial metrics table", doc.page_count])
        columns = [(42, "Metric"), (145, "Value"), (215, "Period / scope"), (335, "Source location"), (440, "Evidence")]
        y = 145
        for x, label in columns:
            page.insert_text((x, y), label, fontsize=7, fontname="hebo", color=(0.08, 0.20, 0.34))
        y += 8
        page.draw_line((42, y), (552, y), color=(0.5, 0.55, 0.6), width=0.6)
        y += 14
        for metric in rows:
            if y > 780:
                page = new_page("Validated financial metrics · continued")
                y = 145
            amount = " ".join(str(metric.get(key)) for key in ("value", "currency", "unit") if metric.get(key) not in (None, ""))
            period_scope = " · ".join(str(metric.get(key)) for key in ("period", "reporting_scope", "statement_type") if metric.get(key))
            location = " · ".join(str(metric.get(key)) for key in ("source", "page", "sheet") if metric.get(key) not in (None, ""))
            evidence = str(metric.get("evidence") or "")
            cells = [str(metric.get("name") or ""), amount, period_scope, location, evidence]
            for (x, _), cell, max_width in zip(columns, cells, (16, 13, 18, 18, 20)):
                page.insert_textbox(pymupdf.Rect(x, y, x + max_width * 5.2, y + 40),
                                    "\n".join(textwrap.wrap(cell.replace("₹", "INR "), max_width)[:3]),
                                    fontsize=6.5, fontname="helv", color=(0.18, 0.22, 0.27), lineheight=1.1)
            y += 44
    doc.set_toc(toc)
    output = doc.tobytes(deflate=True)
    doc.close()
    if len(output) <= _PDF_CACHE_MAX_BYTES:
        with _PDF_CACHE_LOCK:
            _PDF_CACHE[cache_key] = output
            _PDF_CACHE.move_to_end(cache_key)
            cache_size = sum(len(item) for item in _PDF_CACHE.values())
            while cache_size > _PDF_CACHE_MAX_BYTES and _PDF_CACHE:
                _, removed = _PDF_CACHE.popitem(last=False)
                cache_size -= len(removed)
    return output


def build_csv(execution: dict[str, Any]) -> str:
    output = io.StringIO(newline="")
    fields = ["name", "value", "currency", "unit", "period", "reporting_scope", "statement_type", "source", "page", "sheet", "evidence"]
    writer = csv.DictWriter(output, fieldnames=fields, extrasaction="ignore")
    writer.writeheader()
    for metric in _metric_rows(execution):
        writer.writerow(metric)
    return output.getvalue()


def _period_sort_key(period: str) -> tuple[int, int, str]:
    match = re.search(r"(?:FY\s*)?(20\d{2}|\d{2})", period, re.IGNORECASE)
    if not match:
        return (0, 0, period.casefold())
    year = int(match.group(1))
    if year < 100:
        year += 2000 if year < 50 else 1900
    quarter = re.search(r"\bQ([1-4])\b", period, re.IGNORECASE)
    return (year, int(quarter.group(1)) if quarter else 0, period.casefold())


def safe_filename(execution: dict[str, Any], agent: str, extension: str) -> str:
    base = re.sub(r"[^A-Za-z0-9_-]+", "_", str(execution.get("filename") or "Document")).strip("_")[:60]
    label = {"document": "Document_Agent", "extraction": "Extraction_Agent", "validation": "Validation_Agent",
             "red_flag": "Red_Flag", "orchestrator": "Orchestrator", "complete": "Complete_Analysis"}[agent]
    return f"MarketPulse_{base}_{label}.{extension}"
