"""Sequential upload-analysis workflow with explicit per-agent status."""

from __future__ import annotations

import logging
import traceback
from typing import Any

from backend.agents.extraction_agent import Metric, _calculate, extract_financial_data
from backend.agents.evaluation_agent import evaluate_analysis
from backend.agents.red_flag_agent import analyze_red_flags
from backend.agents.validation_agent import validate_extraction
from backend.services.rag_service import index_document, retrieve_context
from backend.services.groq_client import safe_error_summary

logger = logging.getLogger(__name__)


def _as_mapping(value: Any, *, stage: str) -> dict[str, Any]:
    """Return supported dict/Pydantic inputs as a mapping without dropping data."""
    if isinstance(value, dict):
        return value
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        mapped = dump(mode="python")
        if isinstance(mapped, dict):
            return mapped
    raise TypeError(f"Unsupported {stage} record type: {type(value).__name__}")


def _safe_traceback(exc: Exception) -> str:
    """Log stack frames but never exception text, locals, source text, or credentials."""
    return "".join(traceback.format_tb(exc.__traceback__))[-4000:]


def _document_text(document: dict[str, Any]) -> str:
    if document.get("pages"):
        return "\n\n".join(
            f"[Source: {document.get('filename', 'unknown')} | Page {page.get('page')} ]\n{page.get('text', '')}"
            for page in document["pages"]
        )
    if document.get("sheets"):
        return "\n\n".join(
            f"[Source: {document.get('filename', 'unknown')} | Sheet {sheet.get('sheet_name', 'Sheet')} ]\n"
            + "\n".join(" | ".join(map(str, row)) for row in sheet.get("rows") or [])
            for sheet in document["sheets"]
        )
    return str(document.get("content") or "")


def _consolidate_deterministically(
    extraction: dict[str, Any] | None,
    red_flags: dict[str, Any] | None,
    source: str,
) -> str:
    """Render only validated facts and deterministic findings; this function never calls an LLM."""
    lines = ["# MarketPulse Evidence-Based Financial Snapshot", f"Source: {source}", "", "## Validated metrics"]
    metrics = (extraction or {}).get("metrics") or []
    if metrics:
        for metric in metrics:
            metric = _as_mapping(metric, stage="metric")
            amount = f"{metric.get('value')}"
            if metric.get("currency"):
                amount += f" {metric['currency']}"
            if metric.get("unit"):
                amount += f" {metric['unit']}"
            location = f"{metric.get('source')} page {metric.get('page')}" if metric.get("page") is not None else f"{metric.get('source')} sheet {metric.get('sheet')}"
            lines.append(f"- {metric.get('name')}: {amount}; {metric.get('period')}; {location}.")
    else:
        lines.append("- No metrics passed source validation.")

    lines.extend(["", "## Python-calculated indicators"])
    calculations = (extraction or {}).get("calculations") or []
    if calculations:
        for item in calculations:
            item = _as_mapping(item, stage="calculation")
            lines.append(f"- {item.get('name')}: {item.get('value')} for {item.get('period')}.")
    else:
        lines.append("- No ratios or period changes could be calculated from validated inputs.")

    lines.extend(["", "## Deterministic risk screening"])
    findings = (red_flags or {}).get("findings") or []
    if findings:
        for item in findings:
            item = _as_mapping(item, stage="finding")
            sources = [_as_mapping(ref, stage="finding source") for ref in item.get("sources") or []]
            pages = sorted({str(ref.get("page")) for ref in sources if ref.get("page") is not None})
            location = f" Source pages: {', '.join(pages)}." if pages else ""
            lines.append(f"- {item.get('severity', 'Informational')}: {item.get('title')}. {item.get('explanation', '')}{location}")
    else:
        lines.append("- No rule-based red flags were identified from the validated inputs and supplied document text.")

    missing_count = len((extraction or {}).get("missing_metrics") or [])
    review_count = len((extraction or {}).get("review_metrics") or [])
    failed_count = len((extraction or {}).get("failed_sections") or [])
    lines.extend(["", "## Limitations"])
    if missing_count:
        lines.append(f"- {missing_count} expected metric categories were not present in the source document.")
    lines.append(f"- Metrics requiring review: {review_count}.")
    lines.append(f"- Failed extraction batches: {failed_count}.")
    lines.append("- No overall financial health score is produced.")
    return "\n".join(lines)


