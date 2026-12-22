from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.agents import research_agent


def _response(answer: str = "Revenue increased [S1].", finish_reason: str = "stop"):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=answer),
                finish_reason=finish_reason,
            )
        ],
        provider="test-provider",
    )


def _decode_evidence(messages):
    content = messages[1]["content"]
    marker = "following evidence package. The IDs are listed in retrieved_source_passages. "
    # Prompt text may wrap the marker differently; evidence JSON begins at its final newline.
    return json.loads(content.split("Do not infer facts beyond this package:\n", 1)[1])


def _run(monkeypatch, response, rag=None):
    monkeypatch.setattr(research_agent, "_budgets", lambda: (8000, 6000, 1200, 30))
    monkeypatch.setattr(research_agent, "complete", lambda *_a, **_k: response)
    return research_agent.run_automatic_research(
        execution_id="test-doc",
        filename="report.pdf",
        validated_extraction={"revenue": 100},
        validation={},
        red_flags={},
        comparison={},
        rag_context=rag if rag is not None else [
            {"source": "report.pdf", "section": "Revenue", "page": 4, "text": "Revenue was 100."}
        ],
    )


def test_research_request_stays_inside_safe_budget_and_reports_trimmed_evidence(monkeypatch):
    monkeypatch.setattr(research_agent, "_budgets", lambda: (8000, 6000, 1200, 30))
    captured = {}

    def fake_complete(_client, operation, **kwargs):
        captured.update(operation=operation, **kwargs)
        return _response()

    monkeypatch.setattr(research_agent, "complete", fake_complete)
    rag = [
        {"source": "annual-report.pdf", "section": f"Section {i}", "page": i, "text": (f"Evidence {i}. " * 500)}
        for i in range(1, 31)
    ]
    metrics = {"revenue": {"FY2025": 1250, "unit": "INR crore"}}
    flags = {"high": [{"name": "Rising debt", "severity": "high"}]}

    result = research_agent.run_automatic_research(
        execution_id="doc-1",
        filename="annual-report.pdf",
        validated_extraction=metrics,
        validation={"status": "validated"},
        red_flags=flags,
        comparison={"status": "not_available"},
        rag_context=rag,
    )

    assert result["status"] == "success"
    assert captured["operation"] == "research"
    estimate = research_agent.estimate_input_tokens(captured["messages"])
    assert estimate + captured["max_completion_tokens"] <= 6000
    evidence = _decode_evidence(captured["messages"])
    assert evidence["validated_financial_metrics"] == metrics
    assert evidence["red_flag_results"] == flags
    assert result["evidence_summary"]["included_chunks"] < len(rag)
    assert result["evidence_warnings"]
    assert result["citations"][0]["id"] == "S1"
    assert result["citations"][0]["page"] == 1


def test_core_evidence_is_not_silently_discarded_when_it_cannot_fit(monkeypatch):
    monkeypatch.setattr(research_agent, "_budgets", lambda: (2000, 1200, 500, 30))
    called = False

    def fake_complete(*_args, **_kwargs):
        nonlocal called
        called = True
        return _response()

    monkeypatch.setattr(research_agent, "complete", fake_complete)
    result = research_agent.run_automatic_research(
        execution_id="doc-2",
        filename="large.pdf",
        validated_extraction={"metrics": "x" * 10000},
        validation={},
        red_flags={},
        comparison={},
        rag_context=[],
    )

    assert result["status"] == "failed"
    assert "Core structured evidence exceeds" in result["error"]
    assert called is False


def test_only_valid_citations_for_included_passages_are_returned(monkeypatch):
    result = _run(monkeypatch, _response("Claim [S1], unrelated [S99]."))
    assert result["status"] == "success"
    assert [item["id"] for item in result["citations"]] == ["S1"]
    assert any("S99" in warning for warning in result["evidence_warnings"])


def test_missing_citations_mark_answer_incomplete(monkeypatch):
    result = _run(monkeypatch, _response("Revenue increased substantially."))
    assert result["status"] == "incomplete"
    assert result["citations"] == []
    assert any("did not cite" in warning for warning in result["evidence_warnings"])


def test_length_finish_reason_marks_answer_incomplete(monkeypatch):
    result = _run(monkeypatch, _response("Revenue increased [S1]. The outlook", "length"))
    assert result["status"] == "incomplete"
    assert result["finish_reason"] == "length"
    assert result["citations"][0]["id"] == "S1"
    assert any("completion-token limit" in warning for warning in result["evidence_warnings"])


def test_no_retrieved_passages_does_not_require_passage_citation(monkeypatch):
    result = _run(monkeypatch, _response("The supplied structured evidence contains no revenue metrics."), rag=[])
    assert result["status"] == "success"
    assert result["citations"] == []
