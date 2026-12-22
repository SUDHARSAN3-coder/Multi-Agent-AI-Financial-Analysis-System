"""Deterministic evaluation of extraction, validation, and risk evidence.

Scores describe technical evidence quality only. They are not investment advice,
an audit opinion, or a financial-health score.
"""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
from pathlib import PurePath
import re
from typing import Any

from backend.agents.extraction_agent import (
    CURRENCY_ALIASES,
    METRIC_NAMES,
    UNIT_ALIASES,
    _number_is_reported,
    _metric_concept_supported,
    _period_is_reported,
    _phrase_is_reported,
)


WEIGHTS = {
    "extraction_completeness": 25,
    "source_evidence": 20,
    "data_validity": 20,
    "reporting_scope": 10,
    "validation_quality": 15,
    "risk_coverage": 10,
}
VALID_SEVERITIES = {"informational", "low", "medium", "high", "critical"}
MONETARY_METRICS = {
    "revenue", "operating_revenue", "expenses", "operating_expenses", "gross_profit",
    "operating_profit", "net_profit", "total_assets", "current_assets", "total_liabilities",
    "current_liabilities", "total_debt", "shareholders_equity", "operating_cash_flow",
    "investing_cash_flow", "financing_cash_flow", "free_cash_flow",
}


def _sections(document: dict[str, Any] | None, fallback: str = "") -> list[dict[str, Any]]:
    document = document or {}
    filename = str(document.get("filename") or "unknown")
    result = [
        {"source": filename, "page": page.get("page"), "sheet": None,
         "text": str(page.get("text") or ""),
         "currency_headings": page.get("currency_headings") or []}
        for page in document.get("pages") or []
    ]
    for sheet in document.get("sheets") or []:
        text = "\n".join(" | ".join(map(str, row)) for row in sheet.get("rows") or [])
        result.append({"source": filename, "page": None,
                       "sheet": str(sheet.get("sheet_name") or "Sheet"),
                       "text": text, "currency_headings": []})
    if not result:
        text = str(document.get("content") or fallback or "")
        if text:
            result.append({"source": filename, "page": None, "sheet": None,
                           "text": text, "currency_headings": []})
    return result


def _metric_section(metric: dict[str, Any], sections: list[dict[str, Any]]) -> dict[str, Any] | None:
    source = str(metric.get("source") or "")
    source_name = PurePath(source).name.casefold()
    try:
        page = int(metric["page"]) if metric.get("page") is not None else None
    except (TypeError, ValueError):
        page = None
    sheet = str(metric.get("sheet")) if metric.get("sheet") is not None else None
    matches = [
        item for item in sections
        if item["source"].casefold() == source.casefold()
        or PurePath(item["source"]).name.casefold() == source_name
        if source
    ]
    matches = [item for item in matches if item["page"] == page and item["sheet"] == sheet]
    return matches[0] if len(matches) == 1 else None


def _scope(text: str) -> str | None:
    standalone = "standalone" in text.casefold()
    consolidated = "consolidated" in text.casefold()
    if standalone == consolidated:
        return None
    return "standalone" if standalone else "consolidated"


def _currency_supported(metric: dict[str, Any], section: dict[str, Any]) -> bool:
    currency = str(metric.get("currency") or "").upper()
    if not currency:
        return True
    if currency not in CURRENCY_ALIASES:
        return False
    text = section["text"]
    if any(_phrase_is_reported(alias, text) for alias in CURRENCY_ALIASES[currency]):
        return True
    return any(
        str(heading.get("currency") or "").upper() == currency
        for heading in section.get("currency_headings") or []
        if isinstance(heading, dict)
    )


def _unit_supported(metric: dict[str, Any], text: str) -> bool:
    unit = str(metric.get("unit") or "").casefold().strip()
    if not unit:
        return True
    aliases = next((values for canonical, values in UNIT_ALIASES.items()
                    if unit == canonical.casefold() or unit in {v.casefold() for v in values}), None)
    return bool(aliases and any(_phrase_is_reported(alias, text) for alias in aliases))


def _finite_number(value: Any) -> bool:
    try:
        number = Decimal(str(value).replace(",", "").strip())
    except (InvalidOperation, ValueError, TypeError):
        return False
    return number.is_finite()


