import logging
import traceback
import hashlib

from fastapi import APIRouter, HTTPException

from backend.agents.comparison_agent import _period_key, compare_financial_results, compare_latest_years
from backend.schemas.comparison import ComparisonRequest
from backend.services.comparison_store import get_comparison, list_comparisons, save_comparison
from backend.services.execution_store import list_executions, get_execution


logger = logging.getLogger(__name__)
router = APIRouter(prefix="/comparison", tags=["Financial Comparison"])


def _eligible(result: dict) -> dict | None:
    metrics = (result.get("validated_extraction") or {}).get("metrics")
    if not isinstance(metrics, list) or not metrics:
        return None
    metadata = result.get("document_metadata") or {}
    company = (metadata.get("company_name") or metadata.get("company") or result.get("company_name")
               or result.get("company"))
    periods = {str(item.get("period")) for item in metrics if isinstance(item, dict) and item.get("period")}
    periods = sorted(periods, key=lambda value: (_period_key(value) or (-1, -1), value.casefold()))
    scopes = sorted({str(item.get("reporting_scope")) for item in metrics
                     if isinstance(item, dict) and item.get("reporting_scope") in {"standalone", "consolidated"}})
    return {
        "document_id": result.get("execution_id"),
        "filename": result.get("filename") or "Uploaded document",
        "company_name": str(company).strip() if company else None,
        "company_identity_source": "document_metadata" if company else None,
        "periods": periods,
        "scopes": scopes,
        "metric_count": len(metrics),
        "validation_status": result.get("validation_status") or "unknown",
        "orchestration_status": result.get("orchestration_status") or result.get("status") or "unknown",
    }


@router.get("/documents")
def eligible_documents():
    """List persisted source-validated executions, newest first."""
    documents = []
    for result in list_executions():
        item = _eligible(result)
        if item and item["document_id"]:
            documents.append(item)
    return {"documents": documents, "persistence": "sqlite"}


@router.get("/year-over-year/{execution_id}")
def year_over_year_comparison(execution_id: str):
    execution = get_execution(execution_id)
    if execution is None:
        raise HTTPException(status_code=404, detail="This analysis execution is not available.")
    result = compare_latest_years(execution)
    result["comparison_kind"] = "year_over_year"
    stable_id = hashlib.sha256(f"yoy:{execution_id}".encode("utf-8")).hexdigest()
    result["configuration"] = {"execution_id": execution_id, "method": "deterministic_latest_two_validated_periods"}
    result["comparison_id"] = save_comparison(result, comparison_id=stable_id)
    return result


def _subject(result: dict, company_name: str | None, confirmed: bool) -> dict:
    stored_company = (_eligible(result) or {}).get("company_name")
    selected_company = (company_name or stored_company or "").strip()
    metadata_matches = bool(stored_company and selected_company.casefold() == stored_company.casefold())
    identity_source = "document_metadata" if metadata_matches else "user_attestation" if confirmed and selected_company else "unknown"
    # A reviewer must be able to correct an incorrect company name detected from
    # metadata. Explicit confirmation applies to the corrected value as well.
    identity_confirmed = metadata_matches or bool(confirmed and selected_company)
    return {
        "execution_id": result.get("execution_id"),
        "label": result.get("filename") or "Uploaded document",
        "identity": {"company_name": selected_company, "human_confirmed": identity_confirmed, "source": identity_source},
        "result": {"validated_extraction": result.get("validated_extraction") or {}},
    }


@router.post("/compare")
def compare_documents(payload: ComparisonRequest):
    left_result = get_execution(payload.left_document_id)
    if left_result is None:
        raise HTTPException(status_code=404, detail="The first document result is not available in this backend process.")
    right_result = None
    if payload.right_document_id:
        right_result = get_execution(payload.right_document_id)
        if right_result is None:
            raise HTTPException(status_code=404, detail="The second document result is not available in this backend process.")

    left_name = payload.left_company_name or ( _eligible(left_result) or {}).get("company_name")
    right_name = payload.right_company_name or ((_eligible(right_result) or {}).get("company_name") if right_result else left_name)
    request = {
        "mode": payload.mode,
        "left": _subject(left_result, left_name, payload.confirm_company_identity or bool(((_eligible(left_result) or {}).get("company_name")))),
        "right": _subject(right_result, right_name, payload.confirm_company_identity or bool(((_eligible(right_result) or {}).get("company_name")))) if right_result else None,
        "period": payload.period,
        "previous_period": payload.previous_period,
        "current_period": payload.current_period,
        "scope": payload.scope,
    }
    try:
        result = compare_financial_results(request)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        frames = "".join(traceback.format_tb(exc.__traceback__))[-3000:]
        logger.error("Comparison failed (%s); traceback frames:\n%s", type(exc).__name__, frames)
        raise HTTPException(status_code=500, detail="Comparison failed. See backend logs for the diagnostic.") from exc
    comparison_id = save_comparison({
        **result,
        "comparison_kind": "peer",
        "comparison_id": None,
        "document_ids": [payload.left_document_id] + ([payload.right_document_id] if payload.right_document_id else []),
        "configuration": payload.model_dump(mode="json"),
    })
    result["comparison_id"] = comparison_id
    return result


@router.get("/results/{comparison_id}")
def comparison_result(comparison_id: str):
    result = get_comparison(comparison_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Comparison result is not available.")
    return result


@router.get("/results")
def comparison_history(kind: str | None = None, limit: int = 50):
    if kind not in {None, "peer", "year_over_year"}:
        raise HTTPException(status_code=400, detail="Comparison kind must be peer or year_over_year.")
    return {"comparisons": list_comparisons(comparison_kind=kind, limit=limit), "persistence": "sqlite"}


@router.get("/results/{comparison_id}/evidence")
def comparison_evidence(comparison_id: str):
    result = get_comparison(comparison_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Comparison result is not available.")
    return {
        "comparison_id": comparison_id,
        "evidence": [
            {"metric": row["metric"], "status": row["status"], "left": row["left"], "right": row["right"]}
            for row in result.get("comparisons", [])
        ],
    }
