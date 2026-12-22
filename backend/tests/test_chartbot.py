from types import SimpleNamespace

from backend.api.routes import ai
from backend.api.routes.ai import ChatRequest


def _response(answer="Grounded answer"):
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=answer))],
        provider="test-provider",
    )


def test_chartbot_before_upload_uses_website_help_mode(monkeypatch):
    captured = {}
    monkeypatch.setattr(ai, "complete", lambda client, operation, **kwargs: captured.update(kwargs) or _response())
    result = ai.chartbot_chat(ChatRequest(question="How do I upload a report?"))
    assert result["source_mode"] == "website_help"
    assert result["execution_id"] is None
    assert "No document execution is selected" in captured["messages"][1]["content"]


def test_chartbot_after_upload_is_scoped_to_selected_execution(monkeypatch):
    captured = {}
    execution = {
        "execution_id": "exec-123",
        "filename": "annual.pdf",
        "orchestration_status": "success",
        "validated_extraction": {"metrics": [{
            "name": "revenue", "value": "125", "currency": "INR", "unit": "crore",
            "period": "FY 2024-25", "reporting_scope": "consolidated",
            "source": "annual.pdf", "page": 12,
        }], "calculations": []},
        "extraction_status": "success",
        "validation_status": "success",
        "red_flag_status": "success",
        "rag_status": "success",
        "analysis_status": "success",
        "evaluation_status": "success",
    }
    monkeypatch.setattr(ai, "get_execution", lambda execution_id: execution if execution_id == "exec-123" else None)
    monkeypatch.setattr(ai, "complete", lambda client, operation, **kwargs: captured.update(kwargs) or _response())
    result = ai.chartbot_chat(ChatRequest(question="What was revenue?", execution_id="exec-123"))
    assert result["source_mode"] == "saved_execution"
    assert result["execution_id"] == "exec-123"
    prompt = captured["messages"][1]["content"]
    assert '"value": "125"' in prompt
    assert '"page": 12' in prompt
    assert "exec-123" in prompt


def test_chartbot_rejects_unknown_execution():
    from fastapi import HTTPException
    import pytest
    from backend.api.routes import ai
    from backend.api.routes.ai import ChatRequest
    pytest.raises(HTTPException, ai.chartbot_chat, ChatRequest(question="Explain this", execution_id="missing"))
