"""Deterministic comparisons of validated, source-backed financial metrics."""

from __future__ import annotations

from collections import defaultdict
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Any


MAX_METRICS_PER_SUBJECT = 1000
SUPPORTED_METRICS = {
    "revenue", "operating_revenue", "operating_profit", "gross_profit", "net_profit",
    "expenses", "operating_expenses", "employee_expenses", "finance_costs", "depreciation", "other_expenses",
    "total_assets", "total_liabilities", "shareholders_equity",
    "total_debt", "current_assets", "current_liabilities", "operating_cash_flow",
    "investing_cash_flow", "financing_cash_flow", "free_cash_flow", "eps",
    "profit_margin", "operating_margin", "current_ratio", "debt_to_equity_ratio",
    "return_on_assets", "return_on_equity",
}
RATIO_METRICS = {"profit_margin", "operating_margin", "current_ratio", "debt_to_equity_ratio", "return_on_assets", "return_on_equity"}
PERCENTAGE_METRICS = {"profit_margin", "operating_margin", "return_on_assets", "return_on_equity"}
MONETARY_METRICS = SUPPORTED_METRICS - RATIO_METRICS - {"eps"}
METRIC_ALIASES = {
    "revenue": ("revenue", "total revenue", "sales", "turnover"),
    "operating_revenue": ("operating revenue", "revenue from operations", "revenue from operation"),
    "operating_profit": ("operating profit", "profit from operations", "ebit"),
    "gross_profit": ("gross profit",), "net_profit": ("net profit", "profit after tax", "pat", "net income"),
    "expenses": ("total expenses", "total expenditure"),
    "operating_expenses": ("operating expenses",),
    "employee_expenses": ("employee expenses", "employee benefits expense", "employee benefit expenses"),
    "finance_costs": ("finance costs", "finance cost"),
    "depreciation": ("depreciation", "depreciation and amortisation", "depreciation and amortization"),
    "other_expenses": ("other expenses",),
    "total_assets": ("total assets",), "total_liabilities": ("total liabilities",),
    "shareholders_equity": ("shareholders equity", "shareholders' equity", "total shareholders equity", "total equity", "equity"),
    "total_debt": ("total debt", "borrowings", "total borrowings"),
    "current_assets": ("current assets",), "current_liabilities": ("current liabilities",),
    "operating_cash_flow": ("operating cash flow", "cash flow from operating activities", "net cash from operating activities"),
    "investing_cash_flow": ("investing cash flow", "cash flow from investing activities", "net cash used in investing activities"),
    "financing_cash_flow": ("financing cash flow", "cash flow from financing activities", "net cash from financing activities"),
    "free_cash_flow": ("free cash flow",), "eps": ("eps", "earnings per share", "basic earnings per share", "diluted earnings per share"),
    "profit_margin": ("profit margin", "net profit margin", "net margin"),
    "operating_margin": ("operating margin",), "current_ratio": ("current ratio",),
    "debt_to_equity_ratio": ("debt to equity ratio", "debt-equity ratio", "debt/equity ratio"),
    "return_on_assets": ("return on assets", "roa"),
    "return_on_equity": ("return on equity", "roe"),
}
def _normalized_metric_text(value: Any) -> str:
    return re.sub(r"[^a-z0-9%]+", " ", str(value or "").casefold()).strip()


_ALIASES_TO_NAME = {_normalized_metric_text(alias): name for name, aliases in METRIC_ALIASES.items() for alias in aliases}

# Factors convert explicit money-unit scales to the currency's base unit. Ratios,
# percentages and per-share values remain in their reported unit and are never scaled.
_MONEY_FACTORS = {
    "rupee": Decimal(1), "rupees": Decimal(1), "inr": Decimal(1),
    "thousand": Decimal(1000), "thousands": Decimal(1000),
    "lakh": Decimal(100000), "lakhs": Decimal(100000), "lac": Decimal(100000),
    "crore": Decimal(10000000), "crores": Decimal(10000000),
    "million": Decimal(1000000), "millions": Decimal(1000000),
    "billion": Decimal(1000000000), "billions": Decimal(1000000000),
}


def _number(value: Any) -> Decimal | None:
    try:
        result = Decimal(str(value).replace(",", "").strip())
    except (InvalidOperation, TypeError, ValueError):
        return None
    return result if result.is_finite() else None


def _metric_name(value: Any) -> str:
    name = _normalized_metric_text(value)
    return _ALIASES_TO_NAME.get(name, name.replace(" ", "_"))


