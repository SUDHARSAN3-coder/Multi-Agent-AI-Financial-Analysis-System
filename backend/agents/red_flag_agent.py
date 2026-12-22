"""Deterministic, evidence-linked screening rules for financial red flags."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import Any
from pydantic import BaseModel


AUDITOR_PATTERNS = (
    ("qualified_opinion", re.compile(r"(?<!un)\bqualified opinion\b", re.I), "High"),
    ("adverse_opinion", re.compile(r"\badverse opinion\b", re.I), "High"),
    ("disclaimer_of_opinion", re.compile(r"\bdisclaimer of opinion\b", re.I), "High"),
    ("material_weakness", re.compile(r"\bmaterial weakness(?:es)?\b", re.I), "High"),
    ("going_concern", re.compile(r"\bsubstantial doubt about (?:the entity.s )?ability to continue as a going concern\b", re.I), "High"),
    ("restatement", re.compile(r"\b(restated|restatement of) (?:the )?(?:financial statements|prior-period results)\b", re.I), "High"),
    ("auditor_resignation", re.compile(r"\b(auditor|independent accountant) (?:has )?(?:resigned|resignation)\b", re.I), "Medium"),
)
_NEGATION = re.compile(r"\b(no|not|without|never|unqualified|did not)\b(?:\s+\w+){0,5}\s*$", re.I)


def _decimal(value: Any) -> Decimal | None:
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def _as_mapping(value: Any, *, context: str) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, BaseModel):
        return value.model_dump(mode="python")
    raise TypeError(f"Unsupported {context} record type: {type(value).__name__}")


def _metric_ref(metric: Any) -> dict[str, Any]:
    metric = _as_mapping(metric, context="metric reference")
    return {
        key: metric.get(key)
        for key in ("name", "value", "period", "currency", "unit", "reporting_scope", "source", "page", "sheet", "evidence")
        if metric.get(key) is not None
    }


def _finding(
    code: str,
    severity: str,
    explanation: str,
    reason: str,
    metrics: list[dict[str, Any]],
) -> dict[str, Any]:
    refs = [_metric_ref(item) for item in metrics]
    sources = []
    for ref in refs:
        source = {key: ref[key] for key in ("source", "page", "sheet", "evidence") if key in ref}
        if source not in sources:
            sources.append(source)
    return {
        "code": code,
        "severity": severity,
        "title": code.replace("_", " ").title(),
        "explanation": explanation,
        "reason": reason,
        "supporting_metrics": refs,
        "sources": sources,
    }


def _auditor_findings(document: dict[str, Any], review_required: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    sections = []
    for page in document.get("pages") or []:
        sections.append((page.get("page"), None, str(page.get("text") or "")))
    for sheet in document.get("sheets") or []:
        text = "\n".join(" | ".join(map(str, row)) for row in sheet.get("rows") or [])
        sections.append((None, sheet.get("sheet_name"), text))
    if not sections and document.get("content"):
        sections.append((None, None, str(document["content"])))

    findings = []
    filename = str(document.get("filename") or "unknown")
    for page, sheet, text in sections:
        for code, pattern, severity in AUDITOR_PATTERNS:
            for match in pattern.finditer(text):
                prefix = text[max(0, match.start() - 40):match.start()]
                if _NEGATION.search(prefix):
                    continue
                left = text.rfind(".", 0, match.start()) + 1
                right = text.find(".", match.end())
                if right < 0:
                    right = len(text)
                evidence = text[left:right].strip()[:1000]
                if code == "material_weakness":
                    procedure = re.search(
                        r"\b(?:assess(?:ing|ment)?|test(?:ing)?|evaluat(?:e|ing)|consider(?:ing)?)\b.{0,100}\b(?:risk|whether|possibility)\b|\b(?:risk|possibility)\s+that\b",
                        evidence, re.I | re.S,
                    )
                    confirmed = re.search(
                        r"\b(?:identified|found|reported|concluded|determined)\s+(?:an?\s+)?material weakness\b|\bmaterial weakness(?:es)?\s+(?:was|were|has been|have been)\s+(?:identified|found|reported)\b|\bthere (?:is|was|were)\s+(?:an?\s+)?material weakness\b",
                        evidence, re.I,
                    )
                    if procedure or not confirmed:
                        if review_required is not None:
                            review_required.append({
                                "code": code, "status": "review_required",
                                "reason": "Material weakness terminology appears in a procedural or non-conclusive passage; no actual identified weakness is established.",
                                "source": filename, "page": page, "sheet": sheet,
                                "evidence": evidence,
                            })
                        continue
                ref = {
                    "name": "auditor_or_filing_language",
                    "value": match.group(0),
                    "period": None,
                    "source": filename,
                    "page": page,
                    "sheet": sheet,
                    "evidence": evidence,
                }
                findings.append(_finding(
                    code, severity,
                    f"The source contains the phrase ‘{match.group(0)}’. Review the cited passage and its context.",
                    "A risk-related auditor or filing phrase was explicitly present in the source text.",
                    [ref],
                ))
    return findings


def analyze_red_flags(
    extraction: dict[str, Any],
    document: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Screen extracted metrics and source text; missing values are reported as gaps, not findings."""
    metrics = extraction.get("metrics") or []
    calculations = extraction.get("calculations") or []
    metrics = [_as_mapping(item, context="metric") for item in metrics]
    calculations = [_as_mapping(item, context="calculation") for item in calculations]
    by_name: dict[str, list[dict[str, Any]]] = {}
    by_period: dict[str, list[dict[str, Any]]] = {}
    for metric in metrics:
        by_name.setdefault(str(metric.get("name")), []).append(metric)
        by_period.setdefault(str(metric.get("period")), []).append(metric)

    findings: list[dict[str, Any]] = []
    review_required: list[dict[str, Any]] = []
    for name in (
        "revenue_growth", "net_profit_growth", "operating_profit_growth",
        "operating_cash_flow_growth", "total_debt_growth",
    ):
        for calculation in (item for item in calculations if item.get("name") == name):
            value = _decimal(calculation.get("value"))
            if name == "total_debt_growth":
                if value is None or value <= 0:
                    continue
                severity = "High" if value >= 20 else ("Medium" if value >= 10 else "Low")
                findings.append(_finding(
                    "increasing_debt", severity,
                    f"Total debt increased by {value}% for {calculation.get('period')}.",
                    "A deterministic period-over-period debt calculation is positive; assess repayment capacity and context.",
                    calculation.get("sources") or [],
                ))
                continue
            if value is None or value >= 0:
                continue
            severity = "High" if value <= -20 else ("Medium" if value <= -5 else "Low")
            sources = calculation.get("sources") or []
            findings.append(_finding(
                "declining_" + name.removesuffix("_growth"), severity,
                f"{name.removesuffix('_growth').replace('_', ' ').title()} changed by {value}% for {calculation.get('period')}.",
                "A deterministic period-over-period calculation is negative; assess its magnitude and reporting basis.",
                sources,
            ))

    for margin_name in ("profit_margin", "operating_margin"):
        margin_groups: dict[tuple[str, int, str | None], list[dict[str, Any]]] = {}
        for item in (
            item for item in calculations
            if item.get("name") == margin_name and _decimal(item.get("value")) is not None
        ):
            margin_groups.setdefault((*_period_group_key(str(item.get("period") or "")), item.get("reporting_scope")), []).append(item)
        for margins in margin_groups.values():
            margins.sort(key=lambda item: (_period_sort_key(str(item.get("period") or "")), str(item.get("period") or "")))
            for previous, current in zip(margins, margins[1:]):
                previous_value = _decimal(previous.get("value"))
                current_value = _decimal(current.get("value"))
                if previous_value is None or current_value is None or current_value >= previous_value:
                    continue
                drop = previous_value - current_value
                severity = "High" if drop >= 10 else ("Medium" if drop >= 5 else "Low")
                findings.append(_finding(
                    "falling_profit_margin", severity,
                    f"{margin_name.replace('_', ' ').title()} fell from {previous_value}% ({previous.get('period')}) to {current_value}% ({current.get('period')}).",
                    "Both margins were deterministically calculated from source-backed profit and revenue values on matching bases.",
                    (previous.get("sources") or []) + (current.get("sources") or []),
                ))

    for name, values in by_name.items():
        grouped: dict[tuple, list[dict[str, Any]]] = {}
        for item in values:
            # Missing basis fields mean comparability is not established.
            if not item.get("currency") or not item.get("unit") or not item.get("reporting_scope"):
                continue
            if not _metric_concept_supported_for_risk(item):
                continue
            key = (str(item.get("period")), str(item.get("currency")).upper(),
                   str(item.get("unit")).casefold(), str(item.get("reporting_scope")).casefold())
            grouped.setdefault(key, []).append(item)
        for (period, _currency, _unit, _scope), same_period in grouped.items():
            distinct = {_decimal(item.get("value")) for item in same_period}
            distinct.discard(None)
            if len(distinct) > 1:
                findings.append(_finding(
                    "inconsistent_reported_values", "Medium",
                    f"The source contains multiple {name.replace('_', ' ')} values for {period}.",
                    "Conflicting extracted values may reflect restatements, table context, or extraction ambiguity; verify the source before relying on them.",
                    same_period,
                ))

    for metric in metrics:
        value = _decimal(metric.get("value"))
        if value is None:
            continue
        name = metric.get("name")
        if name == "operating_cash_flow" and value < 0:
            findings.append(_finding(
                "negative_operating_cash_flow", "Medium",
                f"Operating cash flow is negative for {metric.get('period')}.",
                "Negative reported operating cash flow can indicate pressure on cash generation; evaluate alongside the full cash flow statement.",
                [metric],
            ))
        elif name == "total_debt" and value < 0:
            findings.append(_finding(
                "negative_reported_debt", "Medium",
                f"Total debt is reported as a negative value for {metric.get('period')}.",
                "Debt is usually nonnegative; verify whether the figure is a sign convention or an extraction issue.",
                [metric],
            ))
        elif name == "free_cash_flow" and value < 0:
            findings.append(_finding(
                "negative_free_cash_flow", "Medium",
                f"Free cash flow is reported as negative for {metric.get('period')}.",
                "The negative figure is explicitly reported in the source; confirm its definition and calculation policy.",
                [metric],
            ))

    for calculation in calculations:
        name = calculation.get("name")
        value = _decimal(calculation.get("value"))
        if value is None:
            continue
        if name == "current_ratio" and value < 1:
            severity = "High" if value < Decimal("0.5") else "Medium"
            findings.append(_finding(
                "low_current_ratio", severity,
                f"The calculated current ratio is {value} for {calculation.get('period')}.",
                "Current assets are below current liabilities on the reported basis.",
                calculation.get("sources") or [],
            ))
        elif name == "debt_to_equity" and value > 2:
            severity = "High" if value > 3 else "Medium"
            findings.append(_finding(
                "high_debt_to_equity", severity,
                f"The calculated debt-to-equity ratio is {value} for {calculation.get('period')}.",
                "Reported debt exceeds the selected screening threshold relative to equity; thresholds are general heuristics, not industry-specific advice.",
                calculation.get("sources") or [],
            ))
        elif name == "debt_to_assets" and value > Decimal("0.7"):
            severity = "High" if value > Decimal("0.85") else "Medium"
            findings.append(_finding(
                "high_debt_to_assets", severity,
                f"The calculated debt-to-assets ratio is {value} for {calculation.get('period')}.",
                "Reported debt exceeds the general screening threshold relative to total assets.",
                calculation.get("sources") or [],
            ))
        elif name in ("profit_margin", "operating_margin") and value < 0:
            findings.append(_finding(
                "negative_profitability", "High",
                f"The calculated {name.replace('_', ' ')} is {value}% for {calculation.get('period')}.",
                "The source-backed profit figure is negative relative to the comparable revenue figure.",
                calculation.get("sources") or [],
            ))

    findings.extend(_auditor_findings(document or {}, review_required))
    unique: dict[tuple, dict[str, Any]] = {}
    for finding in findings:
        key = (finding["code"], finding["severity"], tuple(
            (ref.get("name"), ref.get("value"), ref.get("period"), ref.get("page"), ref.get("source"))
            for ref in finding["supporting_metrics"]
        ))
        unique[key] = finding

    data_gaps = [
        {"metric": name, "reason": "No source-supported value was extracted; this is missing information, not a confirmed anomaly."}
        for name in extraction.get("missing_metrics") or []
    ]
    expected_metrics = {
        "revenue", "net_profit", "operating_profit", "operating_cash_flow",
        "total_assets", "total_liabilities", "total_debt", "eps",
    }
    missing_expected = sorted(
        expected_metrics.intersection(set(extraction.get("missing_metrics") or []))
    )
    screening_limited = (
        str(extraction.get("status") or "").casefold() in {"partial", "failed"}
        or bool(extraction.get("failed_sections"))
        or bool(extraction.get("review_metrics"))
        or bool(missing_expected)
    )
    screening_note = (
        "Risk screening is limited because extraction is partial or expected metrics are missing; "
        "zero findings do not prove absence of financial risk."
        if screening_limited
        else "Risk screening completed against the available source-supported extraction; "
             "zero findings do not prove absence of financial risk."
    )
    return {
        "status": "success",
        "findings": list(unique.values()),
        "review_required": _dedupe_review_required(review_required),
        "data_gaps": data_gaps,
        "screening_status": "limited" if screening_limited else "complete",
        "screening_limited": screening_limited,
        "missing_expected_metrics": missing_expected,
        "screening_note": screening_note,
    }


