from fastapi import APIRouter

from backend.services.usage_monitor import get_provider_usage, get_usage
from backend.services.ai_router import provider_configuration
from backend.services.ai_request_queue import list_request_states

router = APIRouter(tags=["Health"])

@router.get("/health")
def health_check():
    return {
        "status": "ok",
        "message": "MarketPulse API is running"
    }


@router.get("/usage")
def usage_stats():
    """Return usage counters, provider status, and safe configuration metadata."""
    return {**get_usage(), "providers": get_provider_usage(),
            "provider_configuration": provider_configuration()}


@router.get("/ai/queue")
def ai_queue_status():
    return {"requests": list_request_states()}