def orchestrate_document(
    document: dict[str, Any],
    document_id: str,
    *,
    extraction_client: Any | None = None,
    analysis_client: Any | None = None,
    evaluation_client: Any | None = None,
) -> dict[str, Any]:
    """Run parse reuse → extraction → validation → flags → analysis → evaluation."""
    output: dict[str, Any] = {
        "document_agent": {"status": "success"},
        "extraction_status": "not_run",
        "extraction": None,
        "validated_extraction": None,
        "extraction_error": None,
        "validation_status": "not_run",
        "validation": None,
        "red_flag_status": "not_run",
        "red_flags": None,
        "rag_status": "not_run",
        "rag_error": None,
        "indexed_chunks": 0,
        "retrieved_chunks": 0,
        "analysis_status": "not_run",
        "analysis": None,
        "analysis_error": None,
        "evaluation_status": "not_run",
        "evaluation": None,
        "evaluation_error": None,
    }
    validated_extraction: dict[str, Any] | None = None

    try:
        extraction = extract_financial_data(document, client=extraction_client)
        output["extraction"] = extraction
        output["extraction_status"] = extraction.get("status", "success")
    except Exception as exc:
        logger.error("Extraction Agent failed for %s: %s", document_id, safe_error_summary(exc))
        output["extraction_status"] = "failed"
        output["extraction_error"] = safe_error_summary(exc)
        extraction = None

    if extraction is not None:
        try:
            validation = validate_extraction(extraction, document)
        except Exception as exc:
            logger.error("Validation Agent failed for %s: %s", document_id, type(exc).__name__)
            validation = {
                "status": "failed", "checked_metrics": 0, "validated_metrics": [],
                "rejected_metrics": [], "errors": [{"reason": "Validation stage failed."}],
            }
        output["validation"] = validation
        output["validation_status"] = validation["status"]
        validated_metrics = validation.get("validated_metrics") or []
        validated_names = {item.get("name") for item in validated_metrics}
        validated_extraction = {
            **extraction,
            "status": "partial" if extraction.get("status") == "partial" or validation["status"] != "success" else "success",
            "metrics": validated_metrics,
            "calculations": _calculate([
                Metric.model_validate(item)
                for item in validated_metrics
            ]),
            "missing_metrics": sorted(set(extraction.get("missing_metrics") or []) | {
                item.get("name") for item in extraction.get("metrics") or []
                if item.get("name") not in validated_names
            }),
        }
        output["validated_extraction"] = validated_extraction
        try:
            red_flags = analyze_red_flags(validated_extraction, document)
            output["red_flags"] = red_flags
            output["red_flag_status"] = "success"
        except Exception as exc:
            logger.error("Red Flag Agent failed for %s (%s); traceback frames:\n%s", document_id, type(exc).__name__, _safe_traceback(exc))
            output["red_flag_status"] = "failed"
            output["red_flag_error"] = f"{type(exc).__name__}: red flag stage failed."
            red_flags = None
    else:
        output["validation_status"] = "skipped"
        output["red_flag_status"] = "skipped"
        red_flags = None

    base_text = _document_text(document)
    source_context = base_text[:18000]
    try:
        indexed = index_document(document, document_id)
        output["indexed_chunks"] = indexed["indexed_chunks"]
        retrieved = retrieve_context(
            "Company financial performance, revenue, profit, cash flow, balance sheet, debt and risks",
            document_id,
            10,
        )
        if not retrieved:
            raise ValueError("No relevant chunks were retrieved.")
        output["retrieved_chunks"] = len(retrieved)
        output["rag_status"] = "success"
        source_context = "\n\n".join(
            f"[Source: {item['source']} | {item['section']}]\n{item['text']}"
            for item in retrieved
        )[:18000]
    except Exception as exc:
        logger.warning("RAG indexing/retrieval failed for %s: %s", document_id, type(exc).__name__)
        output["rag_status"] = "failed"
        output["rag_error"] = f"{type(exc).__name__}: RAG stage failed."

    try:
        output["analysis"] = _consolidate_deterministically(
            validated_extraction, red_flags, str(document.get("filename") or document_id)
        )
        output["analysis_status"] = "success"
    except Exception as exc:
        logger.error("Deterministic consolidation failed for %s (%s); traceback frames:\n%s", document_id, type(exc).__name__, _safe_traceback(exc))
        output["analysis_status"] = "failed"
        output["analysis_error"] = f"{type(exc).__name__}: deterministic consolidation failed."
    try:
        evaluation = evaluate_analysis(
            source_context=source_context,
            analysis=output["analysis"] or "",
            extraction_result=extraction,
            red_flag_result=red_flags,
            document=document,
            validation_result=output["validation"],
            extraction_status=output["extraction_status"],
            red_flag_status=output["red_flag_status"],
        )
        output["evaluation"] = evaluation
        output["evaluation_status"] = "success" if evaluation.get("status") == "success" else "failed"
        if output["evaluation_status"] != "success":
            output["evaluation_error"] = "Evaluation returned without a successful execution status."
    except Exception as exc:
        logger.error("Evaluation stage failed for %s: %s", document_id, type(exc).__name__)
        output["evaluation_status"] = "failed"
        output["evaluation_error"] = f"{type(exc).__name__}: deterministic evaluation failed."

    statuses = [
        output["extraction_status"], output["validation_status"],
        output["red_flag_status"], output["rag_status"], output["analysis_status"],
        output["evaluation_status"],
    ]
    output["orchestration_status"] = (
        "success" if all(value == "success" for value in statuses)
        else ("partial" if any(value in ("success", "partial") for value in statuses) else "failed")
    )
    output["consolidated_analysis"] = {
        "analysis": output["analysis"],
        "extraction": output["validated_extraction"],
        "red_flags": red_flags,
        "validation": output["validation"],
    }
    stage_errors = []
    for stage, status_key, error_key in (
        ("extraction", "extraction_status", "extraction_error"),
        ("validation", "validation_status", None),
        ("red_flag", "red_flag_status", "red_flag_error"),
        ("rag", "rag_status", "rag_error"),
        ("analysis", "analysis_status", "analysis_error"),
        ("evaluation", "evaluation_status", "evaluation_error"),
    ):
        if output.get(status_key) == "failed":
            stage_errors.append({"stage": stage, "error": output.get(error_key) if error_key else "Validation stage failed."})
    output["stage_errors"] = stage_errors
    return output
