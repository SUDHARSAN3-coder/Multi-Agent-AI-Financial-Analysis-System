"""Optional Google LangExtract adapter for structured financial document intelligence.

Complements (never replaces) MarketPulse's deterministic parsing and decimal verification.
Explicitly reports installation and credential status instead of fabricating extractions.
"""
from __future__ import annotations

import importlib.util
import os
from typing import Any

from .config import settings


def _langextract_installed() -> bool:
    return importlib.util.find_spec("langextract") is not None


def _is_enabled_flag() -> bool:
    raw = os.getenv("LANGEXTRACT_ENABLED", "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def get_langextract_status() -> dict[str, Any]:
    """Return truthful readiness metadata for Google LangExtract integration."""
    enabled = _is_enabled_flag()
    installed = _langextract_installed()
    has_gemini_key = bool(settings.gemini_api_key)

    if not enabled:
        status = "disabled"
    elif not installed:
        status = "not_installed"
    elif not has_gemini_key:
        status = "missing_credentials"
    else:
        status = "ready"

    return {
        "enabled": enabled,
        "installed": installed,
        "gemini_api_key_configured": has_gemini_key,
        "model": settings.gemini_model,
        "status": status,
        "role": "complementary_structured_extraction",
    }


def extract_financial_observations_with_langextract(
    text: str,
    *,
    document_id: str,
    page_number: int | None = None,
    source_filename: str | None = None,
    max_chars: int = 24000,
) -> dict[str, Any]:
    """Run complementary evidence-grounded extraction via Google LangExtract when available.

    Returns a structured status envelope with `observations` and explicit provenance spans.
    Never invents or substitutes mock financial values when unavailable.
    """
    readiness = get_langextract_status()
    if readiness["status"] != "ready":
        return {
            "status": readiness["status"],
            "engine": "langextract",
            "document_id": document_id,
            "observations": [],
            "message": {
                "disabled": "LangExtract is disabled via LANGEXTRACT_ENABLED=false.",
                "not_installed": "Python package 'langextract' is not installed in this environment; deterministic parser remains active.",
                "missing_credentials": "GEMINI_API_KEY is not configured; LangExtract extraction skipped while deterministic parser remains active.",
            }.get(readiness["status"], "LangExtract unavailable."),
        }

    snippet = str(text or "")[:max_chars].strip()
    if not snippet:
        return {
            "status": "skipped_empty_text",
            "engine": "langextract",
            "document_id": document_id,
            "observations": [],
            "message": "No text supplied for LangExtract extraction.",
        }

    try:
        import langextract as lx  # type: ignore[import-not-found]

        prompt = (
            "Extract financial metrics from this filing excerpt in order of appearance. "
            "Use exact verbatim text spans. Preserve reporting period, unit, currency, and "
            "consolidated vs standalone scope in attributes. Do not infer or calculate missing figures."
        )
        examples = [
            lx.data.ExampleData(
                text="Consolidated revenue from operations for FY2025 was INR 1,62,990 crore.",
                extractions=[
                    lx.data.Extraction(
                        extraction_class="financial_metric",
                        extraction_text="1,62,990",
                        attributes={
                            "metric_name": "revenue",
                            "period": "FY2025",
                            "currency": "INR",
                            "unit": "crore",
                            "reporting_scope": "consolidated",
                        },
                    )
                ],
            )
        ]

        result = lx.extract(
            text_or_documents=snippet,
            prompt_description=prompt,
            examples=examples,
            model_id=settings.gemini_model,
            api_key=settings.gemini_api_key,
        )

        observations: list[dict[str, Any]] = []
        raw_items = getattr(result, "extractions", None) or []
        for item in raw_items:
            attrs = dict(getattr(item, "attributes", None) or {})
            interval = getattr(item, "char_interval", None)
            observations.append({
                "engine": "langextract",
                "document_id": document_id,
                "source_filename": source_filename,
                "page_number": page_number,
                "extraction_class": getattr(item, "extraction_class", "financial_metric"),
                "metric_name": attrs.get("metric_name"),
                "raw_value": getattr(item, "extraction_text", ""),
                "period": attrs.get("period"),
                "currency": attrs.get("currency"),
                "unit": attrs.get("unit"),
                "reporting_scope": attrs.get("reporting_scope") or "unknown",
                "char_start": getattr(interval, "start_pos", None) if interval else None,
                "char_end": getattr(interval, "end_pos", None) if interval else None,
                "verification_status": "UNVERIFIED",
            })

        return {
            "status": "completed",
            "engine": "langextract",
            "model": settings.gemini_model,
            "document_id": document_id,
            "observations": observations,
            "count": len(observations),
        }
    except Exception as exc:
        return {
            "status": "error",
            "engine": "langextract",
            "document_id": document_id,
            "observations": [],
            "error": type(exc).__name__,
            "message": "LangExtract invocation failed; deterministic extraction remains authoritative.",
        }
