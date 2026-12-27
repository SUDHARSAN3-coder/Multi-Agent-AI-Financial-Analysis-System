"""Locale-aware, Python Decimal-safe financial numeric parser.

Never converts authoritative financial values through binary float or int.
Distinguishes standard/Indian/European grouping, parenthetical negatives,
missing indicators (dash/em-dash/N/A -> None, never 0), and ambiguous tokens.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Optional

MISSING_RE = re.compile(r"^(?:[-–—]+|n/?a|nil|none|\.{2,})$", re.IGNORECASE)
CURRENCY_PATTERNS = (
    ("INR", re.compile(r"(?:₹|\bINR\b|\bRs\.?\b)", re.IGNORECASE)),
    ("USD", re.compile(r"(?:\$|\bUSD\b)", re.IGNORECASE)),
    ("EUR", re.compile(r"(?:€|\bEUR\b)", re.IGNORECASE)),
    ("GBP", re.compile(r"(?:£|\bGBP\b)", re.IGNORECASE)),
)
UNIT_PATTERNS = (
    ("crore", re.compile(r"\b(?:crores?|cr\.?)\b", re.IGNORECASE)),
    ("lakh", re.compile(r"\b(?:lakhs?|lacs?)\b", re.IGNORECASE)),
    ("billion", re.compile(r"\b(?:billions?|bn\.?)\b", re.IGNORECASE)),
    ("million", re.compile(r"\b(?:millions?|mn\.?)\b", re.IGNORECASE)),
    ("thousand", re.compile(r"\b(?:thousands?)\b", re.IGNORECASE)),
    ("%", re.compile(r"%")),
)
UNIT_STRIP_RE = re.compile(
    r"\b(?:INR|USD|EUR|GBP|Rs\.?|crores?|cr\.?|lakhs?|lacs?|millions?|mn\.?|billions?|bn\.?|thousands?)\b",
    re.IGNORECASE,
)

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
    is_negative = False
    if work.startswith("(") and work.endswith(")"):
        is_negative = True
        work = work[1:-1].strip()
    if work and work[0] in {"-", "−", "–"}:
        is_negative = True
        work = work[1:].strip()

    currency = next((code for code, pat in CURRENCY_PATTERNS if pat.search(work)), None)
    unit = next((name for name, pat in UNIT_PATTERNS if pat.search(work)), None)
    scale_factor = SCALE_TO_BASE.get(unit or "", Decimal("1"))

    core = UNIT_STRIP_RE.sub("", work)
    core = re.sub(r"[₹$€£%\s]", "", core)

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
            if not re.fullmatch(r"\d{1,3}(?:,\d{2,3})+\.\d+", core):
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
            plain = core.replace(",", "")
            locale_format = "indian" if re.fullmatch(r"\d{1,2}(?:,\d{2})+,\d{3}\.\d+", core) else "standard"
        else:
            if not re.fullmatch(r"\d{1,3}(?:\.\d{3})+,\d+", core):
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
            plain = core.replace(".", "").replace(",", ".")
            locale_format = "european"
    elif has_comma:
        comma_count = core.count(",")
        if re.fullmatch(r"\d{1,3}(?:,\d{2,3})+", core) and (comma_count >= 2 or re.search(r",\d{3}$", core)):
            plain = core.replace(",", "")
            locale_format = "indian_integer" if re.fullmatch(r"\d{1,2}(?:,\d{2})+,\d{3}", core) else "standard_integer"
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
                reason="Ambiguous comma separator (possible decimal comma).",
            )
    elif has_dot:
        if core.count(".") > 1:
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
                reason="Multiple decimal separators detected.",
            )
        plain = core
        locale_format = "decimal"
    else:
        plain = core
        locale_format = "integer"

    try:
        dec = Decimal(plain)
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
    """Deterministic Decimal ratio calculation protecting against zero/invalid denominators."""
    if numerator is None or denominator is None or denominator == 0:
        return None
    return (numerator / denominator) * multiplier