def _canonical_unit(unit: str, currency: str) -> tuple[str, Decimal] | None:
    normalized = re.sub(r"\s+", " ", unit.casefold().strip())
    if normalized in {"%", "percent", "percentage", "ratio", "times", "x"}:
        return ("percent" if normalized in {"%", "percent", "percentage"} else "ratio", Decimal(1))
    if normalized in {"per share", "share", "shares"}:
        return ("per share", Decimal(1))
    if normalized in _MONEY_FACTORS:
        return (f"money:{currency}", _MONEY_FACTORS[normalized])
    return None


def _metric_unit_info(name: str, unit: str, currency: str) -> tuple[str, Decimal] | None:
    info = _canonical_unit(unit, currency)
    if info and name in PERCENTAGE_METRICS:
        if info[0] == "ratio":
            return "percentage:margin", info[1] * Decimal(100)
        if info[0] == "percent":
            return "percentage:margin", info[1]
    return info


_CALCULATION_METRICS = {
    "profit_margin": ("profit_margin", "net_profit / revenue * 100", "percent"),
    "operating_margin": ("operating_margin", "operating_profit / revenue * 100", "percent"),
    "current_ratio": ("current_ratio", "current_assets / current_liabilities", "ratio"),
    "debt_to_equity": ("debt_to_equity_ratio", "total_debt / shareholders_equity", "ratio"),
}


def _validated_calculation_records(validated: dict[str, Any]) -> list[dict[str, Any]]:
    """Expose deterministic ratios only when their source metrics are validated."""
    source_metrics = validated.get("metrics") or []
    if not isinstance(source_metrics, list):
        return []
    raw_names = {
        (_metric_name(item.get("name")), str(item.get("period") or ""),
         str(item.get("reporting_scope") or "").casefold())
        for item in source_metrics if isinstance(item, dict)
    }
    records = []
    for calculation in validated.get("calculations") or []:
        if not isinstance(calculation, dict):
            continue
        definition = _CALCULATION_METRICS.get(str(calculation.get("name") or ""))
        if not definition:
            continue
        name, expected_formula, unit = definition
        if str(calculation.get("formula") or "").strip() != expected_formula:
            continue
        period = str(calculation.get("period") or "").strip()
        scope = str(calculation.get("reporting_scope") or "").casefold()
        if not period or scope not in {"standalone", "consolidated"}:
            continue
        sources = calculation.get("sources")
        if not isinstance(sources, list) or len(sources) != 2:
            continue
        safe_sources = []
        for source_metric in sources:
            if not isinstance(source_metric, dict):
                break
            source = str(source_metric.get("source") or "").strip()
            evidence = str(source_metric.get("evidence") or "").strip()
            page, sheet = source_metric.get("page"), source_metric.get("sheet")
            source_name = _metric_name(source_metric.get("name"))
            source_period = str(source_metric.get("period") or "").strip()
            source_scope = str(source_metric.get("reporting_scope") or "").casefold()
            value = _number(source_metric.get("value"))
            is_validated = any(
                isinstance(candidate, dict)
                and _metric_name(candidate.get("name")) == source_name
                and str(candidate.get("period") or "").strip() == source_period
                and str(candidate.get("reporting_scope") or "").casefold() == source_scope
                and _number(candidate.get("value")) == value
                and str(candidate.get("source") or "").strip() == source
                and candidate.get("page") == page and candidate.get("sheet") == sheet
                and str(candidate.get("evidence") or "").strip() == evidence
                for candidate in source_metrics
            )
            if not (source and evidence and ((isinstance(page, int) and page > 0) or sheet) and is_validated
                    and source_period == period and source_scope == scope):
                break
            safe_sources.append({"name": source_name, "value": str(value), "source": source,
                                 "page": page, "sheet": sheet, "evidence": evidence})
        if len(safe_sources) != 2:
            continue
        if (name, period, scope) in raw_names:
            # A source-reported ratio takes precedence over the derived equivalent.
            continue
        value = _number(calculation.get("value"))
        if value is None:
            continue
        unique_sources = {source["source"] for source in safe_sources}
        if len(unique_sources) != 1:
            continue
        pages = {source["page"] for source in safe_sources}
        sheets = {source["sheet"] for source in safe_sources}
        records.append({
            "name": name, "value": value, "period": period, "currency": None, "unit": unit,
            "reporting_scope": scope, "source": next(iter(unique_sources)),
            "page": next(iter(pages)) if len(pages) == 1 else None,
            "sheet": next(iter(sheets)) if len(sheets) == 1 else None,
            "evidence": f"Calculated as {expected_formula}; " + " | ".join(
                f"{source['name']} ({source['source']} page {source['page']}): {source['evidence']}"
                for source in safe_sources
            ),
            "cited_sources": safe_sources,
        })
    return records


