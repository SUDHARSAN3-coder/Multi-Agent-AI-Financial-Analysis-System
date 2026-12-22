from __future__ import annotations
from fastapi import APIRouter, HTTPException
from backend.services.execution_store import get_execution, list_executions
from backend.services.ai_router import provider_configuration
from backend.services.ai_request_queue import list_request_states

router = APIRouter(prefix="/agents", tags=["Agent Status"])
AGENT_FIELDS = {
    "document_intelligence": ("document_status", "document_intelligence"),
    "extraction": ("extraction_status", "extraction"),
    "validation": ("validation_status", "validation"),
    "evaluation": ("evaluation_status", "evaluation"),
    "red_flag": ("red_flag_status", "red_flags"),
    "comparison": ("comparison_status", "comparison"),
    "research": ("research_status", "research"),
    "report": ("report_status", "report"),
}

@router.get("/status")
def agent_system_status():
    executions = list_executions()
    latest = executions[0] if executions else {}
    statuses = {}
    for name, (status_key, result_key) in AGENT_FIELDS.items():
        value = latest.get(status_key)
        if value is None and latest.get(result_key) is not None: value = "result_present"
        statuses[name] = value or "idle_or_not_run"
    return {"agents": statuses, "latest_execution_id": latest.get("execution_id"),
            "providers": provider_configuration(), "queue": list_request_states()}

@router.get("/status/{execution_id}")
def execution_agent_status(execution_id: str):
    execution = get_execution(execution_id)
    if execution is None: raise HTTPException(status_code=404, detail="Execution was not found.")
    statuses = {}
    for name, (status_key, result_key) in AGENT_FIELDS.items():
        value = execution.get(status_key)
        if value is None and execution.get(result_key) is not None: value = "result_present"
        statuses[name] = value or "not_run"
    return {"execution_id": execution_id, "orchestration_status": execution.get("orchestration_status"),
            "agents": statuses}