def _severity_matches_rule(finding: dict[str, Any]) -> bool:
    """Check the emitted severity against the existing deterministic flag thresholds."""
    code = str(finding.get("code") or "")
    severity = str(finding.get("severity") or "").casefold()
    explanation = str(finding.get("explanation") or "")
    numeric = re.search(r"-?\d+(?:\.\d+)?", explanation.replace(",", ""))
    value = Decimal(numeric.group(0)) if numeric else None
    if code == "increasing_debt":
        expected = ("high" if value >= 20 else "medium" if value >= 10 else "low") if value is not None and value > 0 else None
    elif code.startswith("declining_"):
        expected = ("high" if value <= -20 else "medium" if value <= -5 else "low") if value is not None and value < 0 else None
    elif code == "falling_profit_margin":
        margins = re.search(
            r"fell from\s+(-?\d+(?:\.\d+)?)%.*?\bto\s+(-?\d+(?:\.\d+)?)%",
            explanation, re.I,
        )
        drop = Decimal(margins.group(1)) - Decimal(margins.group(2)) if margins else None
        expected = ("high" if drop >= 10 else "medium" if drop >= 5 else "low") if drop is not None and drop > 0 else None
    elif code == "low_current_ratio":
        expected = ("high" if value < Decimal("0.5") else "medium") if value is not None and value < 1 else None
    elif code == "high_debt_to_equity":
        expected = ("high" if value > 3 else "medium") if value is not None and value > 2 else None
    elif code == "high_debt_to_assets":
        expected = ("high" if value > Decimal("0.85") else "medium") if value is not None and value > Decimal("0.7") else None
    elif code in {"qualified_opinion", "adverse_opinion", "disclaimer_of_opinion",
                  "material_weakness", "going_concern", "restatement"}:
        expected = "high"
    elif code in {"auditor_resignation", "inconsistent_reported_values",
                  "negative_operating_cash_flow", "negative_reported_debt", "negative_free_cash_flow"}:
        expected = "medium"
    elif code == "negative_profitability":
        expected = "high"
    else:
        return False
    return expected is not None and severity == expected