def _subject_metrics(subject: dict[str, Any], side: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    result = subject.get("result") or {}
    validated = result.get("validated_extraction") or {}
    metrics = validated.get("metrics") or []
    calculated_metrics = _validated_calculation_records(validated)
    exclusions: list[dict[str, Any]] = []
    if not isinstance(metrics, list):
        return [], [{"subject": side, "metric": None, "status": "invalid_evidence", "reason": "Validated metrics are not available as a list."}]
    if len(metrics) > MAX_METRICS_PER_SUBJECT:
        return [], [{"subject": side, "metric": None, "status": "invalid_evidence", "reason": "The comparison input exceeds the supported metric limit."}]

    candidates = []
    identity = subject.get("identity") or {}
    for item in [*metrics, *calculated_metrics]:
        if not isinstance(item, dict):
            exclusions.append({"subject": side, "metric": None, "status": "invalid_evidence", "reason": "A validated metric record is malformed."})
            continue
        reported_name = str(item.get("name") or "").strip()
        name = _metric_name(reported_name)
        value = _number(item.get("value"))
        period = str(item.get("period") or "").strip()
        currency = str(item.get("currency") or "").strip().upper()
        unit = str(item.get("unit") or "").strip()
        scope = str(item.get("reporting_scope") or "").strip().casefold()
        source = str(item.get("source") or "").strip()
        evidence = str(item.get("evidence") or "").strip()
        page = item.get("page")
        sheet = item.get("sheet")

        reason = None
        status = "invalid_evidence"
        if name not in SUPPORTED_METRICS:
            reason = "Metric is outside the supported comparison set or its definition is ambiguous."
        elif value is None:
            reason = "Metric value is not a finite number."
        elif not period:
            reason, status = "Reporting period is missing.", "period_mismatch"
        elif (not currency and name not in RATIO_METRICS) or not unit:
            reason, status = "Currency or unit is unknown; values are not assumed.", "requires_human_review"
        elif scope not in {"standalone", "consolidated"}:
            reason, status = "Standalone/consolidated scope is missing or invalid.", "scope_mismatch"
        elif not source or not evidence or (page is None and not sheet and not item.get("cited_sources")):
            reason = "Source filename, page or sheet, and evidence are required."
        elif not ((isinstance(page, int) and not isinstance(page, bool) and page > 0) or bool(sheet)
                  or bool(item.get("cited_sources"))):
            reason = "Source page or sheet location is invalid."
        elif _metric_unit_info(name, unit, currency) is None:
            reason, status = "Unit is not safely normalizable for comparison.", "unit_mismatch"
        elif name in MONETARY_METRICS and not _metric_unit_info(name, unit, currency)[0].startswith("money:"):
            reason, status = "A monetary metric must use a source-backed monetary unit.", "unit_mismatch"
        elif name in PERCENTAGE_METRICS and _metric_unit_info(name, unit, currency)[0] != "percentage:margin":
            reason, status = "A margin must use a percentage or ratio unit.", "unit_mismatch"
        elif name in {"current_ratio", "debt_to_equity_ratio"} and _metric_unit_info(name, unit, currency)[0] != "ratio":
            reason, status = "A financial ratio must use a ratio unit.", "unit_mismatch"
        elif name == "eps" and _metric_unit_info(name, unit, currency)[0] != "per share":
            reason, status = "EPS must use a per-share unit.", "unit_mismatch"
        if reason:
            exclusions.append({"subject": side, "metric": name or None, "status": status, "reason": reason})
            continue

        unit_info = _metric_unit_info(name, unit, currency)
        assert unit_info is not None
        canonical_unit, factor = unit_info
        currency_key = currency or "N/A"
        normalized_value = value * factor
        candidates.append({
            "name": name, "reported_name": reported_name, "company_name": identity.get("company_name"),
            "document_id": subject.get("execution_id"), "value": value, "normalized_value": normalized_value, "period": period,
            "currency": currency or None, "currency_key": currency_key, "unit": unit, "factor": factor, "canonical_unit": canonical_unit,
            "reporting_scope": scope, "source": source, "page": page, "sheet": sheet,
            "evidence": evidence, "cited_sources": item.get("cited_sources") or [],
            "validation_status": "validated",
        })
    return candidates, exclusions


def _comparison_key(metric: dict[str, Any]) -> tuple[str, ...]:
    period = _period_key(metric["period"])
    return (metric["name"], metric["reporting_scope"], metric["currency_key"], metric["canonical_unit"],
            f"annual:{period[0]}:{period[1]}" if period else metric["period"].casefold().strip())


def _index_unique(metrics: list[dict[str, Any]], side: str, exclusions: list[dict[str, Any]]) -> dict[tuple[str, ...], dict[str, Any]]:
    grouped: dict[tuple[str, ...], list[dict[str, Any]]] = defaultdict(list)
    for metric in metrics:
        grouped[_comparison_key(metric)].append(metric)
    unique = {}
    for key, group in grouped.items():
        if len(group) != 1:
            exclusions.append({"subject": side, "metric": group[0]["name"], "status": "requires_human_review",
                               "reason": "Multiple validated values share the comparison basis; the metric is ambiguous."})
            continue
        unique[key] = group[0]
    return unique


def _period_key(period: str) -> tuple[int, int] | None:
    text = re.sub(r"[–—]", "-", period.casefold())
    as_at = re.search(r"\bas\s+at\b.*?\b(20\d{2})\b", text)
    if as_at:
        year = int(as_at.group(1))
        return year, year
    full = re.search(r"(?:fy\s*)?(20\d{2})\s*[-/]\s*(\d{2}|20\d{2})", text)
    if full:
        start = int(full.group(1))
        end = int(full.group(2))
        if end < 100:
            end += (start // 100) * 100
            if end < start:
                end += 100
        return start, end
    one_year = re.search(r"\b(20\d{2})\b", text)
    if one_year and re.search(r"\bfy\b|fiscal year|financial year", text):
        year = int(one_year.group(1))
        return year, year
    return None


def _period_matches(metric_period: str, selected: str | None) -> bool:
    if selected is None:
        return True
    metric_key = _period_key(metric_period)
    selected_key = _period_key(selected)
    if metric_key is not None and selected_key is not None:
        if metric_key == selected_key:
            return True
        # A source-stated balance-sheet date is associated with the selected
        # annual period by its explicit ending year; its raw date stays intact.
        if re.search(r"\bas\s+at\b", metric_period, re.I):
            return metric_key[1] == selected_key[1]
    return metric_period.casefold().strip() == selected.casefold().strip()


def _change_row(left: dict[str, Any], right: dict[str, Any], left_label: str, right_label: str, mode: str,
                identity_status: str) -> dict[str, Any]:
    normalized_difference = right["normalized_value"] - left["normalized_value"]
    difference = normalized_difference / left["factor"]
    baseline = left["normalized_value"]
    percentage = normalized_difference / abs(baseline) * Decimal(100) if baseline != 0 else None
    conversion_note = None
    if left["unit"] != right["unit"]:
        right_in_left_unit = right["factor"] / left["factor"]
        conversion_note = f"Right value scaled by {right_in_left_unit} from {right['unit']} to {left['unit']}; difference is expressed in {left['unit']}."
    return {
        "metric": left["name"], "mode": mode, "currency": left["currency"],
        "unit": left["unit"], "calculation_unit": left["unit"],
        "unit_normalized": left["unit"] != right["unit"],
        "conversion_note": conversion_note,
        "reporting_scope": left["reporting_scope"], "status": "comparable",
        "identity_status": identity_status,
        "left": {"label": left_label, **left}, "right": {"label": right_label, **right},
        "absolute_change": str(difference), "right_minus_left": str(difference),
        "percentage_change": str(percentage.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)) if percentage is not None else None,
        "percentage_change_from_left": str(percentage.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)) if percentage is not None else None,
        "change_note": "Percentage change unavailable because the previous value is zero." if percentage is None else None,
        "direction": "increase" if difference > 0 else "decrease" if difference < 0 else "unchanged",
    }


