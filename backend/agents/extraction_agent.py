
"""Source-grounded financial metric extraction and deterministic calculations."""

from __future__ import annotations

import json
import logging
import os
import re
import time
import copy
import hashlib
from concurrent.futures import ThreadPoolExecutor
from threading import RLock
from decimal import Decimal, InvalidOperation
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
)

logger = logging.getLogger(__name__)
from backend.services.groq_client import GroqRequestTooLarge, safe_error_summary
from backend.services.ai_router import complete as ai_completion, mark_request_result
from backend.services.usage_monitor import record_cache, record_extraction_batch, record_preflight_split

CACHE_VERSION = "extraction-v6"
PROMPT_SCHEMA_VERSION = "financial-metric-json-v4"
MAX_FRAGMENT_CHARS = 3_000
FRAGMENT_OVERLAP = 200
MAX_BATCH_CHARS = 4_000
MAX_ADAPTIVE_SPLIT_DEPTH = 2
MIN_ADAPTIVE_SPLIT_CHARS = 512
_CACHE_LOCK = RLock()
_EXTRACTION_CACHE: dict[str, dict[str, Any]] = {}
_BATCH_CACHE: dict[str, dict[str, Any]] = {}

METRIC_NAMES = (
    "revenue",
    "operating_revenue",
    "expenses",
    "operating_expenses",
    "employee_expenses",
    "finance_costs",
    "depreciation",
    "other_expenses",
    "gross_profit",
    "operating_profit",
    "net_profit",
    "profit_margin",
    "total_assets",
    "current_assets",
    "total_liabilities",
    "current_liabilities",
    "total_debt",
    "shareholders_equity",
    "operating_cash_flow",
    "investing_cash_flow",
    "financing_cash_flow",
    "free_cash_flow",
    "eps",
    "return_on_assets",
    "return_on_equity",
    "current_ratio",
    "debt_to_equity_ratio",
)

ALIASES = {
    "net_income": "net_profit",
    "profit_after_tax": "net_profit",
    "earnings_per_share": "eps",
    "shareholders' equity": "shareholders_equity",
    "equity": "shareholders_equity",
    "operating cash flow": "operating_cash_flow",
    "total debt": "total_debt",
    "total liabilities": "total_liabilities",
    "current liabilities": "current_liabilities",
    "current assets": "current_assets",
    "total assets": "total_assets",
    "operating revenue": "operating_revenue",
    "operating expenses": "operating_expenses",
    "employee expenses": "employee_expenses",
    "finance costs": "finance_costs",
    "depreciation": "depreciation",
    "other expenses": "other_expenses",
    "return on assets": "return_on_assets",
    "return on equity": "return_on_equity",
    "current ratio": "current_ratio",
    "debt to equity ratio": "debt_to_equity_ratio",
    "gross profit": "gross_profit",
    "operating income": "operating_profit",
    "operating profit": "operating_profit",
    "net profit": "net_profit",
    "profit margin": "profit_margin",
    "revenue": "revenue",
    "expenses": "expenses",
    "cash from operations": "operating_cash_flow",
    "cash flow from operating activities": "operating_cash_flow",
    "cash flow from investing activities": "investing_cash_flow",
    "cash flow from financing activities": "financing_cash_flow",
    "total assets": "total_assets",
    "total liabilities": "total_liabilities",
    "eps": "eps",
}

CURRENCY_ALIASES = {
    "INR": ("INR", "₹", "Rs.", "Rs", "Indian rupee", "Indian rupees", "rupee", "rupees"),
    "USD": ("USD", "US$", "US dollar", "US dollars"),
    "EUR": ("EUR", "€", "euro", "euros"),
    "GBP": ("GBP", "£", "British pound", "British pounds"),
    "JPY": ("JPY", "Japanese yen"),
}

UNIT_ALIASES = {
    "crore": ("crore", "crores", "cr"),
    "lakh": ("lakh", "lakhs"),
    "thousand": ("thousand", "thousands"),
    "million": ("million", "millions", "mn"),
    "billion": ("billion", "billions", "bn"),
    "per share": ("per share", "/share"),
    "percent": ("percent", "percentage", "%"),
}