def _score(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        return 0
    return max(0, min(100, round(100 * numerator / denominator)))


def _metric_identity(metric: dict[str, Any]) -> tuple[str, str, str, str, str]:
    return tuple(str(metric.get(key) or "") for key in ("name", "value", "source", "page", "period"))


def evaluate_analysis(
    source_context: str = "",
    analysis: str = "",
    extraction_result: dict[str, Any] | None = None,
    red_flag_result: dict[str, Any] | None = None,
    client: Any | None = None,
    *,
    document: dict[str, Any] | None = None,
    validation_result: dict[str, Any] | None = None,
    extraction_status: str | None = None,
    red_flag_status: str | None = None,
) -> dict[str, Any]:
    """Score supplied pipeline outputs locally; never calls an LLM or provider."""
    del analysis, client  # Kept in the signature for compatibility with old callers.
    extraction = extraction_result or {}
    validation = validation_result or {}
    red_flags = red_flag_result or {}
    sections = _sections(document, source_context)
    extracted = [item for item in extraction.get("metrics") or [] if isinstance(item, dict)]
    validator_accepted = [item for item in validation.get("validated_metrics", extracted) or [] if isinstance(item, dict)]
    accepted: list[dict[str, Any]] = []
    rejected = [item for item in validation.get("rejected_metrics") or [] if isinstance(item, dict)]
    review_metrics = [item for item in extraction.get("review_metrics") or [] if isinstance(item, dict)]
    review_metrics.extend(
        {**item["metric"], "review_reason": item.get("review_reason")}
        for item in validation.get("review_required_metrics") or []
        if isinstance(item, dict) and isinstance(item.get("metric"), dict)
    )
    rejected_identities = {
        _metric_identity(item.get("metric") if isinstance(item.get("metric"), dict) else item)
        for item in rejected
    }
    review_metrics = [item for item in review_metrics if _metric_identity(item) not in rejected_identities]
    failed_batches = [item for item in extraction.get("failed_sections") or [] if isinstance(item, dict)]
    missing = sorted({str(item) for item in extraction.get("missing_metrics") or []})

    accepted_names = {str(item.get("name") or "") for item in validator_accepted}
    expected_names = accepted_names | {str(item.get("name") or "") for item in extracted} | set(missing)
    expected_names.discard("")
    if not expected_names:
        expected_names = set(METRIC_NAMES)
    completeness = _score(len(accepted_names - set(missing)), len(expected_names))
    incomplete = bool(missing or failed_batches or review_metrics or extraction_status == "partial"
                      or extraction.get("status") == "partial")
    if (failed_batches or review_metrics or extraction_status == "partial"
            or extraction.get("status") == "partial") and completeness == 100:
        completeness = 80

    evidence_ok = 0
    data_ok = 0
    scope_ok = 0
    scope_checks: list[dict[str, Any]] = []
    invalid_periods: list[str] = []
    missing_evidence: list[str] = []
    scope_mismatches: list[str] = []
    metric_checks: list[dict[str, Any]] = []
    evaluated_review: list[dict[str, Any]] = []
    for metric in validator_accepted:
        label = str(metric.get("name") or "metric")
        section = _metric_section(metric, sections)
        evidence = str(metric.get("evidence") or "").strip()
        metric_source = str(metric.get("source") or "").strip()
        location_ok = section is not None and bool(metric_source) and (
            metric.get("page") is not None or metric.get("sheet") is not None
        )
        citation_ok = bool(location_ok and evidence and evidence.casefold() in section["text"].casefold())
        concept_ok = bool(citation_ok and _metric_concept_supported(label, evidence, section["text"]))
        if concept_ok:
            evidence_ok += 1
        else:
            missing_evidence.append(label)

        period = str(metric.get("period") or "").strip()
        numeric_ok = _finite_number(metric.get("value"))
        period_ok = bool(section and period and _period_is_reported(period, section["text"]))
        if not period_ok:
            invalid_periods.append(label)
        valid_data = bool(
            numeric_ok and period_ok and section and concept_ok
            and _number_is_reported(Decimal(str(metric.get("value")).replace(",", "")), evidence)
            and _currency_supported(metric, section)
            and _unit_supported(metric, section["text"])
            and (label not in MONETARY_METRICS or (metric.get("currency") and metric.get("unit")))
        )
        if valid_data:
            data_ok += 1

        scope = _scope(section["text"]) if section else None
        declared_scope = str(metric.get("reporting_scope") or metric.get("statement_type") or "").casefold()
        scope_pass = scope is not None and (not declared_scope or declared_scope == scope)
        if scope_pass:
            scope_ok += 1
        elif scope is not None and declared_scope:
            scope_mismatches.append(label)
        scope_checks.append({"metric": label, "period": period or None,
                             "scope": scope or "unknown", "source": metric.get("source"),
                             "page": metric.get("page"), "value": metric.get("value"),
                             "status": "passed" if scope_pass else "review"})
        checks = {
            "metric": label, "source_page": metric.get("page"),
            "evidence_location": location_ok,
            "evidence_supports_concept": concept_ok,
            "numeric_value_supported": bool(numeric_ok and section and _number_is_reported(Decimal(str(metric.get("value")).replace(",", "")), evidence)),
            "period_supported": period_ok,
            "unit_and_currency_supported": bool(section and _currency_supported(metric, section) and _unit_supported(metric, section["text"])
                                                 and (label not in MONETARY_METRICS or (metric.get("currency") and metric.get("unit")))),
            "reporting_scope_supported": scope_pass,
        }
        failed = [key for key, passed in checks.items() if key not in {"metric", "source_page"} and not passed]
        checks["failed_checks"] = failed
        metric_checks.append(checks)
        if not failed:
            accepted.append(metric)
        else:
            evaluated_review.append({"name": label, "value": str(metric.get("value")),
                                     "source": metric.get("source"), "page": metric.get("page"),
                                     "review_reason": ", ".join(failed)})

    review_metrics.extend(evaluated_review)
    accepted_names = {str(item.get("name") or "") for item in accepted}

    source_score = _score(evidence_ok, len(validator_accepted))
    data_score = _score(data_ok, len(validator_accepted))
    scope_score = _score(scope_ok, len(validator_accepted))

    validation_status = str(validation.get("status") or "missing")
    checked = len(accepted) + len(rejected) + len(review_metrics)
    validation_score = _score(len(accepted), checked)
    if validation_status == "failed":
        validation_score = 0
    elif validation_status in {"missing", "skipped"}:
        validation_score = 0

    findings = [item for item in red_flags.get("findings") or [] if isinstance(item, dict)]
    risk_supported = 0
    unsupported_risks: list[str] = []
    for finding in findings:
        severity_ok = str(finding.get("severity") or "").casefold() in VALID_SEVERITIES
        source_refs = finding.get("sources") or []
        refs_ok = bool(source_refs) and all(
            isinstance(ref, dict)
            and _metric_section(ref, sections) is not None
            and bool(str(ref.get("evidence") or "").strip())
            and str(ref.get("evidence")).casefold() in _metric_section(ref, sections)["text"].casefold()
            for ref in source_refs
        )
        if severity_ok and refs_ok and _severity_matches_rule(finding):
            risk_supported += 1
        else:
            unsupported_risks.append(str(finding.get("title") or finding.get("code") or "risk finding"))
    effective_red_flag_status = str(red_flags.get("status") or red_flag_status or "unknown")
    risk_score = _score(risk_supported, len(findings)) if findings else 100
    if effective_red_flag_status in {"failed", "skipped"}:
        risk_score = 0

    category_scores = {
        "extraction_completeness": completeness,
        "source_evidence": source_score,
        "data_validity": data_score,
        "reporting_scope": scope_score,
        "validation_quality": validation_score,
        "risk_coverage": risk_score,
    }
    overall = round(sum(category_scores[key] * weight for key, weight in WEIGHTS.items()) / 100)
    failed_checks: list[str] = []
    warnings: list[str] = []
    deductions: list[dict[str, Any]] = []
    if missing:
        failed_checks.append(f"{len(missing)} expected metric category/categories are missing.")
    if failed_batches:
        failed_checks.append(f"{len(failed_batches)} extraction batch(es) failed; affected sections remain unresolved.")
    if extraction_status in {"failed", "skipped"}:
        failed_checks.append(f"Extraction stage status is {extraction_status}; completeness cannot be confirmed.")
    if missing_evidence:
        failed_checks.append(f"{len(missing_evidence)} candidate metric(s) lack evidence that supports the metric concept at the cited source.")
    if invalid_periods:
        failed_checks.append(f"{len(invalid_periods)} accepted metric(s) have an unsupported or invalid reporting period.")
    if data_score < 100 and validator_accepted:
        failed_checks.append("One or more candidate metrics failed numeric, unit, currency, or period source checks and were moved to review-required.")
    if scope_mismatches:
        failed_checks.append(f"{len(scope_mismatches)} metric(s) declare a reporting scope that conflicts with their cited statement page.")
    if scope_score < 100:
        warnings.append("Reporting scope could not be established for every accepted metric from its cited statement page.")
    if validation_status in {"missing", "skipped", "failed"}:
        failed_checks.append(f"Validation stage status is {validation_status}; accepted metrics are not fully verified.")
    if rejected:
        warnings.append(f"Validation rejected {len(rejected)} metric(s).")
    if review_metrics:
        warnings.append(f"{len(review_metrics)} extraction metric(s) require review.")
    if findings and unsupported_risks:
        failed_checks.append(f"{len(unsupported_risks)} risk finding(s) lack supported evidence or a valid severity.")
    if effective_red_flag_status in {"failed", "skipped"}:
        failed_checks.append(f"Risk stage status is {effective_red_flag_status}; risk coverage could not be evaluated.")
    elif not findings:
        warnings.append("No risk findings were supplied; risk scoring covers evidence completeness only.")
    if incomplete and not missing and not failed_batches:
        warnings.append("Extraction reported a partial status despite no listed missing metrics or failed batches.")

    for category, weight in WEIGHTS.items():
        score = category_scores[category]
        if score < 100:
            deductions.append({
                "category": category,
                "points": round(weight * (100 - score) / 100, 2),
                "reason": next((item for item in failed_checks if {
                    "extraction_completeness": "metric", "source_evidence": "citation",
                    "data_validity": "metric", "reporting_scope": "scope",
                    "validation_quality": "Validation", "risk_coverage": "risk finding",
                }[category].casefold() in item.casefold()),
                    f"Category scored {score}/100."),
            })

    hard_failure = (bool(failed_batches) or bool(missing) or bool(missing_evidence)
                    or bool(invalid_periods) or bool(scope_mismatches)
                    or bool(unsupported_risks)
                    or extraction_status in {"failed", "skipped"}
                    or effective_red_flag_status in {"failed", "skipped"}
                    or validation_status in {"failed", "missing", "skipped"})
    if overall >= 85 and not hard_failure and all(score == 100 for score in category_scores.values()):
        verdict = "Pass"
    elif overall >= 60:
        verdict = "Partial Pass"
    else:
        verdict = "Fail"

    return {
        "status": "success",
        "score_type": "technical_evaluation_quality",
        "overall_score": overall,
        "category_scores": category_scores,
        "weights": WEIGHTS.copy(),
        "formula": "Overall = sum(category score × category weight) / 100; rounded to nearest integer.",
        "verdict": verdict,
        "failed_checks": failed_checks,
        "warnings": warnings,
        "deductions": deductions,
        "counts": {
            "expected_metric_categories": len(expected_names),
            "successfully_extracted_categories": len(accepted_names - set(missing)),
            "missing_metric_categories": len(missing),
            "failed_extraction_batches": len(failed_batches),
            "accepted_metrics": len(accepted),
            "rejected_metrics": len(rejected),
            "review_required_metrics": len(review_metrics),
            "failed_validation_checks": len(validation.get("errors") or []),
            "risk_findings": len(findings),
            "supported_risk_findings": risk_supported,
        },
        "missing_metrics": missing,
        "failed_sections": failed_batches,
        "scope_checks": scope_checks,
        "metric_checks": metric_checks,
        "issues": failed_checks + warnings,
        "recommendations": ["Review every failed check and unresolved source section before relying on the extraction."],
        "disclaimer": "Technical evidence-quality score only; not an investment recommendation, financial-health score, or audit opinion.",
    }