def _metric_concept_supported_for_risk(metric: dict[str, Any]) -> bool:
    name = str(metric.get("name") or "")
    evidence = str(metric.get("evidence") or "")
    if name == "expenses":
        return bool(re.search(r"^\s*(?:total expenses|total expenditure)\s*$", evidence, re.I | re.M))
    labels = {
        "revenue": r"\b(?:revenue|income from operations|total income)\b",
        "operating_revenue": r"\b(?:revenue from operations|operating revenue|income from operations)\b",
        "net_profit": r"\b(?:net profit|profit after tax|profit for the year|net income)\b",
        "operating_profit": r"\b(?:operating profit|profit from operations|EBIT)\b",
        "total_debt": r"\b(?:total debt|total borrowings)\b",
        "operating_cash_flow": r"\b(?:operating cash flow|cash flow from operating activities|net cash from operating activities|net cash flows? generated from operating activities)\b",
        "investing_cash_flow": r"\b(?:cash flow from investing activities|net cash (?:flow )?used in investing activities)\b",
        "financing_cash_flow": r"\b(?:cash flow from financing activities|net cash (?:flow )?used in financing activities)\b",
        "total_assets": r"\btotal assets\b",
        "current_assets": r"\bcurrent assets\b",
        "total_liabilities": r"\btotal liabilities\b",
        "current_liabilities": r"\bcurrent liabilities\b",
        "shareholders_equity": r"\b(?:shareholders'? equity|total equity)\b",
        "gross_profit": r"\bgross profit\b",
        "eps": r"\b(?:earnings per share|EPS)\b",
    }
    pattern = labels.get(name)
    return bool(pattern and re.search(pattern, evidence, re.I))


def _dedupe_review_required(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    unique: dict[tuple, dict[str, Any]] = {}
    for item in items:
        key = (item.get("code"), re.sub(r"\s+", " ", str(item.get("evidence") or "")).casefold())
        unique.setdefault(key, item)
    return list(unique.values())


def _period_sort_key(period: str) -> tuple[int, int]:
    year_match = re.search(r"(20\d{2}|FY\s*['â€™]?\d{2})", period, re.I)
    if not year_match:
        return (0, 0)
    token = year_match.group(1)
    if token[:2].casefold() == "fy":
        short_year = int(re.search(r"\d{2}", token).group(0))
        year = 2000 + short_year if short_year < 50 else 1900 + short_year
    else:
        year = int(token)
    quarter = re.search(r"\bQ([1-4])\b", period, re.I)
    return year, int(quarter.group(1)) if quarter else 0


def _period_group_key(period: str) -> tuple[str, int]:
    quarter = re.search(r"\bQ([1-4])\b", period, re.I)
    return ("quarter", int(quarter.group(1))) if quarter else ("annual", 0)