def _identity_names(subject: dict[str, Any]) -> tuple[str, str, str]:
    identity = subject.get("identity") or {}
    name = str(identity.get("company_name") or "").strip()
    confirmed = bool(identity.get("human_confirmed"))
    source = str(identity.get("source") or ("user_attestation" if confirmed else "unknown"))
    return name, "human_confirmed" if name and confirmed else "unknown", source


def _mismatch_exclusions(left: list[dict[str, Any]], right: list[dict[str, Any]],
                         left_side: str, right_side: str) -> list[dict[str, Any]]:
    result = []
    for lmetric in left:
        related = [item for item in right if item["name"] == lmetric["name"]]
        if not related:
            result.append({"subject": left_side, "metric": lmetric["name"], "status": "missing",
                           "reason": "No metric with the same supported definition exists in the other selected document."})
            continue
        candidates = related
        for field, status, label in (("period", "period_mismatch", "reporting period"),
                                     ("reporting_scope", "scope_mismatch", "reporting scope"),
                                     ("currency_key", "currency_mismatch", "currency"),
                                     ("canonical_unit", "unit_mismatch", "unit")):
            matching = [item for item in candidates if (
                _period_key(item[field]) == _period_key(lmetric[field])
                if field == "period" and _period_key(item[field]) and _period_key(lmetric[field])
                else item[field].casefold().strip() == lmetric[field].casefold().strip()
                if field == "period"
                else item[field] == lmetric[field]
            )]
            if not matching:
                result.append({"subject": left_side, "metric": lmetric["name"], "status": status,
                               "reason": f"No matching {label} is available for this metric."})
                break
            candidates = matching
    return result


