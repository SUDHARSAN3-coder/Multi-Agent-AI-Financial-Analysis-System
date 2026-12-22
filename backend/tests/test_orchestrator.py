from backend.agents import orchestrator
from backend.agents.extraction_agent import Calculation, Metric


def test_orchestrator_runs_agents_in_order_and_preserves_structured_results(monkeypatch):
    events = []
    extraction = {"status": "success", "metrics": [], "calculations": [], "missing_metrics": []}
    flags = {"status": "success", "findings": [], "data_gaps": []}

    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda document, client=None: events.append("extraction") or extraction)
    monkeypatch.setattr(orchestrator, "validate_extraction", lambda result, document: events.append("validation") or {"status": "success", "checked_metrics": 0, "errors": []})
    monkeypatch.setattr(orchestrator, "analyze_red_flags", lambda result, document: events.append("red_flags") or flags)
    monkeypatch.setattr(orchestrator, "index_document", lambda document, document_id: events.append("index") or {"indexed_chunks": 1})
    monkeypatch.setattr(orchestrator, "retrieve_context", lambda *args: [{"source": "r.pdf", "section": "Page 1", "text": "FY 2025 revenue"}])
    monkeypatch.setattr(orchestrator, "evaluate_analysis", lambda **kwargs: {
        "status": "success", "overall_score": 0, "verdict": "Fail",
    })

    result = orchestrator.orchestrate_document(
        {"filename": "r.pdf", "content": "FY 2025 revenue", "pages": [{"page": 1, "text": "FY 2025 revenue"}]},
        "doc-1",
    )
    assert events == ["extraction", "validation", "red_flags", "index"]
    assert result["orchestration_status"] == "success"
    assert result["red_flags"] == flags
    assert result["consolidated_analysis"]["extraction"] == extraction
    assert result["evaluation_status"] == "success"
    assert result["evaluation"]["verdict"] == "Fail"
    assert "No overall financial health score" in result["analysis"]


def test_orchestrator_keeps_successful_stages_and_reports_agent_failure(monkeypatch):
    extraction = {"status": "success", "metrics": [], "calculations": [], "missing_metrics": []}
    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda *args, **kwargs: extraction)
    monkeypatch.setattr(orchestrator, "validate_extraction", lambda *args: {"status": "success", "checked_metrics": 0, "errors": []})
    monkeypatch.setattr(orchestrator, "analyze_red_flags", lambda *args: {"status": "success", "findings": [], "data_gaps": []})
    monkeypatch.setattr(orchestrator, "index_document", lambda *args: (_ for _ in ()).throw(RuntimeError("Chroma unavailable")))
    monkeypatch.setattr(orchestrator, "evaluate_analysis", lambda **kwargs: {
        "status": "success", "overall_score": 0, "verdict": "Fail",
    })

    result = orchestrator.orchestrate_document({"filename": "r.csv", "content": "plain source"}, "doc-2")
    assert result["extraction_status"] == "success"
    assert result["red_flag_status"] == "success"
    assert result["rag_status"] == "failed"
    assert result["analysis_status"] == "success"
    assert result["evaluation_status"] == "success"
    assert result["orchestration_status"] == "partial"


def test_risk_analysis_and_report_receive_only_validation_passed_metrics(monkeypatch):
    source_doc = {
        "filename": "report.pdf",
        "pages": [{"page": 5, "text": "FY 2025 Revenue INR 100 crore"}],
    }
    raw = {"status": "success", "source": "report.pdf", "metrics": [
        {"name": "revenue", "value": "100", "period": "FY 2025", "currency": "INR", "unit": "crore", "source": "report.pdf", "page": 5, "evidence": "Revenue INR 100 crore"},
        {"name": "total_debt", "value": "55", "period": "FY 2025", "currency": "INR", "unit": "crore", "source": "report.pdf", "page": 6, "evidence": "Total debt INR 55 crore"},
    ], "calculations": [], "missing_metrics": [], "review_metrics": []}
    seen = {}
    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda *args, **kwargs: raw)
    monkeypatch.setattr(orchestrator, "index_document", lambda *args: {"indexed_chunks": 1})
    monkeypatch.setattr(orchestrator, "retrieve_context", lambda *args: [{"source": "report.pdf", "section": "Page 5", "text": source_doc["pages"][0]["text"]}])
    def risk(extraction, document):
        seen["risk_metrics"] = extraction["metrics"]
        return {"status": "success", "findings": [], "data_gaps": []}
    monkeypatch.setattr(orchestrator, "analyze_red_flags", risk)

    result = orchestrator.orchestrate_document(source_doc, "validation-flow-test")
    assert result["validation_status"] == "partial"
    assert result["validation"]["checked_metrics"] == 1
    assert result["validation"]["rejected_metrics"][0]["review_reason"] == "Evidence does not match the cited source location."
    for stage in ("risk_metrics",):
        assert len(seen[stage]) == 1
        assert seen[stage][0]["name"] == "revenue"


