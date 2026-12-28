"""Locale-aware, Python Decimal-safe financial numeric parser.

Never converts authoritative financial values through binary float or int.
Distinguishes standard/Indian/European grouping, parenthetical negatives,
currency-prefixed negatives (e.g. "₹ (1,250.50)", "₹ -1,250.50"), trailing unit
periods (e.g. "Cr.", "Mn."), missing indicators (dash/em-dash/N/A -> None, never 0),
and malformed/ambiguous tokens.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Optional

MISSING_RE = re.compile(r"^(?:[-–—]+|n/?a|nil|none|\.{2,})$", re.IGNORECASE)
CURRENCY_PATTERNS = (
    ("INR", re.compile(r"(?:₹|\bINR\b|\bRs\.?(?=\s|\d|$))", re.IGNORECASE)),
    ("USD", re.compile(r"(?:\$|\bUSD\b)", re.IGNORECASE)),
    ("EUR", re.compile(r"(?:€|\bEUR\b)", re.IGNORECASE)),
    ("GBP", re.compile(r"(?:£|\bGBP\b)", re.IGNORECASE)),
)
UNIT_PATTERNS = (
    ("crore", re.compile(r"\b(?:crores?\b|cr\.?(?=\s|$))", re.IGNORECASE)),
    ("lakh", re.compile(r"\b(?:lakhs?\b|lacs?\.?(?=\s|$))", re.IGNORECASE)),
    ("billion", re.compile(r"\b(?:billions?\b|bn\.?(?=\s|$))", re.IGNORECASE)),
    ("million", re.compile(r"\b(?:millions?\b|mn\.?(?=\s|$))", re.IGNORECASE)),
    ("thousand", re.compile(r"\bthousands?\b", re.IGNORECASE)),
    ("%", re.compile(r"%")),
)
CURRENCY_STRIP_RE = re.compile(r"(?:₹|\$|€|£|\bINR\b|\bUSD\b|\bEUR\b|\bGBP\b|\bRs\.?(?=\s|\d|\(|[-−–]|$))", re.IGNORECASE)
UNIT_STRIP_RE = re.compile(
    r"\b(?:crores?\b|cr\.?(?=\s|$)|lakhs?\b|lacs?\.?(?=\s|$)|millions?\b|mn\.?(?=\s|$)|billions?\b|bn\.?(?=\s|$)|thousands?\b)",
    re.IGNORECASE,
)

# Strict grouping patterns so malformed values like "12,34,56" are NEVER silently accepted
STANDARD_DEC_RE = re.compile(r"^\d{1,3}(?:,\d{3})+\.\d+$")
INDIAN_DEC_RE = re.compile(r"^\d{1,2}(?:,\d{2})+,\d{3}\.\d+$")
EUROPEAN_DEC_RE = re.compile(r"^\d{1,3}(?:\.\d{3})+,\d+$")
STANDARD_INT_RE = re.compile(r"^\d{1,3}(?:,\d{3})+$")
INDIAN_INT_RE = re.compile(r"^\d{1,2}(?:,\d{2})+,\d{3}$")

SCALE_TO_BASE: dict[str, Decimal] = {
    "thousand": Decimal("1000"),
    "lakh": Decimal("100000"),
    "million": Decimal("1000000"),
    "crore": Decimal("10000000"),
    "billion": Decimal("1000000000"),
}


@dataclass(frozen=True)
class DecimalParseResult:
    raw_value_text: str
    normalized_value: Optional[Decimal]
    is_negative: bool
    is_missing: bool
    currency: Optional[str]
    unit: Optional[str]
    scale_factor: Decimal
    locale_format: str
    status: str  # VERIFIED | MISSING | NEEDS_REVIEW
    reason: str

    def to_dict(self) -> dict[str, object]:
        return {
            "raw_value_text": self.raw_value_text,
            "normalized_value": str(self.normalized_value) if self.normalized_value is not None else None,
            "is_negative": self.is_negative,
            "is_missing": self.is_missing,
            "currency": self.currency,
            "unit": self.unit,
            "scale_factor": str(self.scale_factor),
            "locale_format": self.locale_format,
            "status": self.status,
            "reason": self.reason,
        }


def parse_decimal_safe(raw_input: object) -> DecimalParseResult:
    """Parse a raw financial string into an exact Decimal without binary float loss."""
    raw_text = "" if raw_input is None else str(raw_input).strip()

    if not raw_text or MISSING_RE.match(raw_text):
        return DecimalParseResult(
            raw_value_text=raw_text,
            normalized_value=None,
            is_negative=False,
            is_missing=True,
            currency=None,
            unit=None,
            scale_factor=Decimal("1"),
            locale_format="missing",
            status="MISSING",
            reason="Missing or dash value indicator (never coerced to zero).",
        )

    work = raw_text
    currency = next((code for code, pat in CURRENCY_PATTERNS if pat.search(work)), None)
    unit = next((name for name, pat in UNIT_PATTERNS if pat.search(work)), None)
    scale_factor = SCALE_TO_BASE.get(unit or "", Decimal("1"))

    # Strip currency & unit tokens first so "₹ (1,250.50)", "₹ -1,250.50", and "1,62,990.50 Cr." parse accurately
    core = CURRENCY_STRIP_RE.sub("", work)
    core = UNIT_STRIP_RE.sub("", core)
    core = core.replace("%", "").strip()

    is_negative = False
    if core.startswith("(") and core.endswith(")"):
        is_negative = True
        core = core[1:-1].strip()
    if core and core[0] in {"-", "−", "–"}:
        is_negative = True
        core = core[1:].strip()

    # Handle trailing abbreviated unit period if regex left one after whitespace removal (e.g. "Cr.")
    core = re.sub(r"\s+", "", core)
    if core.endswith(".") and re.fullmatch(r"\d[\d,]*\.\d+\.", core):
        core = core[:-1]

    if not core or not re.fullmatch(r"\d[\d.,]*", core):
        return DecimalParseResult(
            raw_value_text=raw_text,
            normalized_value=None,
            is_negative=is_negative,
            is_missing=False,
            currency=currency,
            unit=unit,
            scale_factor=scale_factor,
            locale_format="invalid",
            status="NEEDS_REVIEW",
            reason="Unrecognized or mixed numeric token.",
        )

    has_comma = "," in core
    has_dot = "." in core
    plain: str
    locale_format: str

    if has_comma and has_dot:
        last_comma = core.rfind(",")
        last_dot = core.rfind(".")
        if last_dot > last_comma:
            if INDIAN_DEC_RE.fullmatch(core):
                plain = core.replace(",", "")
                locale_format = "indian"
            elif STANDARD_DEC_RE.fullmatch(core):
                plain = core.replace(",", "")
                locale_format = "standard"
            else:
                return DecimalParseResult(
                    raw_value_text=raw_text,
                    normalized_value=None,
                    is_negative=is_negative,
                    is_missing=False,
                    currency=currency,
                    unit=unit,
                    scale_factor=scale_factor,
                    locale_format="ambiguous",
                    status="NEEDS_REVIEW",
                    reason="Ambiguous comma/dot grouping.",
                )
        else:
            if EUROPEAN_DEC_RE.fullmatch(core):
                plain = core.replace(".", "").replace(",", ".")
                locale_format = "european"
            else:
                return DecimalParseResult(
                    raw_value_text=raw_text,
                    normalized_value=None,
                    is_negative=is_negative,
                    is_missing=False,
                    currency=currency,
                    unit=unit,
                    scale_factor=scale_factor,
                    locale_format="ambiguous",
                    status="NEEDS_REVIEW",
                    reason="Ambiguous European dot/comma grouping.",
                )
    elif has_comma:
        if INDIAN_INT_RE.fullmatch(core):
            plain = core.replace(",", "")
            locale_format = "indian_integer"
        elif STANDARD_INT_RE.fullmatch(core):
            plain = core.replace(",", "")
            locale_format = "standard_integer"
        else:
            return DecimalParseResult(
                raw_value_text=raw_text,
                normalized_value=None,
                is_negative=is_negative,
                is_missing=False,
                currency=currency,
                unit=unit,
                scale_factor=scale_factor,
                locale_format="ambiguous",
                status="NEEDS_REVIEW",
                reason="Ambiguous comma separator (possible decimal comma or malformed grouping).",
            )
    elif has_dot:
        if core.count(".") > 1 or core.endswith("."):
            return DecimalParseResult(
                raw_value_text=raw_text,
                normalized_value=None,
                is_negative=is_negative,
                is_missing=False,
                currency=currency,
                unit=unit,
                scale_factor=scale_factor,
                locale_format="ambiguous",
                status="NEEDS_REVIEW",
                reason="Multiple or trailing decimal separators detected.",
            )
        plain = core
        locale_format = "decimal"
    else:
        plain = core
        locale_format = "integer"

    try:
        dec = Decimal(plain)
        if not dec.is_finite():
            raise InvalidOperation("Non-finite decimal")
    except InvalidOperation:
        return DecimalParseResult(
            raw_value_text=raw_text,
            normalized_value=None,
            is_negative=is_negative,
            is_missing=False,
            currency=currency,
            unit=unit,
            scale_factor=scale_factor,
            locale_format="invalid",
            status="NEEDS_REVIEW",
            reason="Decimal conversion failed.",
        )

    if is_negative and dec != 0:
        dec = -dec

    return DecimalParseResult(
        raw_value_text=raw_text,
        normalized_value=dec,
        is_negative=is_negative and dec != 0,
        is_missing=False,
        currency=currency,
        unit=unit,
        scale_factor=scale_factor,
        locale_format=locale_format,
        status="VERIFIED",
        reason="Parsed with exact Decimal preservation.",
    )


def safe_ratio_decimal(numerator: Decimal, denominator: Decimal, multiplier: Decimal = Decimal("1")) -> Optional[Decimal]:
    """Deterministic Decimal ratio calculation protecting against zero, non-finite, or invalid denominators."""
    if numerator is None or denominator is None or multiplier is None:
        return None
    if not isinstance(numerator, Decimal) or not isinstance(denominator, Decimal) or not isinstance(multiplier, Decimal):
        return None
    if not numerator.is_finite() or not denominator.is_finite() or not multiplier.is_finite():
        return None
    if denominator == 0:
        return None
    return (numerator / denominator) * multiplier