def _insights(comparisons: list[dict[str, Any]]) -> list[dict[str, Any]]:
    insights = []
    for row in comparisons:
        metric = row["metric"]
        if row["direction"] == "unchanged":
            continue
        if row["mode"] == "companies":
            side = "higher" if row["direction"] == "increase" else "lower"
            finding = f"{row['right']['label']} reported {side} {metric.replace('_', ' ')} than {row['left']['label']}."
            detail = "This is a cross-company difference, not a period change or performance judgment."
        else:
            finding = f"{metric.replace('_', ' ').title()} {row['direction']}d by {row['absolute_change']} {row['calculation_unit']}."
            detail = None
        favorable = {
            "total_debt": row["direction"] == "decrease",
            "operating_expenses": row["direction"] == "decrease",
            "current_liabilities": row["direction"] == "decrease",
            "revenue": row["direction"] == "increase", "operating_revenue": row["direction"] == "increase",
            "operating_profit": row["direction"] == "increase", "gross_profit": row["direction"] == "increase",
            "net_profit": row["direction"] == "increase", "operating_cash_flow": row["direction"] == "increase",
            "free_cash_flow": row["direction"] == "increase", "profit_margin": row["direction"] == "increase",
            "operating_margin": row["direction"] == "increase", "current_ratio": row["direction"] == "increase",
            "debt_to_equity_ratio": row["direction"] == "decrease",
        }.get(metric)
        if detail is None:
            detail = "Direction is reported without a performance judgment." if favorable is None else (
                "This change is directionally favorable under a simple metric-specific rule; it is not an overall assessment."
                if favorable else "This change is directionally adverse under a simple metric-specific rule; it is not an overall assessment."
            )
        insights.append({
            "finding": finding,
            "supporting_values": {"left": row["left"]["value"], "right": row["right"]["value"],
                                  "percentage_change": row["percentage_change"]},
            "why_it_matters": detail,
            "sources": [{"source": row[side]["source"], "page": row[side]["page"], "sheet": row[side]["sheet"],
                         "evidence": row[side]["evidence"]} for side in ("left", "right")],
            "confidence": "source_validated", "review_status": "human_review_required_for_interpretation",
        })
    return insights


