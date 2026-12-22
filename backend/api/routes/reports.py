from __future__ import annotations
import logging
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field
from backend.services.execution_store import get_execution, list_executions
from backend.services.report_export import render_pdf, agent_payload

router = APIRouter(prefix="/reports", tags=["Research Reports"])
logger = logging.getLogger(__name__)

class ReportRequest(BaseModel):
    execution_id: str = Field(min_length=1, max_length=128)
    sections: list[str] = Field(default_factory=lambda: ["extraction", "validation", "red_flags", "evaluation"], max_length=10)

@router.get("")
def report_history(limit: int = 50):
    limit = max(1, min(limit, 200))
    reports = [{"execution_id": x.get("execution_id"), "filename": x.get("filename"),
                "upload_timestamp": x.get("upload_timestamp"),
                "status": x.get("orchestration_status") or x.get("status")}
               for x in list_executions()[:limit]]
    return {"reports": reports, "count": len(reports)}

@router.get("/{execution_id}")
def get_report(execution_id: str):
    execution = get_execution(execution_id)
    if execution is None: raise HTTPException(status_code=404, detail="Report execution was not found.")
    sections = {}
    for name in ("extraction", "validation", "red_flags", "evaluation"):
        try: sections[name] = agent_payload(execution, name)
        except (ValueError, KeyError): sections[name] = None
    return {"execution_id": execution_id, "filename": execution.get("filename"),
            "orchestration_status": execution.get("orchestration_status"), "sections": sections}

@router.post("/generate")
def generate_report(request: ReportRequest):
    execution = get_execution(request.execution_id)
    if execution is None: raise HTTPException(status_code=404, detail="Report execution was not found.")
    allowed = {"extraction", "validation", "red_flags", "evaluation", "analysis"}
    invalid = sorted(set(request.sections) - allowed)
    if invalid: raise HTTPException(status_code=422, detail=f"Unsupported report sections: {', '.join(invalid)}")
    sections = {}
    for name in request.sections:
        if name == "analysis": sections[name] = {"content": execution.get("analysis") or "No narrative analysis is stored."}
        else:
            try: sections[name] = agent_payload(execution, name)
            except (ValueError, KeyError): sections[name] = None
    return {"status": "success", "execution_id": request.execution_id,
            "filename": execution.get("filename"), "sections": sections,
            "note": "This assembles stored agent results; it does not invent missing sections."}

@router.get("/{execution_id}/pdf")
def export_report_pdf(execution_id: str):
    execution = get_execution(execution_id)
    if execution is None: raise HTTPException(status_code=404, detail="Report execution was not found.")
    try: content = render_pdf(execution, "extraction")
    except Exception as exc:
        logger.error("PDF export failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=500, detail="PDF export failed. Check backend logs.") from None
    return Response(content=content, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="marketpulse-{execution_id[:12]}-report.pdf"'})