def test_deterministic_consolidation_accepts_actual_pydantic_models():
    metric = Metric(name="revenue", value=100, period="FY 2025", currency="INR", unit="crore",
                    source="report.pdf", page=4, reporting_scope="standalone", evidence="Revenue 100")
    calculation = Calculation(name="profit_margin", value=12, period="FY 2025", reporting_scope="standalone",
                              formula="net_profit / revenue * 100", sources=[{"name": "revenue", "page": 4}])
    text = orchestrator._consolidate_deterministically(
        {"metrics": [metric], "calculations": [calculation]},
        {"findings": []}, "report.pdf",
    )
    assert "revenue: 100 INR crore; FY 2025; report.pdf page 4" in text
    assert "profit_margin: 12 for FY 2025" in text


def test_deterministic_consolidation_keeps_supported_dictionary_calculations():
    text = orchestrator._consolidate_deterministically(
        {"calculations": [{"name": "current_ratio", "value": 1.5, "period": "FY 2025"}]},
        None, "report.pdf",
    )
    assert "current_ratio: 1.5 for FY 2025" in text


def test_red_flag_failure_preserves_successful_pipeline_stages(monkeypatch):
    extraction = {"status": "success", "metrics": [], "calculations": [], "missing_metrics": []}
    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda *args, **kwargs: extraction)
    monkeypatch.setattr(orchestrator, "validate_extraction", lambda *args: {
        "status": "success", "checked_metrics": 0, "validated_metrics": [], "errors": [],
    })
    def fail(*_args):
        raise AttributeError("sensitive source text must not appear in logs")
    monkeypatch.setattr(orchestrator, "analyze_red_flags", fail)
    monkeypatch.setattr(orchestrator, "index_document", lambda *args: {"indexed_chunks": 1})
    monkeypatch.setattr(orchestrator, "retrieve_context", lambda *args: [{"source": "r.csv", "section": "row", "text": "Revenue 1"}])
    monkeypatch.setattr(orchestrator, "evaluate_analysis", lambda **kwargs: {"status": "success", "overall_score": 50})

    result = orchestrator.orchestrate_document({"filename": "r.csv", "content": "Revenue 1"}, "red-fail")
    assert result["extraction"] is extraction
    assert result["validation_status"] == "success"
    assert result["red_flag_status"] == "failed"
    assert result["analysis_status"] == "success"
    assert result["orchestration_status"] == "partial"
    assert result["stage_errors"][0]["stage"] == "red_flag"


def test_consolidation_failure_preserves_earlier_results_and_truthful_status(monkeypatch):
    extraction = {"status": "success", "metrics": [], "calculations": [], "missing_metrics": []}
    validation = {"status": "success", "checked_metrics": 0, "validated_metrics": [], "errors": []}
    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda *args, **kwargs: extraction)
    monkeypatch.setattr(orchestrator, "validate_extraction", lambda *args: validation)
    monkeypatch.setattr(orchestrator, "analyze_red_flags", lambda *args: {"status": "success", "findings": []})
    monkeypatch.setattr(orchestrator, "_consolidate_deterministically", lambda *args: (_ for _ in ()).throw(RuntimeError("private source text")))
    monkeypatch.setattr(orchestrator, "index_document", lambda *args: {"indexed_chunks": 1})
    monkeypatch.setattr(orchestrator, "retrieve_context", lambda *args: [{"source": "r.csv", "section": "row", "text": "Revenue 1"}])
    monkeypatch.setattr(orchestrator, "evaluate_analysis", lambda **kwargs: {"status": "success", "overall_score": 40})

    result = orchestrator.orchestrate_document({"filename": "r.csv", "content": "Revenue 1"}, "consolidation-fail")
    assert result["extraction"] is extraction
    assert result["validation"] is validation
    assert result["red_flag_status"] == "success"
    assert result["analysis"] is None
    assert result["analysis_status"] == "failed"
    assert result["orchestration_status"] == "partial"
    assert result["consolidated_analysis"]["extraction"] is not None
    assert result["stage_errors"][0]["stage"] == "analysis"