def _annual_trends(left_metrics: list[dict[str, Any]], right_metrics: list[dict[str, Any]], scope: str | None) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, str, str, str], dict[tuple[int, int], list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    for metric in left_metrics + right_metrics:
        period = _period_key(metric["period"])
        if period is None or (scope and metric["reporting_scope"] != scope):
            continue
        basis = (metric["name"], metric["reporting_scope"], metric["currency_key"], metric["canonical_unit"])
        grouped[basis][period].append(metric)
    trends = []
    for basis, periods in sorted(grouped.items()):
        if len(periods) < 3 or any(len(values) != 1 for values in periods.values()):
            continue
        ordered = sorted(periods.items())
        first = ordered[0][1][0]
        reported_units = {values[0]["unit"] for _, values in ordered}
        normalized_unit = f"{basis[2]} base units (normalized)" if basis[3].startswith("money:") else basis[3]
        trends.append({
            "metric": basis[0], "reporting_scope": basis[1], "currency": basis[2],
            "unit": first["unit"] if len(reported_units) == 1 else normalized_unit, "points": [
                {"period": item["period"], "value": str(item["value"]),
                 "unit": item["unit"], "company_name": item["company_name"], "document_id": item["document_id"],
                 "validation_status": item["validation_status"], "normalized_value": str(item["normalized_value"]), "source": item["source"],
                 "page": item["page"], "sheet": item["sheet"], "evidence": item["evidence"]}
                for _, values in ordered for item in values
            ],
        })
    return trends


def compare_financial_results(request: dict[str, Any]) -> dict[str, Any]:
    """Compare validated metric snapshots; arithmetic and unit scaling are deterministic."""
    mode = request.get("mode", "companies")
    if mode not in {"companies", "periods"}:
        raise ValueError("Comparison mode must be 'companies' or 'periods'.")
    left_subject = request.get("left") or {}
    right_subject = request.get("right") or {}
    left_name, left_identity_status, left_identity_source = _identity_names(left_subject)
    right_name, right_identity_status, right_identity_source = _identity_names(right_subject) if right_subject else (left_name, left_identity_status, left_identity_source)
    left_label = str(left_subject.get("label") or left_name or "Left document")
    right_label = str(right_subject.get("label") or right_name or "Right document")
    left_metrics, exclusions = _subject_metrics(left_subject, "left")
    comparisons: list[dict[str, Any]] = []
    human_review = []
    trends: list[dict[str, Any]] = []
    identity_review = False
    available_comparison_names: set[str] = set()

    if mode == "companies":
        if not left_subject.get("execution_id") or not right_subject.get("execution_id") or left_subject.get("execution_id") == right_subject.get("execution_id"):
            raise ValueError("Select two different uploaded documents for company comparison.")
        identity_ok = bool(left_name and right_name and left_identity_status == "human_confirmed"
                           and right_identity_status == "human_confirmed" and left_name.casefold() != right_name.casefold())
        if not identity_ok:
            exclusions.append({"subject": "both", "metric": None, "status": "requires_human_review",
                               "reason": "Company identities must be supplied, explicitly confirmed, and distinct before comparing documents."})
        elif left_identity_source != "document_metadata" or right_identity_source != "document_metadata":
            identity_review = True
        right_metrics, right_exclusions = _subject_metrics(right_subject, "right")
        exclusions.extend(right_exclusions)
        selected_period = request.get("period")
        selected_scope = request.get("scope")
        left_candidates = [m for m in left_metrics if _period_matches(m["period"], selected_period) and (not selected_scope or m["reporting_scope"] == selected_scope)]
        right_candidates = [m for m in right_metrics if _period_matches(m["period"], selected_period) and (not selected_scope or m["reporting_scope"] == selected_scope)]
        available_comparison_names = {m["name"] for m in left_candidates + right_candidates}
        left = _index_unique(left_candidates, "left", exclusions)
        right = _index_unique(right_candidates, "right", exclusions)
        matched = set(left) & set(right)
        if identity_ok:
            for key in sorted(matched):
                proof = "document_metadata" if left_identity_source == right_identity_source == "document_metadata" else "user_attested"
                comparisons.append(_change_row(left[key], right[key], f"{left_name} · {left_label}", f"{right_name} · {right_label}", mode, proof))
        exclusions.extend(_mismatch_exclusions(list(left.values()), list(right.values()), "left", "right"))
        exclusions.extend(_mismatch_exclusions(list(right.values()), list(left.values()), "right", "left"))
        identity_proof = "document_metadata" if left_identity_source == right_identity_source == "document_metadata" else "user_attested" if identity_ok else "requires_human_review"
        subjects = [{"side": "left", "company": left_name or None, "identity_status": identity_proof, "label": left_label},
                    {"side": "right", "company": right_name or None, "identity_status": identity_proof, "label": right_label}]
    else:
        same_document = not request.get("right") or right_subject.get("execution_id") == left_subject.get("execution_id")
        identity_ok = same_document or bool(left_name and left_identity_status == "human_confirmed")
        if identity_ok and not same_document and left_identity_source != "document_metadata":
            identity_review = True
        if right_subject:
            identity_ok = bool(left_name and right_name and left_name.casefold() == right_name.casefold()
                               and left_identity_status == "human_confirmed" and right_identity_status == "human_confirmed")
            if not identity_ok:
                exclusions.append({"subject": "both", "metric": None, "status": "requires_human_review",
                                   "reason": "To compare periods across reports, both reports need the same explicitly confirmed company identity."})
            elif left_identity_source != "document_metadata" or right_identity_source != "document_metadata":
                identity_review = True
            right_metrics, right_exclusions = _subject_metrics(right_subject, "right")
            exclusions.extend(right_exclusions)
        else:
            right_metrics = []
        previous_period = request.get("previous_period")
        current_period = request.get("current_period")
        if not previous_period or not current_period or previous_period == current_period:
            raise ValueError("Choose two different reporting periods.")
        if _period_key(str(previous_period)) is None or _period_key(str(current_period)) is None:
            raise ValueError("Financial year comparison requires explicitly identified annual reporting periods.")
        left_selected = [m for m in left_metrics if _period_matches(m["period"], previous_period)]
        right_source = right_metrics if right_subject else left_metrics
        right_selected = [m for m in right_source if _period_matches(m["period"], current_period)]
        selected_scope = request.get("scope")
        if selected_scope:
            left_selected = [m for m in left_selected if m["reporting_scope"] == selected_scope]
            right_selected = [m for m in right_selected if m["reporting_scope"] == selected_scope]
        available_comparison_names = {m["name"] for m in left_selected + right_selected}
        left = _index_unique(left_selected, "previous period", exclusions)
        right = _index_unique(right_selected, "current period", exclusions)
        def unique_metric_index(index: dict[tuple[str, ...], dict[str, Any]], side: str) -> dict[str, dict[str, Any]]:
            grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for item in index.values():
                grouped[item["name"]].append(item)
            result = {}
            for metric_name, items in grouped.items():
                if len(items) == 1:
                    result[metric_name] = items[0]
                else:
                    exclusions.append({"subject": side, "metric": metric_name, "status": "requires_human_review",
                                       "reason": "Multiple validated values use different currencies or units in the selected reporting period; the comparison is ambiguous."})
            return result

        left_by_metric = unique_metric_index(left, "previous period")
        right_by_metric = unique_metric_index(right, "current period")
        for name in sorted(set(left_by_metric) & set(right_by_metric)):
            lmetric, rmetric = left_by_metric[name], right_by_metric[name]
            if lmetric["currency"] != rmetric["currency"]:
                exclusions.append({"subject": "both", "metric": name, "status": "currency_mismatch", "reason": "Currency differs; no currency conversion is configured."})
            elif lmetric["reporting_scope"] != rmetric["reporting_scope"]:
                exclusions.append({"subject": "both", "metric": name, "status": "scope_mismatch", "reason": "Reporting scope differs."})
            elif lmetric["canonical_unit"] != rmetric["canonical_unit"]:
                exclusions.append({"subject": "both", "metric": name, "status": "unit_mismatch", "reason": "Units are not safely comparable."})
            else:
                identity_status = ("same_document" if same_document else
                                   "document_metadata" if left_identity_source == right_identity_source == "document_metadata"
                                   else "user_attested") if identity_ok else "unknown"
                if not identity_ok:
                    exclusions.append({"subject": "both", "metric": name, "status": "requires_human_review", "reason": "Company identity has not been confirmed."})
                else:
                    comparisons.append(_change_row(lmetric, rmetric, f"{left_label} · {previous_period}", f"{right_label if right_subject else left_label} · {current_period}", mode, identity_status))
        for side, mapping, other in (("previous period", left_by_metric, right_by_metric), ("current period", right_by_metric, left_by_metric)):
            for name in sorted(set(mapping) - set(other)):
                exclusions.append({"subject": side, "metric": name, "status": "missing", "reason": "Metric is missing from the other selected reporting period."})
        trend_right = right_metrics if right_subject and right_subject.get("execution_id") != left_subject.get("execution_id") else []
        trends = _annual_trends(left_metrics, trend_right, selected_scope)
        identity_proof = ("same_document" if same_document else
                          "document_metadata" if identity_ok and left_identity_source == right_identity_source == "document_metadata"
                          else "user_attested" if identity_ok else "requires_human_review")
        subjects = [{"side": "previous", "company": left_name or None, "identity_status": identity_proof, "period": previous_period, "label": left_label},
                    {"side": "current", "company": right_name or left_name or None, "identity_status": identity_proof, "period": current_period, "label": right_label if right_subject else left_label}]

    missing_metrics = sorted(SUPPORTED_METRICS - available_comparison_names)
    for name in missing_metrics:
        exclusions.append({"subject": "both", "metric": name, "status": "missing",
                           "reason": "No validated source-backed value was available for the selected comparison period and scope."})
    status = "success" if comparisons and not exclusions and not identity_review else "partial" if comparisons or exclusions or identity_review else "failed"
    status_counts: dict[str, int] = defaultdict(int)
    for item in exclusions:
        status_counts[item.get("status", "requires_human_review")] += 1
    review_count = status_counts.get("requires_human_review", 0) + status_counts.get("invalid_evidence", 0) + int(identity_review)
    return {
        "status": status, "mode": mode, "subjects": subjects,
        "summary": {"comparable_metrics": len(comparisons), "excluded_metrics": len(exclusions),
                    "human_review_metrics": review_count, "coverage_percent": round(100 * len(comparisons) / max(1, len(comparisons) + len(exclusions)), 1),
                    "expected_metric_count": len(SUPPORTED_METRICS), "missing_metrics": missing_metrics,
                    "exclusion_counts": dict(status_counts)},
        "comparison_count": len(comparisons), "excluded_count": len(exclusions),
        "comparisons": comparisons, "excluded_metrics": exclusions, "trends": trends,
        "insights": _insights(comparisons),
        "warnings": ["Company identity was supplied by the user and attested, but was not present in backend document metadata; human verification is still required."] if identity_review else [],
        "disclaimer": "Deterministic comparison of validated reported values only. Unit scale normalization is shown explicitly; currencies are never converted. Insights are directional observations, not investment recommendations, an audit opinion, or a financial-health score.",
    }


def compare_latest_years(result: dict[str, Any]) -> dict[str, Any]:
    """Compare the latest two annual periods within one execution, by reported scope."""
    extraction = result.get("validated_extraction") or {}
    metrics = extraction.get("metrics") or []
    annual_periods: dict[tuple[int, int], str] = {}
    for item in metrics:
        if not isinstance(item, dict) or not item.get("period"):
            continue
        key = _period_key(str(item["period"]))
        if key is not None:
            annual_periods[key] = str(item["period"])
    ordered = sorted(annual_periods.items())
    base = {"comparison_kind": "year_over_year", "mode": "periods",
            "document_ids": [result.get("execution_id")], "execution_id": result.get("execution_id"),
            "filename": result.get("filename"), "comparisons": [], "excluded_metrics": [],
            "trends": [], "insights": [], "warnings": [], "scopes": []}
    if len(ordered) < 2:
        return {**base, "status": "partial", "previous_period": None, "current_period": None,
                "summary_text": "Two comparable annual reporting periods are not available in the validated extraction.",
                "summary": {"comparable_metrics": 0, "excluded_metrics": 0, "missing_metrics": []}}
    previous, current = ordered[-2][1], ordered[-1][1]
    scopes = sorted({str(item.get("reporting_scope")) for item in metrics
                     if isinstance(item, dict) and item.get("reporting_scope") in {"standalone", "consolidated"}})
    parts = []
    for scope in scopes:
        compared = compare_financial_results({
            "mode": "periods",
            "left": {"execution_id": result.get("execution_id"), "label": result.get("filename") or "Annual report",
                     "identity": {"company_name": result.get("company_name"), "human_confirmed": True,
                                  "source": "same_document"},
                     "result": {"validated_extraction": extraction}},
            "previous_period": previous, "current_period": current, "scope": scope,
        })
        parts.append(compared)
        base["scopes"].append({"reporting_scope": scope, "status": compared["status"],
                               "comparison_count": compared["comparison_count"]})
        base["comparisons"].extend(compared.get("comparisons", []))
        base["excluded_metrics"].extend(
            {**item, "reporting_scope": scope}
            for item in compared.get("excluded_metrics", [])
        )
        base["insights"].extend(compared.get("insights", []))
        base["warnings"].extend(compared.get("warnings", []))
    comparisons = base["comparisons"]
    base["status"] = "success" if comparisons and not base["excluded_metrics"] else "partial" if comparisons or base["excluded_metrics"] else "failed"
    base["previous_period"], base["current_period"] = previous, current
    base["comparison_count"] = len(comparisons)
    base["excluded_count"] = len(base["excluded_metrics"])
    base["summary"] = {"comparable_metrics": len(comparisons), "excluded_metrics": len(base["excluded_metrics"]),
                       "missing_metrics": sorted({item.get("metric") for item in base["excluded_metrics"]
                                                  if item.get("status") == "missing" and item.get("metric")})}
    if comparisons:
        favorable = sum(item.get("direction") == "increase" for item in comparisons)
        base["summary_text"] = (f"{len(comparisons)} source-validated metric(s) were compared from {previous} to {current}; "
                                f"{favorable} increased and {len(comparisons) - favorable} decreased or were unchanged. "
                                f"Percentage change is unavailable for zero previous values.")
    else:
        base["summary_text"] = "No metrics met the source, scope, period, currency, and unit requirements for comparison."
    base["warnings"] = list(dict.fromkeys(base["warnings"]))
    return base