class Metric(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    value: Decimal
    period: str = Field(min_length=1, max_length=80)
    currency: str | None = Field(default=None, max_length=16)
    unit: str | None = Field(default=None, max_length=40)
    source: str
    page: int | None = None
    sheet: str | None = None
    reporting_scope: str | None = Field(default=None, pattern=r"^(standalone|consolidated)$")
    evidence: str = Field(min_length=1, max_length=1200)

    @field_validator("value", mode="before")
    @classmethod
    def parse_finite_number(cls, value: Any) -> Decimal:
        if isinstance(value, bool) or value is None:
            raise ValueError("metric value must be a finite number")

        try:
            result = Decimal(str(value).replace(",", "").strip())
        except (InvalidOperation, ValueError) as exc:
            raise ValueError("metric value must be a finite number") from exc

        if not result.is_finite():
            raise ValueError("metric value must be finite")

        return result


class Calculation(BaseModel):
    name: str
    value: Decimal
    period: str
    reporting_scope: str | None = Field(default=None, pattern=r"^(standalone|consolidated)$")
    formula: str
    sources: list[dict[str, Any]]


class ExtractionResult(BaseModel):
    status: str = "success"
    source: str
    metrics: list[Metric]
    calculations: list[Calculation]
    missing_metrics: list[str]
    failed_sections: list[dict[str, Any]] = Field(default_factory=list)
    review_metrics: list[dict[str, Any]] = Field(default_factory=list)

    def as_json(self) -> dict[str, Any]:
        return self.model_dump(mode="json")


class ResponseDiagnosticError(ValueError):
    """Provider returned unusable content; retain metadata, never raw document/response text."""

    _MESSAGES = {
        "malformed_json": "Extraction Agent returned invalid JSON",
        "truncated_json": "Extraction Agent response was truncated",
        "empty_content": "Extraction Agent returned empty content",
        "schema_validation_failure": "Extraction Agent response failed schema validation",
        "missing_response_choices": "Extraction Agent returned no response choices",
        "missing_metrics_array": "Extraction Agent returned a payload without a metrics array",
        "invalid_response_schema": "Extraction Agent response did not match the expected schema",
        "validation_failure": "Extraction Agent metric failed validation",
    }

    def __init__(self, diagnostic: str, *, content_chars: int = 0, finish_reason: str | None = None):
        self.safe_diagnostic = diagnostic
        self.content_chars = min(max(int(content_chars), 0), 100_000)
        self.finish_reason = finish_reason if finish_reason in {"stop", "length", "tool_calls", "function_call"} else "unknown"
        super().__init__(self._MESSAGES.get(diagnostic, "Extraction Agent returned an invalid response"))


def calculate_growth(
    current: Decimal | int | float,
    prior: Decimal | int | float,
) -> Decimal | None:
    """Return percentage change. Zero or invalid prior values have no defined growth."""

    try:
        current_value = Decimal(str(current))
        prior_value = Decimal(str(prior))
    except (InvalidOperation, ValueError):
        return None

    if (
        not current_value.is_finite()
        or not prior_value.is_finite()
        or prior_value == 0
    ):
        return None

    return (
        (current_value - prior_value)
        / abs(prior_value)
        * Decimal("100")
    ).quantize(Decimal("0.01"))


def calculate_ratio(
    numerator: Decimal | int | float,
    denominator: Decimal | int | float,
) -> Decimal | None:
    try:
        top = Decimal(str(numerator))
        bottom = Decimal(str(denominator))
    except (InvalidOperation, ValueError):
        return None

    if not top.is_finite() or not bottom.is_finite() or bottom == 0:
        return None

    return (top / bottom).quantize(Decimal("0.0001"))



def _groq_completion_with_retry(client: Any, **kwargs: Any) -> Any:
    return ai_completion(client, "extraction", **kwargs)

def _period_year(period: str) -> int | None:
    match = re.search(r"(?:FY\s*)?(20\d{2})", period, re.IGNORECASE)

    if match:
        return int(match.group(1))

    short_year = re.search(r"\bFY\s*['’]?(\d{2})\b", period, re.IGNORECASE)

    if short_year:
        year = int(short_year.group(1))
        return 2000 + year if year < 50 else 1900 + year

    return None


def _period_kind(period: str) -> tuple[str, int]:
    quarter = re.search(r"\bQ([1-4])\b", period, re.IGNORECASE)

    return ("quarter", int(quarter.group(1))) if quarter else ("annual", 0)


def _phrase_is_reported(phrase: str, text: str) -> bool:
    """Match a unit/currency phrase as a token, not part of another word."""

    if not phrase:
        return False

    if not re.search(r"[A-Za-z0-9]", phrase):
        return phrase in text

    return (
        re.search(
            rf"(?<!\w){re.escape(phrase)}(?!\w)",
            text,
            re.IGNORECASE,
        )
        is not None
    )


def _reported_attribute(
    value: Any,
    text: str,
    aliases: dict[str, tuple[str, ...]],
    field: str,
) -> str | None:
    if value is None or not str(value).strip():
        detected = [
            canonical for canonical, terms in aliases.items()
            if any(_phrase_is_reported(term, text) for term in terms)
        ]
        return detected[0] if len(detected) == 1 else None

    reported = str(value).strip()
    key = reported.casefold()

    terms = next(
        (
            terms
            for canonical, terms in aliases.items()
            if key == canonical.casefold()
            or key in {term.casefold() for term in terms}
        ),
        (reported,),
    )

    if any(_phrase_is_reported(term, text) for term in terms):
        return next((
            canonical for canonical, values in aliases.items()
            if key == canonical.casefold() or key in {alias.casefold() for alias in values}
        ), reported)

    logger.warning("Ignoring unsupported extracted %s value not found in source text.", field)

    return None


def _period_is_reported(period: str, text: str) -> bool:
    text = re.sub(r"Y\s+ear\s+en\s+d\s+ed", "Year ended", text, flags=re.I)
    text = re.sub(r"Marc\s+h", "March", text, flags=re.I)
    if period.casefold() in text.casefold():
        return True

    year = _period_year(period)

    if year is None or str(year) not in text:
        return False

    quarter = re.search(r"\bQ([1-4])\b", period, re.IGNORECASE)

    if quarter and not re.search(
        rf"\bQ{quarter.group(1)}\b",
        text,
        re.IGNORECASE,
    ):
        return False

    if re.search(r"\bFY\b", period, re.IGNORECASE):
        return (
            re.search(
                r"\bFY\b|fiscal year|financial year|year ended|year ending",
                text,
                re.IGNORECASE,
            )
            is not None
        )

    return True


def _normalize_period(period: Any, text: str) -> str | None:
    """Normalize an explicit model period, or infer one unique source-stated period."""
    candidate = " ".join(str(period or "").replace("–", "-").replace("—", "-").split())
    if candidate and _period_is_reported(candidate, text):
        fiscal = re.search(r"\bFY\s*['’]?(\d{2}|20\d{2})(?:\s*[-/]\s*(\d{2}|20\d{2}))?\b", candidate, re.I)
        if fiscal:
            start = fiscal.group(1)
            start = start if len(start) == 4 else ("20" if int(start) < 50 else "19") + start
            end = fiscal.group(2)
            if end:
                end = end if len(end) == 4 else end[-2:]
                normalized = f"FY {start}-{end}"
            else:
                normalized = f"FY {start}"
            quarter = re.search(r"\bQ([1-4])\b", candidate, re.I)
            return f"Q{quarter.group(1)} {normalized}" if quarter else normalized
        return candidate
    if candidate:
        return None
    source = " ".join(text.replace("–", "-").replace("—", "-").split())
    found: set[str] = set()
    for match in re.finditer(r"\bQ([1-4])\s*(?:of\s*)?FY\s*['’]?(20\d{2}|\d{2})\b", source, re.I):
        year = match.group(2)
        year = year if len(year) == 4 else ("20" if int(year) < 50 else "19") + year
        found.add(f"Q{match.group(1)} FY {year}")
    for match in re.finditer(r"\bFY\s*['’]?(20\d{2}|\d{2})\b", source, re.I):
        year = match.group(1)
        year = year if len(year) == 4 else ("20" if int(year) < 50 else "19") + year
        found.add(f"FY {year}")
    for match in re.finditer(r"\b(?:financial|fiscal) year(?: ended| ending)?\s+(?:on\s+)?(?:\d{1,2}\s+\w+\s+)?(20\d{2})\b|\b(?:year ended|year ending)\s+(?:on\s+)?(?:\d{1,2}\s+\w+\s+)?(20\d{2})\b", source, re.I):
        year = next(group for group in match.groups() if group)
        found.add(f"FY {year}")
    return next(iter(found)) if len(found) == 1 else None


def _review_metric(
    review: list[dict[str, Any]] | None,
    item: dict[str, Any],
    reason: str,
    candidates: list[dict[str, Any]] | None = None,
) -> None:
    if review is None:
        return
    review.append({
        "name": str(item.get("name") or "unknown")[:80],
        "value": str(item.get("value"))[:100] if item.get("value") is not None else None,
        "period": str(item.get("period") or "unknown")[:80],
        "currency": str(item.get("currency"))[:20] if item.get("currency") is not None else None,
        "unit": str(item.get("unit"))[:40] if item.get("unit") is not None else None,
        "evidence": str(item.get("evidence") or "")[:500],
        "candidate_sources": candidates or [],
        "review_reason": reason,
    })


def _number_is_reported(value: Decimal, evidence: str) -> bool:
    """Accept a value only when the same numeric amount occurs in its evidence quote."""

    for match in _amount_tokens_without_periods(evidence):
        token = match.group(0).replace(",", "").strip()
        negative_parentheses = token.startswith("(") and token.endswith(")")
        token = token.strip("()")

        try:
            reported = Decimal(token)
        except InvalidOperation:
            continue

        if negative_parentheses:
            reported = -abs(reported)

        if reported == value:
            return True

    return False


def _sections(
    document: dict[str, Any],
) -> list[tuple[str, int | None, str | None, str]]:
    filename = str(document.get("filename") or "unknown")
    sections: list[tuple[str, int | None, str | None, str]] = []

    for page in document.get("pages") or []:
        text = str(page.get("text") or "").strip()

        if text:
            sections.append(
                (filename, int(page["page"]), None, text)
            )

    for sheet in document.get("sheets") or []:
        rows = sheet.get("rows") or []

        text = "\n".join(
            " | ".join(map(str, row))
            for row in rows
        ).strip()

        if text:
            sections.append(
                (
                    filename,
                    None,
                    str(sheet.get("sheet_name") or "Sheet"),
                    text,
                )
            )

    if not sections:
        text = str(document.get("content") or "").strip()

        if text:
            sections.append((filename, None, None, text))

    return sections


_FINANCIAL_LABELS = (
    (re.compile(r"\b(?:revenue(?: from operations)?|operating revenue|income from operations)\b", re.I), "revenue"),
    (re.compile(r"\b(?:net profit(?: after tax)?|profit after tax|profit for the year|net income)\b", re.I), "net_profit"),
    (re.compile(r"\b(?:operating profit|profit from operations|ebit)\b", re.I), "operating_profit"),
    (re.compile(r"\bgross profit\b", re.I), "gross_profit"),
    (re.compile(r"\boperating expenses?\b", re.I), "operating_expenses"),
    (re.compile(r"\b(?:total income|total revenue)\b", re.I), "revenue"),
    (re.compile(r"\btotal assets\b", re.I), "total_assets"),
    (re.compile(r"\bcurrent assets\b", re.I), "current_assets"),
    (re.compile(r"\btotal liabilities\b", re.I), "total_liabilities"),
    (re.compile(r"\bcurrent liabilities\b", re.I), "current_liabilities"),
    (re.compile(r"\b(?:total debt|total borrowings)\b", re.I), "total_debt"),
    (re.compile(r"\b(?:shareholders'? equity|total equity)\b", re.I), "shareholders_equity"),
    (re.compile(r"\b(?:cash flow from operating activities|net cash from operating activities|operating cash flow)\b", re.I), "operating_cash_flow"),
    (re.compile(r"\b(?:cash flow from investing activities|net cash from investing activities)\b", re.I), "investing_cash_flow"),
    (re.compile(r"\b(?:cash flow from financing activities|net cash from financing activities)\b", re.I), "financing_cash_flow"),
    (re.compile(r"\b(?:earnings per share|\beps\b)\b", re.I), "eps"),
    # Narrative mentions (R&D expenditure, accrued expenses, etc.) are not
    # comparable P&L line items. Only explicit aggregate statement labels qualify.
    (re.compile(r"\b(?:total expenses|total expenditure)\b", re.I), "expenses"),
    (re.compile(r"\bemployee(?:s)? benefits? expenses?\b", re.I), "employee_expenses"),
    (re.compile(r"\bfinance costs?\b", re.I), "finance_costs"),
    (re.compile(r"\bdepreciation(?: and amortisation| & amortization)?\b", re.I), "depreciation"),
    (re.compile(r"\bother expenses\b", re.I), "other_expenses"),
)
_FINANCIAL_PAGE_HINT = re.compile(
    r"statement of (?:profit and loss|financial position|cash flows)|balance sheet|"
    r"cash flow statement|income statement|financial statements",
    re.I,
)
_STATEMENT_TITLE = re.compile(
    r"^(?:(?:consolidated|standalone)[ -]+)?(?:balance sheet|statement of profit and loss|statement of cash flows)$",
    re.I,
)
_AMOUNT_TOKEN = re.compile(r"\(?[-+]?\d[\d,]*(?:\.\d+)?\)?")
_REPORTING_PERIOD_NUMBERS = (
    re.compile(r"\bQ[1-4]\s*(?:of\s*)?FY\s*['’]?\s*(?:19|20)?\d{2}\b", re.I),
    re.compile(r"\bFY\s*['’]?\s*20\d{2}\s*[-/–]\s*(?:20)?\d{2}\b", re.I),
    re.compile(r"\bFY\s*['’]?\s*(?:19|20)?\d{2}\b", re.I),
    re.compile(r"\b(?:financial|fiscal) year(?: ended| ending)?\s+(?:on\s+)?(?:\d{1,2}\s+[A-Za-z]+|[A-Za-z]+\s+\d{1,2},?)\s+\d{4}\b", re.I),
    re.compile(r"\b(?:year ended|year ending)\s+(?:on\s+)?(?:\d{1,2}\s+[A-Za-z]+|[A-Za-z]+\s+\d{1,2},?)\s+\d{4}\b", re.I),
    re.compile(r"\b(?:as at|as of)\s+(?:\d{1,2}\s+[A-Za-z]+|[A-Za-z]+\s+\d{1,2},?)\s+\d{4}\b", re.I),
)


def _amount_tokens_without_periods(text: str) -> list[re.Match[str]]:
    """Find numeric tokens after excluding numbers that form reporting periods."""
    cleaned = text
    for pattern in _REPORTING_PERIOD_NUMBERS:
        cleaned = pattern.sub(" ", cleaned)
    # This PDF's embedded font emits the digit 4 as U+037B (ϰ), and inserts
    # spaces after thousands separators. Normalize numeric recognition only;
    # the evidence string remains byte-for-byte source text.
    cleaned = cleaned.replace("ϰ", "4")
    cleaned = re.sub(r"(?<=\d),\s+(?=\d)", ",", cleaned)
    return list(_AMOUNT_TOKEN.finditer(cleaned))


_LOCAL_STATEMENT_ROWS = (
    (re.compile(r"^Revenue from Operations$", re.I), "revenue"),
    (re.compile(r"^Profit for the Y?\s*ear$", re.I), "net_profit"),
    (re.compile(r"^Total Expenses$", re.I), "expenses"),
    (re.compile(r"^Total Expenditure$", re.I), "expenses"),
    (re.compile(r"^Gross Profit$", re.I), "gross_profit"),
    (re.compile(r"^(?:Operating Profit|Profit from Operations|EBIT)$", re.I), "operating_profit"),
    (re.compile(r"^Operating Expenses?$", re.I), "operating_expenses"),
    (re.compile(r"^Employee Benefits? Expenses?$", re.I), "employee_expenses"),
    (re.compile(r"^Employee Benefits? Expense(?:s)?$", re.I), "employee_expenses"),
    (re.compile(r"^Finance Costs?$", re.I), "finance_costs"),
    (re.compile(r"^Depreciation(?: and Amortisation| & Amortization)?(?: Expenses?)?$", re.I), "depreciation"),
    (re.compile(r"^Other Expenses$", re.I), "other_expenses"),
    (re.compile(r"^Total Assets$", re.I), "total_assets"),
    (re.compile(r"^Total Liabilities$", re.I), "total_liabilities"),
    (re.compile(r"^Net Cash Flow from Operating Activities\s*\*?$", re.I), "operating_cash_flow"),
    (re.compile(r"^Net Cash Flows? Generated from Operating Activities\s*\*?$", re.I), "operating_cash_flow"),
    (re.compile(r"^Net Cash(?: Flow)? Used in Investing Activities\s*\*?$", re.I), "investing_cash_flow"),
    (re.compile(r"^Net Cash(?: Flows?)? Used in Investing Activities\s*\*?$", re.I), "investing_cash_flow"),
    (re.compile(r"^Net Cash(?: Flow)? Used in Financing Activities\s*\*?$", re.I), "financing_cash_flow"),
    (re.compile(r"^Net Cash(?: Flows?)? Used in Financing Activities\s*\*?$", re.I), "financing_cash_flow"),
)


def _statement_periods(text: str) -> list[str]:
    """Return all distinct, explicit table-column periods in source order."""
    title = next(
        (line.strip() for line in text.splitlines() if _STATEMENT_TITLE.fullmatch(line.strip())),
        "",
    )
    # Some PDF text layers split words inside dates ("Marc h 31, 2025").
    normalized = re.sub(r"Marc\s+h", "March", text, flags=re.I)
    normalized = re.sub(r"March\s+31,?\s*(20\d{2})", r"March 31, \1", normalized, flags=re.I)
    statement_years = list(dict.fromkeys(re.findall(r"\bMarch\s+31,\s*(20\d{2})\b", normalized, re.I)))
    if len(statement_years) >= 2:
        if "balance sheet" in title.casefold():
            return [f"As at March 31, {year}" for year in statement_years]
        return [f"FY {year}" for year in statement_years]
    if "balance sheet" in title.casefold():
        dates = [
            "As at " + " ".join(match.group(1).split())
            for match in re.finditer(
                r"\bAs at\s+(\d{1,2}(?:st|nd|rd|th)?\s+March,?\s+20\d{2})\b", normalized, re.I
            )
        ]
        dates = list(dict.fromkeys(dates))
        if len(dates) >= 2:
            return dates

    periods: list[str] = []
    # Income/cash flow tables state financial years in their column headings.
    for match in re.finditer(r"\b(20\d{2})\s*[-/]\s*(\d{2}|20\d{2})\b", normalized):
        start, end = match.groups()
        periods.append(f"FY {start}-{end[-2:]}")
    periods = list(dict.fromkeys(periods))
    if len(periods) >= 2:
        return periods

    # Balance sheets use explicit as-at dates for each comparative column.
    for match in re.finditer(
        r"\bAs at\s+(\d{1,2}(?:st|nd|rd|th)?\s+March,?\s+20\d{2})\b", normalized, re.I
    ):
        periods.append("As at " + " ".join(match.group(1).split()))
    years = list(dict.fromkeys(re.findall(r"\bMarch\s+31,?\s*(20\d{2})\b", normalized, re.I)))
    if len(years) >= 2:
        if "balance sheet" in title.casefold():
            return [f"As at March 31, {year}" for year in years]
        return [f"FY {year}" for year in years]
    return list(dict.fromkeys(periods))


def _local_statement_row_values(
    lines: list[str], index: int, *, has_note_column: bool, expected_columns: int
) -> tuple[list[str], list[int]]:
    """Read a numeric table row emitted as label, optional note number, then values."""
    tokens: list[tuple[str, int]] = []
    for near in range(index + 1, min(len(lines), index + 7)):
        line = lines[near].strip()
        if has_note_column and near == index + 1 and re.fullmatch(r"\d{1,2}(?:\([a-z]\))?", line, re.I):
            continue
        normalized_line = line.replace("ϰ", "4")
        normalized_line = re.sub(r"(?<=\d),\s+(?=\d)", ",", normalized_line)
        matches = list(_AMOUNT_TOKEN.finditer(normalized_line))
        if not matches or " ".join(match.group(0) for match in matches) != normalized_line:
            break
        tokens.extend((match.group(0), near) for match in matches)
        if len(tokens) >= expected_columns + 1:
            break

    if (
        has_note_column
        and len(tokens) == expected_columns + 1
        and re.fullmatch(r"\d{1,2}", tokens[0][0])
    ):
        tokens = tokens[1:]
    if len(tokens) != expected_columns:
        return [], []
    return [token for token, _ in tokens], [line_index for _, line_index in tokens]


def _statement_amount(token: str) -> Decimal:
    """Parse table amounts, including accounting-style negative parentheses."""
    token = re.sub(r"(?<=\d),\s+(?=\d)", ",", token).replace("ϰ", "4")
    value = Decimal(token.replace(",", "").strip().strip("()"))
    return -abs(value) if token.strip().startswith("(") and token.strip().endswith(")") else value


def _is_financial_statement_table(text: str) -> bool:
    """Require a statement title, period/unit headers and a numeric statement row."""
    if not any(_STATEMENT_TITLE.fullmatch(line.strip()) for line in text.splitlines()):
        return False
    if not re.search(r"(?:\bin\s+)?(?:INR\s+)?(?:crores?|lakhs?|millions?|thousands?)\b", text, re.I):
        return False
    periods = _statement_periods(text)
    if len(periods) < 2:
        return False
    lines = text.splitlines()
    has_note_column = bool(re.search(r"\bNotes\b", text, re.I))
    return any(
        pattern.fullmatch(line.strip())
        and len(_local_statement_row_values(
            lines, index, has_note_column=has_note_column, expected_columns=len(periods)
        )[0]) == len(periods)
        for index, line in enumerate(lines)
        for pattern, _ in _LOCAL_STATEMENT_ROWS
    )


def _statement_scope(text: str) -> str | None:
    title = next((line.strip().casefold() for line in text.splitlines()
                  if _STATEMENT_TITLE.fullmatch(line.strip())), "")
    standalone = title.startswith("standalone") or bool(re.search(
        r"\bstandalone(?:-| )financial statements\b", text, re.I
    ))
    consolidated = title.startswith("consolidated") or bool(re.search(
        r"\bconsolidated(?:-| )financial statements\b", text, re.I
    ))
    if standalone and not consolidated:
        return "standalone"
    if consolidated and not standalone:
        return "consolidated"
    return None


def _is_actual_eps_evidence(evidence: str, source_text: str = "") -> bool:
   """Accept only an actual EPS table row, not narrative EPS impacts or trends."""
   evidence_text = " ".join(str(evidence or "").split())
   source = " ".join(str(source_text or "").split())
   combined = f"{evidence_text}\n{source}".casefold()

   if not re.search(
       r"\b(?:basic|diluted|weighted[- ]average)?\s*(?:earnings per (?:share|equity share)|eps)\b",
       evidence_text,
       re.I,
   ):
       return False

   adjustment_terms = (
       r"\b(?:positive|negative)?\s*(?:impact|effect|change|growth|increase|decrease)",
       r"\b(?:normaliz(?:e|ed|ation)|adjustment|tax refund|tax reversal|tax provisions?)\b",
       r"\b(?:y-o-y|yoy)\b",
   )
   if any(re.search(pattern, combined, re.I) for pattern in adjustment_terms):
       return False

   if _is_financial_statement_table(source):
       return True

   key_table_heading = re.search(
       r"(?:key trends|key financial (?:data|performance)|in\s*[₹`$€£¥]?\s*(?:inr|rupees?)?\s*crore"
       r"(?:[^.\n]*per (?:equity )?share[^.\n]*)?)",
       combined,
       re.I,
   )
   return bool(key_table_heading and re.search(
       r"\b(?:basic|diluted)?\s*(?:earnings per (?:share|equity share)|eps)\b",
       evidence_text,
       re.I,
   ))


_CONCEPT_EVIDENCE = {
    "revenue": re.compile(r"\b(?:revenue(?: from operations)?|operating revenue|income from operations|total income|total revenue)\b", re.I),
    "operating_revenue": re.compile(r"\b(?:revenue from operations|operating revenue|income from operations)\b", re.I),
    "expenses": re.compile(r"^\s*(?:total expenses|total expenditure)\s*$", re.I | re.M),
    "operating_expenses": re.compile(r"\boperating expenses\b", re.I),
    "employee_expenses": re.compile(r"\bemployee(?:s)? benefits? expenses?\b", re.I),
    "finance_costs": re.compile(r"\bfinance costs?\b", re.I),
    "depreciation": re.compile(r"\bdepreciation(?: and amortisation| & amortization)?(?: expenses?)?\b", re.I),
    "other_expenses": re.compile(r"\bother expenses\b", re.I),
    "return_on_assets": re.compile(r"\breturn on assets\b", re.I),
    "return_on_equity": re.compile(r"\breturn on equity\b", re.I),
    "current_ratio": re.compile(r"\bcurrent ratio\b", re.I),
    "debt_to_equity_ratio": re.compile(r"\bdebt[ -]to[ -]equity ratio\b", re.I),
    "gross_profit": re.compile(r"\bgross profit\b", re.I),
    "operating_profit": re.compile(r"\b(?:operating profit|profit from operations|EBIT)\b", re.I),
    "net_profit": re.compile(r"\b(?:net profit(?: after tax)?|profit after tax|profit for the Y?\s*ear|net income)\b", re.I),
    "total_assets": re.compile(r"\btotal assets\b", re.I),
    "current_assets": re.compile(r"\bcurrent assets\b", re.I),
    "total_liabilities": re.compile(r"\btotal liabilities\b", re.I),
    "current_liabilities": re.compile(r"\bcurrent liabilities\b", re.I),
    "total_debt": re.compile(r"\b(?:total debt|total borrowings)\b", re.I),
    "shareholders_equity": re.compile(r"\b(?:shareholders'? equity|total equity)\b", re.I),
    "operating_cash_flow": re.compile(r"\b(?:cash flow from operating activities|net cash (?:flow )?from operating activities|net cash flows? generated from operating activities|operating cash flow)\b", re.I),
    "investing_cash_flow": re.compile(r"\b(?:cash flow from investing activities|net cash (?:flow )?(?:used in|from) investing activities)\b", re.I),
    "financing_cash_flow": re.compile(r"\b(?:cash flow from financing activities|net cash (?:flow )?(?:used in|from) financing activities)\b", re.I),
    "eps": re.compile(r"\b(?:earnings per share|EPS)\b", re.I),
}


def _metric_concept_supported(name: str, evidence: str, source_text: str = "") -> bool:
    pattern = _CONCEPT_EVIDENCE.get(name)
    if not pattern or not pattern.search(evidence):
        return False
    if name == "expenses":
        # The aggregate row is accepted only on a formally identified statement.
        return _is_financial_statement_table(source_text)
    if name == "eps":
        return _is_actual_eps_evidence(evidence, source_text)
    return True


def _explicit_statement_currencies(document: dict[str, Any]) -> dict[int, str]:
    """Collect one unambiguous currency from each financial statement page heading."""
    currencies_by_page: dict[int, str] = {}
    direct_heading_patterns = (
        ("INR", re.compile(r"(?:₹|\bINR\b|\bRs\.?\b)(?:\s+in)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", re.I)),
        ("USD", re.compile(r"(?:\bUSD\b|US\$)(?:\s+in)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", re.I)),
        ("EUR", re.compile(r"(?:\bEUR\b|€)(?:\s+in)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", re.I)),
        ("GBP", re.compile(r"(?:\bGBP\b|£)(?:\s+in)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", re.I)),
        ("JPY", re.compile(r"(?:\bJPY\b|¥)(?:\s+in)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", re.I)),
    )

    for page_item in document.get("pages") or []:
        try:
            page_number = int(page_item["page"])
        except (KeyError, TypeError, ValueError):
            continue
        text = str(page_item.get("text") or "")
        if not _is_financial_statement_table(text):
            continue

        detected: set[str] = set()
        for heading in page_item.get("currency_headings") or []:
            if not isinstance(heading, dict):
                continue
            currency = str(heading.get("currency") or "").upper()
            symbol = str(heading.get("symbol") or "")
            unit = str(heading.get("unit") or "")
            if currency not in CURRENCY_ALIASES or not unit or not _phrase_is_reported(unit, text):
                continue
            if currency == "INR" and symbol == "₹":
                detected.add(currency)
            elif symbol.upper() == currency:
                detected.add(currency)
            elif any(
                _phrase_is_reported(alias, symbol)
                for alias in CURRENCY_ALIASES[currency]
                if alias not in {"INR", "USD", "EUR", "GBP", "JPY"}
            ):
                detected.add(currency)

        # Also support PDFs whose text layer exposes the symbol or currency code
        # directly in the same financial-heading line as the unit.
        for line in text.splitlines():
            if not re.search(r"(?:\bin\s+)?(?:crores?|lakhs?|millions?|thousands?)\b", line, re.I):
                continue
            detected.update(
                currency for currency, pattern in direct_heading_patterns
                if pattern.search(line)
            )

        if len(detected) == 1:
            currencies_by_page[page_number] = next(iter(detected))
    return currencies_by_page


def _apply_currency_to_result(
    result: dict[str, Any], currencies_by_page: dict[int, str]
) -> None:
    """Apply heading-backed currency to a copied result without changing stored cache entries."""
    def apply(metric: dict[str, Any]) -> None:
        if metric.get("currency") is not None:
            return
        try:
            currency = currencies_by_page.get(int(metric.get("page")))
        except (TypeError, ValueError):
            currency = None
        if currency:
            metric["currency"] = currency

    for metric in result.get("metrics") or []:
        if isinstance(metric, dict):
            apply(metric)
    for calculation in result.get("calculations") or []:
        if not isinstance(calculation, dict):
            continue
        for metric in calculation.get("sources") or []:
            if isinstance(metric, dict):
                apply(metric)


def _candidate_pdf_sections(
    sections: list[tuple[str, int | None, str | None, str]],
) -> list[tuple[str, int | None, str | None, str]]:
    """Keep financial statement rows and nearby headers; omit narrative pages locally."""
    candidates = []
    statement_tables = [
        section for section in sections
        if section[1] is not None and _is_financial_statement_table(section[3])
    ]
    # Formal statements contain the clearest source and column context. Prefer
    # these pages to nearby narrative mentions such as segment growth summaries.
    if statement_tables:
        return statement_tables
    for source, page, sheet, text in sections:
        if page is None:
            candidates.append((source, page, sheet, text))
            continue
        lines = text.splitlines()
        direct_hits = [
            index for index, line in enumerate(lines)
            if _amount_tokens_without_periods(line)
            and any(pattern.search(line) for pattern, _ in _FINANCIAL_LABELS)
        ]
        # Table text can put a metric label and its amount on adjacent lines.
        split_line_hits = [
            index for index, line in enumerate(lines)
            if not _amount_tokens_without_periods(line)
            and any(pattern.search(line) for pattern, _ in _FINANCIAL_LABELS)
            and any(_amount_tokens_without_periods(lines[near]) for near in range(max(0, index - 1), min(len(lines), index + 2)))
        ]
        if not direct_hits and not split_line_hits:
            continue
        selected: set[int] = set()
        selected.update(direct_hits)
        for index, line in enumerate(lines):
            if re.search(r"\b(?:standalone|consolidated) financial statements\b", line, re.I):
                selected.add(index)
        for index in split_line_hits:
            selected.update(range(max(0, index - 1), min(len(lines), index + 2)))
        # Include page-level period and unit headings so comparative rows remain interpretable.
        for index, line in enumerate(lines):
            has_period_header = re.search(r"\b(?:FY\s*['’]?20?\d{2}|financial year|year ended|year ending)\b", line, re.I)
            has_unit_header = re.search(r"\b(?:amounts? in|in)\s*(?:INR|Rs\.?|₹)?\s*(?:crores?|lakhs?|millions?|thousands?)\b", line, re.I)
            has_period_header = has_period_header or bool(re.search(r"\b(?:as at|as of|for the year)\b|20\d{2}", line, re.I))
            if has_period_header or has_unit_header:
                selected.add(index)
        candidate_text = "\n".join(lines[index] for index in sorted(selected) if lines[index].strip())
        if candidate_text.strip():
            candidates.append((source, page, sheet, candidate_text))
    return candidates


def _local_row_metrics(
    sections: list[tuple[str, int | None, str | None, str]],
    currencies_by_page: dict[int, str] | None = None,
) -> tuple[list[Metric], list[tuple[str, int | None, str | None, str]]]:
    """Extract only single-value, explicitly periodized rows that are unambiguous in Python."""
    found: list[Metric] = []
    residual_lines: list[list[str]] = []
    local_candidates: list[tuple[Metric, int]] = []
    for section_index, (source, page, sheet, text) in enumerate(sections):
        lines = text.splitlines()
        if page is not None and _is_financial_statement_table(text):
            periods = _statement_periods(text)
            statement_title = next(
                (line.strip().casefold() for line in lines if _STATEMENT_TITLE.fullmatch(line.strip())),
                "",
            )
            if "balance sheet" in statement_title:
                allowed_names = {"total_assets", "total_liabilities", "current_assets", "current_liabilities", "total_debt", "shareholders_equity"}
            elif "profit and loss" in statement_title:
                allowed_names = {"revenue", "operating_revenue", "expenses", "operating_expenses", "employee_expenses", "finance_costs", "depreciation", "other_expenses", "gross_profit", "operating_profit", "net_profit", "eps"}
            elif "cash flows" in statement_title:
                allowed_names = {"operating_cash_flow", "investing_cash_flow", "financing_cash_flow", "free_cash_flow"}
            else:
                allowed_names = set()
            has_note_column = bool(re.search(r"\bNotes\b", text, re.I))
            consumed: set[int] = set()
            for index, line in enumerate(lines):
                label = next(
                    ((pattern, name) for pattern, name in _LOCAL_STATEMENT_ROWS if pattern.fullmatch(line.strip())),
                    None,
                )
                if label is None or label[1] not in allowed_names:
                    continue
                values, value_lines = _local_statement_row_values(
                    lines, index, has_note_column=has_note_column, expected_columns=len(periods)
                )
                if len(values) != len(periods):
                    continue
                evidence_start = index
                evidence_end = max(value_lines)
                evidence = "\n".join(lines[evidence_start:evidence_end + 1]).strip()
                for period, amount in zip(periods, values):
                    try:
                        currency = _reported_attribute(None, text, CURRENCY_ALIASES, "currency")
                        if currency is None and currencies_by_page:
                            currency = currencies_by_page.get(page)
                        unit = _reported_attribute(None, text, UNIT_ALIASES, "unit")
                        metric = Metric(
                            name=label[1], value=_statement_amount(amount), period=period,
                            currency=currency, unit=unit, source=source, page=page,
                            sheet=sheet, reporting_scope=_statement_scope(text), evidence=evidence[:1200],
                        )
                        if _number_is_reported(metric.value, metric.evidence):
                            local_candidates.append((metric, section_index))
                            consumed.update(range(index, evidence_end + 1))
                    except (ValidationError, ValueError):
                        continue
            residual = "\n".join(line for index, line in enumerate(lines) if index not in consumed).strip()
            if residual:
                residual_lines.append([residual])
            else:
                residual_lines.append([])
            continue

        keep: list[str] = []
        for line in lines:
            pieces = [part.strip() for part in line.split(";") if part.strip()]
            unparsed: list[str] = []
            for piece in pieces:
                matches = [(pattern, name) for pattern, name in _FINANCIAL_LABELS if pattern.search(piece)]
                period = _normalize_period("", piece) or _normalize_period("", text)
                parsed = False
                if len(matches) == 1 and period and (matches[0][1] != "expenses" or _is_financial_statement_table(text)):
                    match = matches[0][0].search(piece)
                    suffix = piece[match.end():] if match else ""
                    amounts = [match.group(0) for match in _amount_tokens_without_periods(suffix)]
                    if len(amounts) == 1:
                        try:
                            currency = _reported_attribute(None, text, CURRENCY_ALIASES, "currency")
                            unit = _reported_attribute(None, text, UNIT_ALIASES, "unit")
                            metric = Metric(
                                name=matches[0][1], value=amounts[0], period=period,
                                currency=currency, unit=unit, source=source, page=page,
                                sheet=sheet, reporting_scope=_statement_scope(text), evidence=piece[:1200],
                            )
                            if _number_is_reported(metric.value, metric.evidence):
                                local_candidates.append((metric, section_index))
                                parsed = True
                        except (ValidationError, ValueError):
                            pass
                if not parsed:
                    unparsed.append(piece)
            if unparsed:
                keep.append("; ".join(unparsed))
        residual_lines.append(keep)

    locations_by_fact: dict[tuple, set[tuple]] = {}
    for metric, _ in local_candidates:
        key = (metric.name, metric.value, metric.period, metric.currency, metric.unit, metric.evidence)
        locations_by_fact.setdefault(key, set()).add((metric.source, metric.page, metric.sheet))
    for metric, section_index in local_candidates:
        key = (metric.name, metric.value, metric.period, metric.currency, metric.unit, metric.evidence)
        if len(locations_by_fact[key]) > 1:
            # Repeated identical text has ambiguous provenance; leave it for review/extraction.
            residual_lines[section_index].append(metric.evidence)
        else:
            found.append(metric)

    residual = [
        (source, page, sheet, "\n".join(lines).strip())
        for (source, page, sheet, _), lines in zip(sections, residual_lines)
        if "\n".join(lines).strip()
    ]
    return found, residual


def _contains_financial_value_candidate(text: str) -> bool:
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if any(pattern.search(line) for pattern, _ in _FINANCIAL_LABELS):
            if _amount_tokens_without_periods(line) or any(
                _amount_tokens_without_periods(lines[near])
                for near in range(max(0, index - 1), min(len(lines), index + 2))
            ):
                return True
    return False


def _batch_cache_key(document_hash: str, model: str, fragments: list[dict[str, Any]]) -> str:
    pages = sorted({int(item["page"]) for item in fragments if item.get("page") is not None})
    page_range = (pages[0], pages[-1]) if pages else None
    text_hash = hashlib.sha256(json.dumps(
        [(item.get("page"), item.get("sheet"), item.get("text")) for item in fragments],
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")).hexdigest()
    payload = (document_hash, page_range, model, CACHE_VERSION, PROMPT_SCHEMA_VERSION, text_hash)
    return hashlib.sha256(repr(payload).encode("utf-8")).hexdigest()


def _extract_section(
    client: Any,
    model: str,
    filename: str,
    page: int | None,
    sheet: str | None,
    text: str,
) -> list[Metric]:
    fragment = {
        "section_id": 0,
        "filename": filename,
        "page": page,
        "sheet": sheet,
        "text": text[:MAX_FRAGMENT_CHARS],
        "source_text": text,
    }
    return _extract_batch(client, model, [fragment])


def _fragment_sections(
    sections: list[tuple[str, int | None, str | None, str]],
) -> list[dict[str, Any]]:
    fragments: list[dict[str, Any]] = []
    fragment_id = 0
    step = MAX_FRAGMENT_CHARS - FRAGMENT_OVERLAP
    for filename, page, sheet, source_text in sections:
        start = 0
        while start < len(source_text):
            end = min(start + MAX_FRAGMENT_CHARS, len(source_text))
            fragments.append({
                "section_id": fragment_id,
                "filename": filename,
                "page": page,
                "sheet": sheet,
                "text": source_text[start:end],
                "source_text": source_text,
            })
            fragment_id += 1
            if end >= len(source_text):
                break
            start += step
    return fragments


def _batch_fragments(fragments: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    batches: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    char_count = 0
    for fragment in fragments:
        size = len(fragment["text"])
        if current and char_count + size > MAX_BATCH_CHARS:
            batches.append(current)
            current, char_count = [], 0
        current.append(fragment)
        char_count += size
    if current:
        batches.append(current)
    return batches


def _is_request_too_large(error: Exception) -> bool:
    status = getattr(error, "status_code", None)
    message = str(error).casefold()
    return status == 413 and any(
        phrase in message
        for phrase in ("tokens per minute", "request too large", "reduce your message size", "requested", "safe request budget", "exceeds the configured tpm")
    )


def _extract_batch_adaptive(
    client: Any,
    model: str,
    fragments: list[dict[str, Any]],
    review_metrics: list[dict[str, Any]] | None = None,
    document_hash: str = "",
    split_depth: int = 0,
) -> tuple[list[Metric], list[tuple[dict[str, Any], Exception]], int]:
    """Split oversized/truncated requests with a strict retry-depth bound."""
    cache_key = _batch_cache_key(document_hash, model, fragments) if document_hash else None
    if cache_key:
        with _CACHE_LOCK:
            cached = _BATCH_CACHE.get(cache_key)
        if cached is not None:
            record_cache(True)
            record_extraction_batch("cached")
            logger.info("Extraction batch cache hit page_range=%s-%s", min(
                (item["page"] for item in fragments if item.get("page") is not None), default="n/a"
            ), max((item["page"] for item in fragments if item.get("page") is not None), default="n/a"))
            filename = str(fragments[0].get("filename") or "unknown")
            if review_metrics is not None:
                cached_reviews = copy.deepcopy(cached.get("review_metrics") or [])
                for review in cached_reviews:
                    for candidate in review.get("candidate_sources") or []:
                        candidate["source"] = filename
                review_metrics.extend(cached_reviews)
            cached_metrics = [Metric.model_validate(item) for item in cached.get("metrics") or []]
            for metric in cached_metrics:
                metric.source = filename
            return cached_metrics, [], 1
        record_cache(False)
        logger.debug("Extraction batch cache miss page_range=%s-%s", min(
            (item["page"] for item in fragments if item.get("page") is not None), default="n/a"
        ), max((item["page"] for item in fragments if item.get("page") is not None), default="n/a"))

    local_review: list[dict[str, Any]] = []
    try:
        metrics = _extract_batch(client, model, fragments, review_metrics=local_review,
                                 document_hash=document_hash)
        if review_metrics is not None:
            review_metrics.extend(local_review)
        if cache_key:
            with _CACHE_LOCK:
                _BATCH_CACHE[cache_key] = {
                    "metrics": [item.model_dump(mode="json") for item in metrics],
                    "review_metrics": copy.deepcopy(local_review),
                }
                while len(_BATCH_CACHE) > 512:
                    _BATCH_CACHE.pop(next(iter(_BATCH_CACHE)))
        record_extraction_batch("success")
        return metrics, [], 1
    except Exception as exc:
        is_truncated = (
            isinstance(exc, ResponseDiagnosticError)
            and exc.safe_diagnostic == "truncated_json"
        )
        should_split = _is_request_too_large(exc) or is_truncated

        if not should_split:
            record_extraction_batch("failed")
            return [], [(fragment, exc) for fragment in fragments], 0

        if isinstance(exc, GroqRequestTooLarge):
            record_preflight_split("extraction")

        # A response can be truncated even for a small section. Bound recursive
        # splitting so one document cannot fan out into an exponential number of
        # provider calls. Failed leaves are reported with their source locations.
        if split_depth >= MAX_ADAPTIVE_SPLIT_DEPTH:
            logger.warning(
                "Extraction split limit reached depth=%s fragment_count=%s; marking batch failed.",
                split_depth, len(fragments),
            )
            record_extraction_batch("failed")
            return [], [(fragment, exc) for fragment in fragments], 0

        if is_truncated:
            logger.warning(
                "Truncated extraction response; splitting batch into smaller requests (depth=%s).",
                split_depth + 1,
            )

        if len(fragments) > 1:
            midpoint = len(fragments) // 2
            groups = (fragments[:midpoint], fragments[midpoint:])
        elif len(fragments[0]["text"]) > MIN_ADAPTIVE_SPLIT_CHARS:
            fragment = fragments[0]
            text = fragment["text"]
            midpoint = len(text) // 2
            groups = tuple(
                [{**fragment, "text": part}]
                for part in (text[:midpoint], text[midpoint:])
            )
        else:
            record_extraction_batch("failed")
            return [], [(fragment, exc) for fragment in fragments], 0

        metrics: list[Metric] = []
        failures: list[tuple[dict[str, Any], Exception]] = []
        successes = 0
        for group in groups:
            part_metrics, part_failures, part_successes = _extract_batch_adaptive(
                client, model, group, review_metrics=review_metrics,
                document_hash=document_hash,
                split_depth=split_depth + 1,
            )
            metrics.extend(part_metrics)
            failures.extend(part_failures)
            successes += part_successes
        return metrics, failures, successes


def _extract_batch(
    client: Any,
    model: str,
    fragments: list[dict[str, Any]],
    *,
    review_metrics: list[dict[str, Any]] | None = None,
    document_hash: str = "",
) -> list[Metric]:
    prompt = {
        "task": "Extract explicitly reported financial metrics from these source sections.",
        "allowed_names": list(METRIC_NAMES),
        "rules": [
            "Return only values explicitly present in the supplied text; never infer missing values.",
            "Do not calculate ratios or trends; Python calculates those after extraction.",
            "Keep negative values negative and periods exactly as reported.",
            "Return the section_id for each metric from the section containing its evidence.",
            "Preserve currency and unit only when explicitly stated; otherwise use null.",
            "Extract expenses only from an explicit aggregate Total Expenses or Total Expenditure line in a financial statement table; never relabel R&D, accrued, operational statistics, or narrative amounts as expenses.",
            "Do not infer reporting scope; it is assigned deterministically from the source statement heading.",
            "Evidence must be an exact, short substring copied from the selected section.",
            "Return an empty metrics array when no supported metric appears.",
        ],
        "output_schema": {
            "metrics": [{
                "name": "revenue", "value": "123.4", "period": "FY 2025",
                "currency": "INR", "unit": "crore", "section_id": 0,
                "evidence": "Revenue from operations 123.4 crore",
            }]
        },
        "sections": [{
            "section_id": section["section_id"],
            "source": section["filename"],
            "page": section["page"],
            "sheet": section["sheet"],
            "text": section["text"],
        } for section in fragments],
    }
    response = _groq_completion_with_retry(
        client,
        batch_id=_batch_cache_key(document_hash, model, fragments) if document_hash else None,
        model=model,
        messages=[
            {"role": "system", "content": "Extract financial facts faithfully. Return valid JSON only. Never invent values or source locations."},
            {"role": "user", "content": json.dumps(prompt, ensure_ascii=False)},
        ],
        temperature=0,
        max_completion_tokens=1500,
    )
    choices = getattr(response, "choices", None)
    if not choices:
        mark_request_result(response, success=False, diagnostic="missing_response_choices")
        raise ResponseDiagnosticError("missing_response_choices")
    choice = choices[0]
    finish_reason = getattr(choice, "finish_reason", None)
    message = getattr(choice, "message", None)
    content = getattr(message, "content", None)
    raw_content = content.strip() if isinstance(content, str) else ""
    if finish_reason == "length":
        mark_request_result(response, success=False, diagnostic="truncated_json")
        raise ResponseDiagnosticError("truncated_json", content_chars=len(raw_content), finish_reason=finish_reason)
    if not raw_content:
        mark_request_result(response, success=False, diagnostic="empty_content")
        raise ResponseDiagnosticError("empty_content", finish_reason=finish_reason)
    if raw_content.startswith("```") and raw_content.endswith("```"):
        raw_content = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_content, flags=re.I).strip()
    try:
        payload = json.loads(raw_content)
    except json.JSONDecodeError as exc:
        at_end = exc.pos >= len(raw_content)
        diagnostic = "truncated_json" if at_end or "unterminated" in exc.msg.casefold() else "malformed_json"
        mark_request_result(response, success=False, diagnostic=diagnostic)
        raise ResponseDiagnosticError(diagnostic, content_chars=len(raw_content), finish_reason=finish_reason) from None
    if not isinstance(payload, dict) or not isinstance(payload.get("metrics"), list):
        mark_request_result(response, success=False, diagnostic="schema_validation_failure")
        raise ResponseDiagnosticError("schema_validation_failure", content_chars=len(raw_content), finish_reason=finish_reason)

    metrics: list[Metric] = []
    for item in payload["metrics"]:
        if not isinstance(item, dict):
            _review_metric(review_metrics, {"value": item}, "malformed_metric_record")
            continue
        raw_name = str(item.get("name", "")).strip().lower()
        name = ALIASES.get(raw_name, raw_name.replace(" ", "_"))
        if name not in METRIC_NAMES:
            logger.warning("Flagging unsupported metric name from provider response for review.")
            _review_metric(review_metrics, item, "unsupported_metric_name")
            continue

        evidence = str(item.get("evidence") or "").strip()
        if not evidence:
            _review_metric(review_metrics, item, "missing_evidence_snippet")
            continue
        reported_id = item.get("section_id")
        candidates = [fragment for fragment in fragments if evidence.casefold() in fragment["text"].casefold()]
        if reported_id is not None:
            try:
                selected = [fragment for fragment in candidates if fragment["section_id"] == int(reported_id)]
            except (TypeError, ValueError):
                selected = []
        else:
            selected = candidates
        locations = {(x["filename"], x["page"], x["sheet"]) for x in selected}
        if len(locations) != 1:
            logger.warning("Ignoring metric with missing or ambiguous source location (%s)", name)
            candidate_sources = [
                {"source": source, "page": page, "sheet": sheet}
                for source, page, sheet in sorted(
                    {(x["filename"], x["page"], x["sheet"]) for x in candidates},
                    key=lambda location: (location[0], location[1] or 0, location[2] or ""),
                )
            ]
            _review_metric(
                review_metrics, item,
                "ambiguous_source_location" if locations else "evidence_or_section_id_not_found",
                candidate_sources,
            )
            continue
        filename, page, sheet = next(iter(locations))
        matching_fragments = [x for x in selected if (x["filename"], x["page"], x["sheet"]) == (filename, page, sheet)]
        source_text = next((x.get("source_text", x["text"]) for x in matching_fragments if evidence.casefold() in x["text"].casefold()), "")
        period = _normalize_period(item.get("period"), source_text)
        if not source_text:
            logger.warning("Metric has no matching source evidence (%s)", name)
            _review_metric(review_metrics, item, "evidence_not_found_at_source_location")
            continue
        if not period:
            logger.warning("Metric has a missing or unverified reporting period (%s)", name)
            _review_metric(review_metrics, item, "reporting_period_missing_or_unverified", [{"source": filename, "page": page, "sheet": sheet}])
            continue
        if name == "eps" and not _is_actual_eps_evidence(evidence, source_text):
            logger.warning("Ignoring narrative or adjustment EPS value as not an actual reported EPS metric.")
            _review_metric(review_metrics, item, "eps_impact_or_change_not_actual_reported_eps",
                            [{"source": filename, "page": page, "sheet": sheet}])
            continue
        currency = _reported_attribute(item.get("currency"), source_text, CURRENCY_ALIASES, "currency")
        unit = _reported_attribute(item.get("unit"), source_text, UNIT_ALIASES, "unit")
        if item.get("currency") and currency is None:
            _review_metric(review_metrics, item, "currency_not_supported_by_source", [{"source": filename, "page": page, "sheet": sheet}])
        if item.get("unit") and unit is None:
            _review_metric(review_metrics, item, "unit_not_supported_by_source", [{"source": filename, "page": page, "sheet": sheet}])
        try:
            metric = Metric(
                name=name, value=item.get("value"), period=period,
                currency=currency, unit=unit, source=filename,
                page=page, sheet=sheet, reporting_scope=_statement_scope(source_text), evidence=evidence,
            )
        except ValidationError:
            logger.warning("Flagging invalid extracted metric fields for review (%s).", name)
            _review_metric(review_metrics, item, "invalid_metric_value_or_fields", [{"source": filename, "page": page, "sheet": sheet}])
            continue
        if not _number_is_reported(metric.value, evidence):
            logger.warning("Ignoring metric value absent from source quote (%s)", name)
            _review_metric(review_metrics, item, "value_not_present_in_evidence", [{"source": filename, "page": page, "sheet": sheet}])
            continue
        if not _metric_concept_supported(name, evidence, source_text):
            _review_metric(review_metrics, item, "metric_concept_not_supported_by_evidence", [{"source": filename, "page": page, "sheet": sheet}])
            continue
        metrics.append(metric)
    mark_request_result(response, success=True)
    return metrics


def _same_basis(left: Metric, right: Metric) -> bool:
    return (
        bool(left.unit)
        and bool(left.reporting_scope)
        and left.unit == right.unit
        and left.currency == right.currency
        and left.reporting_scope == right.reporting_scope
    )


def _unambiguous_metric(
    values: list[Metric],
    name: str,
) -> Metric | None:
    candidates = [
        item for item in values
        if item.name == name
    ]

    if not candidates:
        return None

    signatures = {
        (item.value, item.currency, item.unit)
        for item in candidates
    }

    return candidates[0] if len(signatures) == 1 else None


def _calculate(metrics: list[Metric]) -> list[Calculation]:
    calculations: list[Calculation] = []
    by_period: dict[tuple[str, str | None], list[Metric]] = {}

    for metric in metrics:
        by_period.setdefault((metric.period, metric.reporting_scope), []).append(metric)

    ratio_specs = (
        (
            "profit_margin",
            "net_profit",
            "revenue",
            "net_profit / revenue * 100",
            Decimal("100"),
        ),
        (
            "operating_margin",
            "operating_profit",
            "revenue",
            "operating_profit / revenue * 100",
            Decimal("100"),
        ),
        (
            "gross_margin",
            "gross_profit",
            "revenue",
            "gross_profit / revenue * 100",
            Decimal("100"),
        ),
        (
            "liabilities_to_assets",
            "total_liabilities",
            "total_assets",
            "total_liabilities / total_assets",
            Decimal("1"),
        ),
        (
            "debt_to_assets",
            "total_debt",
            "total_assets",
            "total_debt / total_assets",
            Decimal("1"),
        ),
        (
            "debt_to_equity",
            "total_debt",
            "shareholders_equity",
            "total_debt / shareholders_equity",
            Decimal("1"),
        ),
        (
            "current_ratio",
            "current_assets",
            "current_liabilities",
            "current_assets / current_liabilities",
            Decimal("1"),
        ),
    )

    for (period, reporting_scope), values in by_period.items():
        for name, top_name, bottom_name, formula, multiplier in ratio_specs:
            top = _unambiguous_metric(values, top_name)
            bottom = _unambiguous_metric(values, bottom_name)

            if not top or not bottom or not _same_basis(top, bottom):
                continue

            ratio = calculate_ratio(top.value, bottom.value)

            if ratio is None:
                continue

            if multiplier != 1:
                ratio = (ratio * multiplier).quantize(
                    Decimal("0.01")
                )

            calculations.append(
                Calculation(
                    name=name,
                    value=ratio,
                    period=period,
                    reporting_scope=reporting_scope,
                    formula=formula,
                    sources=[
                        top.model_dump(mode="json"),
                        bottom.model_dump(mode="json"),
                    ],
                )
            )

    trend_groups: dict[
        tuple[str, int, str | None],
        list[tuple[int, str, list[Metric]]],
    ] = {}

    for (period, reporting_scope), values in by_period.items():
        year = _period_year(period)

        if year is not None:
            trend_groups.setdefault(
                (*_period_kind(period), reporting_scope),
                [],
            ).append((year, period, values))

    for rows in trend_groups.values():
        ordered = sorted(
            rows,
            key=lambda row: (row[0], row[1]),
        )

        for prior_row, current_row in zip(ordered, ordered[1:]):
            _, prior_period, prior_values = prior_row
            _, current_period, current_values = current_row

            for metric_name in (
                "revenue", "net_profit", "operating_profit", "operating_cash_flow", "total_debt"
            ):
                prior = _unambiguous_metric(
                    prior_values,
                    metric_name,
                )
                current = _unambiguous_metric(
                    current_values,
                    metric_name,
                )

                if (
                    not prior
                    or not current
                    or not _same_basis(prior, current)
                ):
                    continue

                growth = calculate_growth(
                    current.value,
                    prior.value,
                )

                if growth is not None:
                    calculations.append(
                        Calculation(
                            name=f"{metric_name}_growth",
                            value=growth,
                            period=current_period,
                            reporting_scope=reporting_scope,
                            formula=(
                                f"({current_period} - {prior_period}) "
                                f"/ abs({prior_period}) * 100"
                            ),
                            sources=[
                                prior.model_dump(mode="json"),
                                current.model_dump(mode="json"),
                            ],
                        )
                    )

    return calculations



def extract_financial_data(
    document: dict[str, Any],
    client: Any | None = None,
) -> dict[str, Any]:
    """Extract source-grounded financial metrics."""

    all_sections = _sections(document)

    if not all_sections:
        raise ValueError(
            "No extracted document text is available "
            "for financial extraction"
        )

    currencies_by_page = _explicit_statement_currencies(document)

    model = os.getenv(
        "GROQ_EXTRACTION_MODEL",
        os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
    )
    document_hash = hashlib.sha256(json.dumps(
        [(page, sheet, text) for _, page, sheet, text in all_sections],
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")).hexdigest()
    cache_payload = {
        "version": CACHE_VERSION,
        "schema_version": PROMPT_SCHEMA_VERSION,
        "document_hash": document_hash,
        "model": model,
    }
    cache_key = hashlib.sha256(
        json.dumps(cache_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    with _CACHE_LOCK:
        cached = _EXTRACTION_CACHE.get(cache_key)
    if cached is not None:
        record_cache(True)
        logger.info("Extraction document cache hit")
        result = copy.deepcopy(cached)
        filename = str(document.get("filename") or "unknown")
        result["source"] = filename
        for metric in result.get("metrics", []):
            metric["source"] = filename
        for calculation in result.get("calculations", []):
            for source in calculation.get("sources", []):
                source["source"] = filename
        for failed in result.get("failed_sections", []):
            failed["source"] = filename
        for review in result.get("review_metrics", []):
            for candidate in review.get("candidate_sources") or []:
                candidate["source"] = filename
        _apply_currency_to_result(result, currencies_by_page)
        result["cache_hit"] = True
        return result

    sections = _candidate_pdf_sections(all_sections) if document.get("pages") else all_sections
    local_metrics, sections = _local_row_metrics(sections, currencies_by_page) if document.get("pages") else ([], sections)
    if document.get("pages"):
        sections = [section for section in sections if _contains_financial_value_candidate(section[3])]
    if document.get("pages"):
        sections = [section for section in sections if _contains_financial_value_candidate(section[3])]
    original_sections = {(source, page, sheet): text for source, page, sheet, text in all_sections}
    fragments = _fragment_sections(sections)
    for fragment in fragments:
        fragment["source_text"] = original_sections.get(
            (fragment["filename"], fragment["page"], fragment["sheet"]),
            fragment["source_text"],
        )
    batches = _batch_fragments(fragments)

    metrics: list[Metric] = list(local_metrics)
    failed_sections: list[dict[str, Any]] = []
    review_metrics: list[dict[str, Any]] = []
    first_error: Exception | None = None
    successful_batches = 0

    # Each batch is an independent task. The router assigns it to the first
    # provider with available capacity; a limited/busy provider does not block
    # the other providers. executor.map preserves source batch order on merge.
    try:
        worker_count = max(1, min(6, int(os.getenv("MARKETPULSE_EXTRACTION_WORKERS", "5"))))
    except (TypeError, ValueError):
        worker_count = 5

    def process_batch(batch: list[dict[str, Any]]):
        batch_reviews: list[dict[str, Any]] = []
        result = _extract_batch_adaptive(
            client, model, batch, review_metrics=batch_reviews,
            document_hash=document_hash,
        )
        return (*result, batch_reviews)

    with ThreadPoolExecutor(max_workers=worker_count, thread_name_prefix="marketpulse-extract") as pool:
        for batch_metrics, batch_failures, batch_successes, batch_reviews in pool.map(process_batch, batches):
            metrics.extend(batch_metrics)
            review_metrics.extend(batch_reviews)
            successful_batches += batch_successes
            if batch_failures:
                if first_error is None:
                    first_error = batch_failures[0][1]
                for item, error in batch_failures:
                    logger.error(
                        "Extraction failed for %s page=%s sheet=%s: %s",
                        item["filename"], item["page"], item["sheet"],
                        safe_error_summary(error),
                    )
                    failed_sections.append({
                        "source": item["filename"],
                        "page": item["page"],
                        "sheet": item["sheet"],
                        "error": safe_error_summary(error),
                    })

    for metric in metrics:
        if metric.currency is None and metric.page is not None:
            metric.currency = currencies_by_page.get(metric.page)

    unique_failures: dict[tuple, dict[str, Any]] = {}
    for failed in failed_sections:
        key = (failed.get("source"), failed.get("page"), failed.get("sheet"), failed.get("error"))
        unique_failures[key] = failed
    failed_sections = list(unique_failures.values())

    if failed_sections and successful_batches == 0 and not metrics:
        if first_error is not None:
            logger.error("All extraction batches failed: %s", safe_error_summary(first_error))
            raise first_error
        raise RuntimeError(
            "Financial extraction failed for all document sections."
        )

    unique_metrics: dict[tuple, Metric] = {}
    for metric in metrics:
        signature = (
            metric.name, metric.value, metric.period, metric.currency, metric.unit,
            metric.source, metric.page, metric.sheet, metric.reporting_scope, metric.evidence,
        )
        unique_metrics[signature] = metric
    metrics = list(unique_metrics.values())

    conflicts: dict[tuple, list[Metric]] = {}
    for metric in metrics:
        basis = (
            metric.name,
            metric.period,
            (metric.currency or "").upper(),
            (metric.unit or "").casefold(),
            (metric.reporting_scope or "").casefold(),
            metric.source,
        )
        conflicts.setdefault(basis, []).append(metric)
    for (name, period, currency, unit, scope, source), candidates in conflicts.items():
        distinct_values = sorted({
            str(metric.value) for metric in candidates
        })
        if len(distinct_values) <= 1:
            continue
        candidate_sources = [
            {
                "source": metric.source,
                "page": metric.page,
                "sheet": metric.sheet,
                "value": str(metric.value),
                "period": metric.period,
                "currency": metric.currency,
                "unit": metric.unit,
                "reporting_scope": metric.reporting_scope,
                "evidence": metric.evidence,
            }
            for metric in candidates
        ]
        _review_metric(
            review_metrics,
            {
                "name": name,
                "value": ", ".join(distinct_values),
                "period": period,
                "currency": currency or None,
                "unit": unit or None,
                "evidence": "; ".join(
                    str(metric.evidence) for metric in candidates
                )[:500],
            },
            "conflicting_metric_values",
            candidate_sources,
        )
    metrics.sort(
        key=lambda item: (
            item.period,
            item.name,
            item.page or 0,
            item.sheet or "",
        )
    )

    present = {
        item.name for item in metrics
    }

    result = ExtractionResult(
        status="partial" if failed_sections or review_metrics else "success",
        source=str(
            document.get("filename") or "unknown"
        ),
        metrics=metrics,
        calculations=_calculate(metrics),
        missing_metrics=[
            name
            for name in METRIC_NAMES
            if name not in present
        ],
        failed_sections=failed_sections,
        review_metrics=review_metrics,
    ).as_json()
    result["cache_hit"] = False
    # A partial run may have failed transiently; keep it out of cache so a
    # later upload can retry the missing sections.
    if result["status"] == "success":
        with _CACHE_LOCK:
            _EXTRACTION_CACHE[cache_key] = copy.deepcopy(result)
            while len(_EXTRACTION_CACHE) > 128:
                _EXTRACTION_CACHE.pop(next(iter(_EXTRACTION_CACHE)))
    return result


def clear_extraction_cache() -> None:
    """Clear the process-local extraction cache for isolated tests."""
    with _CACHE_LOCK:
        _EXTRACTION_CACHE.clear()
        _BATCH_CACHE.clear()
