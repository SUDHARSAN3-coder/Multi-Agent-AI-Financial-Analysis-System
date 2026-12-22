"""Deterministic cross-checks for extracted values and their source locations."""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
from typing import Any

from backend.agents.extraction_agent import (
    CURRENCY_ALIASES, UNIT_ALIASES, _metric_concept_supported,
    _number_is_reported, _period_is_reported, _phrase_is_reported,
)


def _source_sections(document: dict[str, Any]) -> list[dict[str, Any]]:
    filename = str(document.get("filename") or "unknown")
    sections = [
        {"source": filename, "page": page.get("page"), "sheet": None, "text": str(page.get("text") or ""),
         "currency_headings": page.get("currency_headings") or []}
        for page in document.get("pages") or []
    ]
    for sheet in document.get("sheets") or []:
        text = "\n".join(" | ".join(map(str, row)) for row in sheet.get("rows") or [])
        sections.append({"source": filename, "page": None, "sheet": sheet.get("sheet_name"), "text": text})
    if not sections and document.get("content"):
        sections.append({"source": filename, "page": None, "sheet": None, "text": str(document["content"])})
    return sections


def validate_extraction(extraction: dict[str, Any], document: dict[str, Any]) -> dict[str, Any]:
    sections = _source_sections(document)
    errors: list[dict[str, Any]] = []
    validated: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    review_required: list[dict[str, Any]] = []
    metrics = extraction.get("metrics")
    if not isinstance(metrics, list):
        return {
            "status": "failed", "checked_metrics": 0, "errors": [{"reason": "Metrics must be an array."}],
            "validated_metrics": [], "rejected_metrics": [],
        }

    for index, metric in enumerate(metrics):
        reason = None
        if not isinstance(metric, dict):
            reason = "Metric must be an object."
        else:
            try:
                value = Decimal(str(metric.get("value")))
            except (InvalidOperation, ValueError):
                value = Decimal("NaN")
            if not value.is_finite():
                reason = "Metric value is not a finite number."
            else:
                evidence = str(metric.get("evidence") or "")
                source = str(metric.get("source") or "")
                matches = [
                    section for section in sections
                    if section["source"] == source
                    and section["page"] == metric.get("page")
                    and section["sheet"] == metric.get("sheet")
                    and evidence and evidence.casefold() in section["text"].casefold()
                ]
                if len(matches) != 1:
                    reason = "Evidence does not match the cited source location."
                elif not str(metric.get("period") or "").strip() or not _period_is_reported(str(metric["period"]), matches[0]["text"]):
                    reason = "Reporting period is missing or not supported at the cited source location."
                elif not _number_is_reported(value, evidence):
                    reason = "Metric value is not present in its evidence snippet."
                elif not _metric_concept_supported(str(metric.get("name") or ""), evidence, matches[0]["text"]):
                    reason = "Evidence does not support the requested financial metric concept."
                elif metric.get("currency") and not _currency_reported(metric, matches[0]):
                    reason = "Currency is not explicitly supported by the cited source."
                elif metric.get("unit") and not _unit_reported(metric, matches[0]["text"]):
                    reason = "Unit is not supported by the cited source."

        if reason:
            errors.append({"index": index, "name": metric.get("name") if isinstance(metric, dict) else None, "reason": reason})
            rejected.append({"index": index, "metric": metric, "review_reason": reason})
        else:
            validated.append(metric)

    for item in extraction.get("review_metrics") or []:
        if not isinstance(item, dict):
            continue
        reason = str(item.get("review_reason") or "Extraction requires manual review.")
        review_required.append({"index": None, "metric": item, "review_reason": reason})
        errors.append({"index": None, "name": item.get("name"), "reason": reason})

    if errors:
        status = "partial" if validated else "failed"
    elif extraction.get("status") == "partial":
        status = "partial"
    else:
        status = "success"
    return {
        "status": status,
        "checked_metrics": len(validated),
        "rejected_metrics": rejected,
        "review_required_metrics": review_required,
        "validated_metrics": validated,
        "errors": errors,
    }


def _currency_reported(metric: dict[str, Any], section: dict[str, Any]) -> bool:
    currency = str(metric.get("currency") or "").upper()
    if currency not in CURRENCY_ALIASES:
        return False
    if any(_phrase_is_reported(alias, section["text"]) for alias in CURRENCY_ALIASES[currency]):
        return True
    return any(
        isinstance(item, dict) and str(item.get("currency") or "").upper() == currency
        for item in section.get("currency_headings") or []
    )


def _unit_reported(metric: dict[str, Any], text: str) -> bool:
    unit = str(metric.get("unit") or "").casefold()
    return any(
        _phrase_is_reported(alias, text)
        for canonical, aliases in UNIT_ALIASES.items()
        if canonical == unit
        for alias in aliases
    )
