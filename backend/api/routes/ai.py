
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
import json
import logging

from backend.services.groq_service import analyze_with_groq
from backend.services.ai_router import complete, AIRoutingError
from backend.services.execution_store import get_execution

router = APIRouter(prefix="/ai", tags=["AI Analysis"])
logger = logging.getLogger(__name__)

class AnalysisRequest(BaseModel):
    text: str = Field(min_length=10, max_length=20000)

@router.post("/analyze")
def analyze_document(request: AnalysisRequest):
    try:
        result = analyze_with_groq(request.text)
        return {
            "status": "success",
            "analysis": result
        }
    except ValueError as exc:
        logger.warning("AI analysis input/configuration error (%s)", type(exc).__name__)
        raise HTTPException(status_code=503, detail="AI analysis is unavailable. Check provider configuration and request input.") from None
    except Exception as exc:
        logger.error("AI analysis failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=502, detail="AI analysis failed across the configured provider route.") from None


class ChatRequest(BaseModel):
    question: str = Field(min_length=2, max_length=4000)
    execution_id: str | None = Field(default=None, max_length=128)


@router.post("/chat")
def chartbot_chat(request: ChatRequest):
    """Website help before upload; strict single-execution answers after upload."""
    question = request.question.strip()
    if request.execution_id:
        execution = get_execution(request.execution_id)
        if execution is None:
            raise HTTPException(status_code=404, detail="The selected analysis was not found.")
        extraction = execution.get("validated_extraction") or {}
        evidence = {
            "document": {
                "execution_id": execution.get("execution_id"),
                "filename": execution.get("filename"),
                "upload_timestamp": execution.get("upload_timestamp"),
                "orchestration_status": execution.get("orchestration_status"),
            },
            "agent_statuses": {
                key: execution.get(key) for key in (
                    "extraction_status", "validation_status", "red_flag_status",
                    "rag_status", "analysis_status", "evaluation_status",
                )
            },
            "validated_metrics": (extraction.get("metrics") or [])[:200],
            "calculations": (extraction.get("calculations") or [])[:200],
            "missing_metrics": (extraction.get("missing_metrics") or [])[:100],
            "failed_sections": (extraction.get("failed_sections") or [])[:50],
            "validation": {
                "status": (execution.get("validation") or {}).get("status"),
                "checked_metrics": (execution.get("validation") or {}).get("checked_metrics"),
                "rejected_metrics": ((execution.get("validation") or {}).get("rejected_metrics") or [])[:100],
                "review_required_metrics": ((execution.get("validation") or {}).get("review_required_metrics") or [])[:100],
                "errors": ((execution.get("validation") or {}).get("errors") or [])[:50],
            },
            "red_flags": {
                "findings": ((execution.get("red_flags") or {}).get("findings") or [])[:100],
                "review_required": ((execution.get("red_flags") or {}).get("review_required") or [])[:50],
            },
            "evaluation": execution.get("evaluation") or {},
            "analysis": str(execution.get("analysis") or "")[:12000],
        }
        system_prompt = (
            "You are MarketPulse ChartBot. Answer only from the supplied saved execution JSON. "
            "Use validated_metrics and calculations for numerical answers. Never invent figures. "
            "If data is absent, say it is not present in this analysis. Distinguish source-reported values "
            "from Python-calculated values. Include filename, reporting period, scope, and source page/sheet "
            "when available. Never claim an agent succeeded if its status is not success. Only the selected "
            "execution is an allowed source. This is financial information, not investment advice."
        )
        context = json.dumps(evidence, ensure_ascii=False, default=str)
        source_mode = "saved_execution"
    else:
        system_prompt = (
            "You are MarketPulse ChartBot, the help assistant for the MarketPulse website. Explain site "
            "navigation, supported PDF/XLSX/CSV uploads, sessions, agent workflow, financial analysis, "
            "annual comparison, and report viewing/downloads. Before upload, no company-specific analysis "
            "is available. Do not claim to access external webpages or invent unsupported features. "
            "The application uses SQLite persistence and its configured AI provider route."
        )
        context = "No document execution is selected. Answer as website help only."
        source_mode = "website_help"
    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": f"{context}\n\nUser question: {question}"},
    ]
    try:
        response = complete(None, "analysis", messages=messages, temperature=0.2, max_completion_tokens=1200)
        choices = getattr(response, "choices", []) or []
        answer = getattr(getattr(choices[0], "message", None), "content", None) if choices else None
        if not answer:
            raise AIRoutingError("The AI provider returned an empty answer.")
        return {"status": "success", "answer": str(answer), "execution_id": request.execution_id,
                "source_mode": source_mode, "provider": getattr(response, "provider", "configured_route")}
    except AIRoutingError:
        logger.warning("ChartBot provider route unavailable.")
        raise HTTPException(status_code=503, detail="ChartBot is temporarily unavailable. Check provider configuration or quota.") from None
    except Exception as exc:
        logger.error("ChartBot request failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=502, detail="ChartBot could not complete this request.") from None
