from io import BytesIO
from types import SimpleNamespace

import pytest
from fastapi.encoders import jsonable_encoder

from backend.agents import evaluation_agent, orchestrator
from backend.main import app


VALID_EVALUATION = {
    "status": "success", "score_type": "technical_evaluation_quality",
    "overall_score": 100,
    "category_scores": {"extraction_completeness": 100, "source_evidence": 100,
                         "data_validity": 100, "reporting_scope": 100,
                         "validation_quality": 100, "risk_coverage": 100},
    "weights": evaluation_agent.WEIGHTS,
    "formula": "Overall = sum(category score × category weight) / 100; rounded to nearest integer.",
    "verdict": "Pass", "failed_checks": [], "warnings": [], "deductions": [],
    "counts": {"expected_metric_categories": 1, "successfully_extracted_categories": 1,
               "missing_metric_categories": 0, "failed_extraction_batches": 0,
               "accepted_metrics": 1, "rejected_metrics": 0,
               "review_required_metrics": 0, "risk_findings": 0,
               "supported_risk_findings": 0},
    "missing_metrics": [], "failed_sections": [], "scope_checks": [], "issues": [],
    "recommendations": [],
    "disclaimer": "Technical evidence-quality score only; not an investment recommendation, financial-health score, or audit opinion.",
}


def test_execution_result_endpoints_are_registered():
    paths = app.openapi()["paths"]
    assert "/api/documents/latest/results" in paths
    assert "/api/documents/{document_id}/results" in paths
    assert "/api/usage" in paths
    assert paths["/api/documents/latest/results"]["get"]["responses"]["200"]


def _evaluation_inputs():
    filename = "annual.pdf"
    page_text = "STANDALONE FINANCIAL STATEMENTS\n(INR in crore)\nFY 2024\nRevenue 100\nNet profit 10"
    metrics = [
        {"name": "revenue", "value": "100", "period": "FY 2024", "currency": "INR",
         "unit": "crore", "source": filename, "page": 1, "sheet": None, "evidence": "Revenue 100"},
        {"name": "net_profit", "value": "10", "period": "FY 2024", "currency": "INR",
         "unit": "crore", "source": filename, "page": 1, "sheet": None, "evidence": "Net profit 10"},
    ]
    document = {"filename": filename, "pages": [{"page": 1, "text": page_text}]}
    extraction = {"status": "success", "source": filename, "metrics": metrics,
                  "missing_metrics": [], "failed_sections": [], "review_metrics": []}
    validation = {"status": "success", "validated_metrics": metrics, "rejected_metrics": []}
    return document, extraction, validation


def test_deterministic_evaluation_passes_complete_valid_extraction():
    document, extraction, validation = _evaluation_inputs()
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation,
                                                red_flag_result={"findings": []})
    assert result["overall_score"] == 100
    assert result["verdict"] == "Pass"
    assert result["category_scores"] == {key: 100 for key in evaluation_agent.WEIGHTS}
    assert result["score_type"] == "technical_evaluation_quality"


def test_partial_extraction_scores_missing_metrics_and_failed_batches_separately():
    document, extraction, validation = _evaluation_inputs()
    extraction.update(status="partial", missing_metrics=["total_debt"],
                      failed_sections=[{"page": 3, "error": "HTTP 429"}])
    validation["status"] = "partial"
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["verdict"] == "Partial Pass"
    assert result["counts"]["missing_metric_categories"] == 1
    assert result["counts"]["failed_extraction_batches"] == 1
    assert any("failed" in item for item in result["failed_checks"])


def test_missing_source_evidence_fails_faithfulness_checks():
    document, extraction, validation = _evaluation_inputs()
    extraction["metrics"][0]["evidence"] = "Revenue 999"
    validation["validated_metrics"] = extraction["metrics"]
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["category_scores"]["source_evidence"] < 100
    assert any("evidence" in item for item in result["failed_checks"])
    assert result["verdict"] != "Pass"


def test_invalid_financial_period_is_deducted():
    document, extraction, validation = _evaluation_inputs()
    extraction["metrics"][0]["period"] = "FY 2021"
    validation["validated_metrics"] = extraction["metrics"]
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["category_scores"]["data_validity"] < 100
    assert any("invalid reporting period" in item for item in result["failed_checks"])


def test_standalone_consolidated_scope_is_checked_against_cited_page():
    document, extraction, validation = _evaluation_inputs()
    extraction["metrics"][0]["reporting_scope"] = "consolidated"
    validation["validated_metrics"] = extraction["metrics"]
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["category_scores"]["reporting_scope"] == 50
    assert any("conflicts with their cited statement page" in item for item in result["failed_checks"])
    assert result["scope_checks"][0]["scope"] == "standalone"


def test_same_metric_period_remains_separate_across_statement_scopes():
    document, extraction, validation = _evaluation_inputs()
    document["pages"].append({"page": 2, "text": "CONSOLIDATED FINANCIAL STATEMENTS\n(INR in crore)\nFY 2024\nRevenue 120"})
    consolidated = dict(extraction["metrics"][0], value="120", source="annual.pdf", page=2,
                        reporting_scope="consolidated", evidence="Revenue 120")
    standalone = dict(extraction["metrics"][0], reporting_scope="standalone")
    extraction["metrics"] = [standalone, consolidated]
    validation.update(status="success", validated_metrics=[standalone, consolidated], rejected_metrics=[])
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["category_scores"]["reporting_scope"] == 100
    assert [item["scope"] for item in result["scope_checks"]] == ["standalone", "consolidated"]
    assert result["verdict"] == "Pass"


def test_unsupported_risk_evidence_or_severity_lowers_risk_coverage():
    document, extraction, validation = _evaluation_inputs()
    flags = {"status": "success", "findings": [{
        "title": "Unsupported risk", "severity": "extreme",
        "sources": [{"source": "annual.pdf", "page": 1, "evidence": "not in document"}],
    }]}
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation, red_flag_result=flags)
    assert result["category_scores"]["risk_coverage"] == 0
    assert any("risk finding" in item for item in result["failed_checks"])


def test_supported_risk_uses_rule_consistent_severity_and_source():
    document, extraction, validation = _evaluation_inputs()
    flags = {"status": "success", "findings": [{
        "code": "declining_revenue", "title": "Declining revenue", "severity": "Medium",
        "explanation": "Revenue changed by -7.0% for FY 2024.",
        "sources": [{"source": "annual.pdf", "page": 1, "evidence": "Revenue 100"}],
    }]}
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation, red_flag_result=flags)
    assert result["category_scores"]["risk_coverage"] == 100
    assert result["counts"]["supported_risk_findings"] == 1


def test_margin_risk_severity_uses_percentage_points_not_year_digits():
    finding = {"code": "falling_profit_margin", "severity": "Medium",
               "explanation": "Profit margin fell from 12.0% (FY 2023) to 6.0% (FY 2024)."}
    assert evaluation_agent._severity_matches_rule(finding) is True
    finding["severity"] = "High"
    assert evaluation_agent._severity_matches_rule(finding) is False


def test_http_429_does_not_block_evaluation_of_valid_local_metrics():
    document, extraction, validation = _evaluation_inputs()

    class NeverCallProvider:
        def __getattr__(self, name):
            raise AssertionError("deterministic evaluation attempted a provider call")

    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation, client=NeverCallProvider())
    assert result["counts"]["accepted_metrics"] == 2
    assert result["verdict"] == "Pass"


def test_failed_validation_checks_prevent_full_score():
    document, extraction, validation = _evaluation_inputs()
    validation.update(status="failed", validated_metrics=[],
                      rejected_metrics=[{"metric": extraction["metrics"][0], "review_reason": "bad evidence"}])
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    assert result["category_scores"]["validation_quality"] == 0
    assert result["verdict"] == "Fail"


def test_invalid_metric_concept_is_removed_from_accepted_and_counts_reconcile():
    document, extraction, validation = _evaluation_inputs()
    bad = dict(extraction["metrics"][0], name="expenses", evidence="Accrued expenses 100")
    extraction.update(metrics=[bad], missing_metrics=["total_debt"], review_metrics=[])
    validation.update(status="success", validated_metrics=[bad], rejected_metrics=[])
    result = evaluation_agent.evaluate_analysis(document=document, extraction_result=extraction,
                                                validation_result=validation)
    counts = result["counts"]
    assert counts["accepted_metrics"] == 0
    assert counts["review_required_metrics"] == 1
    assert counts["rejected_metrics"] == 0
    assert counts["missing_metric_categories"] == 1
    assert result["metric_checks"][0]["evidence_supports_concept"] is False
    assert result["category_scores"]["data_validity"] == 0
    assert result["verdict"] != "Pass"


def _run_immediate(coroutine):
    """Drive an async route whose test doubles resolve every await immediately."""
    try:
        coroutine.send(None)
    except StopIteration as result:
        return result.value
    raise AssertionError("test route unexpectedly required an event loop or external I/O")


def test_live_upload_route_runs_deterministic_evaluation_without_groq(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "upload_evaluation"
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))
    monkeypatch.setattr(document_routes, "get_execution_by_content_hash", lambda _hash: None)
    monkeypatch.setattr(document_routes, "save_execution", lambda *args, **kwargs: None)
    monkeypatch.setattr(document_routes, "record_processing_duration", lambda *args: None)
    monkeypatch.setattr(document_routes, "run_in_threadpool", lambda function, *args: _ImmediateAwaitable(function(*args)))

    source = "STANDALONE FINANCIAL STATEMENTS\n(INR in crore)\nFY 2024\nRevenue INR 100 crore"
    def parse(_path):
        return {"filename": "upload.csv", "file_type": "csv", "character_count": len(source),
                "content": source, "pages": [{"page": 1, "text": source}], "sheets": []}

    metric = {"name": "revenue", "value": "100", "period": "FY 2024", "currency": "INR",
              "unit": "crore", "source": "upload.csv", "page": 1, "sheet": None,
              "evidence": "Revenue INR 100 crore"}
    extraction = {"status": "success", "source": "upload.csv", "metrics": [metric],
                  "calculations": [], "missing_metrics": [], "failed_sections": [], "review_metrics": []}
    monkeypatch.setattr(document_routes.document_agent, "extract_document", parse)
    monkeypatch.setattr(orchestrator, "extract_financial_data", lambda *_args, **_kwargs: extraction)
    monkeypatch.setattr(orchestrator, "validate_extraction", lambda *_args: {
        "status": "success", "checked_metrics": 1, "validated_metrics": [metric],
        "rejected_metrics": [], "errors": [],
    })
    monkeypatch.setattr(orchestrator, "analyze_red_flags", lambda *_args: {
        "status": "success", "findings": [], "data_gaps": [],
    })
    monkeypatch.setattr(orchestrator, "index_document", lambda *_args: {"indexed_chunks": 1})
    monkeypatch.setattr(orchestrator, "retrieve_context", lambda *_args: [
        {"source": "upload.csv", "section": "Page 1", "text": source},
    ])

    class ImmediateUpload:
        filename = "upload.csv"
        def __init__(self):
            self.file = BytesIO(b"revenue,100")
        async def read(self, size):
            return self.file.read(size)
        async def close(self):
            self.file.close()

    result = _run_immediate(document_routes.upload_document(ImmediateUpload()))
    assert result["evaluation_status"] == "success"
    assert result["evaluation"]["verdict"] == "Pass", result["evaluation"]
    assert result["evaluation"]["counts"]["accepted_metrics"] == 1
    assert result["evaluation"]["score_type"] == "technical_evaluation_quality"


def test_upload_api_returns_structured_failed_status_when_orchestrator_raises(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "orchestration_failure_uploads"
    saved = []
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))
    monkeypatch.setattr(document_routes, "get_execution_by_content_hash", lambda _hash: None)
    monkeypatch.setattr(document_routes, "save_execution", lambda *args, **kwargs: saved.append((args, kwargs)))
    monkeypatch.setattr(document_routes, "record_processing_duration", lambda *args: None)
    monkeypatch.setattr(document_routes, "get_usage", lambda *_args: {})
    source = "FY 2025 Revenue 100"
    monkeypatch.setattr(document_routes.document_agent, "extract_document", lambda _path: {
        "filename": "upload.csv", "file_type": "csv", "character_count": len(source),
        "content": source, "pages": [], "sheets": [],
    })
    monkeypatch.setattr(document_routes, "orchestrate_document", lambda *_args: (_ for _ in ()).throw(RuntimeError("private source content")))
    monkeypatch.setattr(document_routes, "run_in_threadpool", lambda function, *args: _ImmediateAwaitable(function(*args)))

    class ImmediateUpload:
        filename = "upload.csv"
        def __init__(self):
            self.file = BytesIO(b"Revenue,100")
        async def read(self, size):
            return self.file.read(size)
        async def close(self):
            self.file.close()

    result = _run_immediate(document_routes.upload_document(ImmediateUpload()))
    assert result["status"] == "failed"
    assert result["orchestration_status"] == "failed"
    assert result["extraction_status"] == "failed"
    assert result["analysis_status"] == "failed"
    assert result["pages"] == []
    assert "private source content" not in str(result)
    assert saved and saved[0][0][1]["status"] == "failed"
    assert saved[0][1]["content_hash"] is None


class _ImmediateAwaitable:
    def __init__(self, value):
        self.value = value
    def __await__(self):
        if False:
            yield None
        return self.value


def test_upload_api_results_are_document_scoped_and_keep_evaluation_failure(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "safe_uploads"
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))
    def fake_parse(path):
        from pathlib import Path
        content = Path(path).read_text(encoding="utf-8")
        return {"filename": "temporary.csv", "file_type": "csv", "character_count": len(content),
                "content": content, "rows": [[content]]}

    def fake_orchestrator(extracted, document_id):
        label = "company-a.csv" if "company-a.csv" in extracted["content"] else "company-b.csv"
        result = {
            "document_agent": {"status": "success"},
            "extraction_status": "success",
            "extraction": {"status": "success", "source": label, "metrics": [], "calculations": [], "missing_metrics": []},
            "extraction_error": None,
            "validation_status": "success",
            "validation": {"status": "success", "checked_metrics": 0, "errors": []},
            "red_flag_status": "success",
            "red_flags": {"status": "success", "findings": [], "data_gaps": []},
            "rag_status": "success",
            "rag_error": None,
            "indexed_chunks": 1,
            "retrieved_chunks": 1,
            "analysis_status": "success",
            "analysis": f"Analysis based on source {label}",
            "analysis_error": None,
            "evaluation_status": "success" if label == "company-a.csv" else "failed",
            "evaluation": VALID_EVALUATION if label == "company-a.csv" else None,
            "evaluation_error": None if label == "company-a.csv" else "TimeoutError: evaluation service timeout",
            "orchestration_status": "success" if label == "company-a.csv" else "partial",
            "consolidated_analysis": {"analysis": f"Analysis based on source {label}"},
        }
        return result

    async def inline_threadpool(function, *args):
        return function(*args)

    monkeypatch.setattr(document_routes.document_agent, "extract_document", fake_parse)
    monkeypatch.setattr(document_routes, "orchestrate_document", fake_orchestrator)
    monkeypatch.setattr(document_routes, "run_in_threadpool", inline_threadpool)

    responses = []
    for filename in ("company-a.csv", "company-b.csv"):
        class ImmediateUpload:
            def __init__(self, name):
                self.filename = name
                self.file = BytesIO(name.encode())

            async def read(self, size):
                return self.file.read(size)

            async def close(self):
                self.file.close()

        uploaded = ImmediateUpload(filename)
        data = _run_immediate(document_routes.upload_document(uploaded))
        responses.append(data)
        assert data["status"] == ("success" if filename == "company-a.csv" else "partial")
        assert data["extraction_status"] == "success"
        assert data["analysis_status"] == "success"
        if filename == "company-a.csv":
            assert data["evaluation_status"] == "success"
            assert data["evaluation"]["overall_score"] == VALID_EVALUATION["overall_score"]
            assert data["evaluation_error"] is None
        else:
            assert data["evaluation_status"] == "failed"
            assert "TimeoutError" in data["evaluation_error"]
            assert data["evaluation"] is None
        assert jsonable_encoder(data)["filename"] == filename

    first, second = responses
    assert first["execution_id"] != second["execution_id"]
    latest = document_routes.latest_document_execution()
    first_result = document_routes.document_execution(first["execution_id"])
    assert latest["filename"] == "company-b.csv"
    assert "company-b.csv" in latest["analysis"]
    assert first_result["filename"] == "company-a.csv"
    assert "company-a.csv" in first_result["analysis"]


def test_identical_upload_reuses_prior_execution_without_duplicate_file(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "safe_uploads"
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))
    saved_by_hash = {}
    parse_calls = []
    orchestrator_calls = []

    def fake_parse(path):
        parse_calls.append(path)
        from pathlib import Path
        content = Path(path).read_text(encoding="utf-8")
        return {"filename": "temporary.csv", "file_type": "csv", "character_count": len(content),
                "content": content, "rows": [[content]]}

    def fake_orchestrator(extracted, document_id):
        orchestrator_calls.append(document_id)
        return {
            "extraction_status": "success", "extraction": {"status": "success", "metrics": []},
            "validation_status": "success", "red_flag_status": "success",
            "analysis_status": "success", "analysis": "Source-backed analysis",
            "evaluation_status": "success", "evaluation": VALID_EVALUATION,
            "rag_status": "success", "orchestration_status": "success",
        }

    def fake_get_by_hash(content_hash):
        return saved_by_hash.get(content_hash)

    def fake_save(execution_id, result, content_hash=None):
        if content_hash:
            saved_by_hash[content_hash] = result

    async def inline_threadpool(function, *args):
        return function(*args)

    monkeypatch.setattr(document_routes.document_agent, "extract_document", fake_parse)
    monkeypatch.setattr(document_routes, "orchestrate_document", fake_orchestrator)
    monkeypatch.setattr(document_routes, "get_execution_by_content_hash", fake_get_by_hash)
    monkeypatch.setattr(document_routes, "save_execution", fake_save)
    monkeypatch.setattr(document_routes, "run_in_threadpool", inline_threadpool)

    class ImmediateUpload:
        def __init__(self, name, content):
            self.filename = name
            self.file = BytesIO(content)

        async def read(self, size):
            return self.file.read(size)

        async def close(self):
            self.file.close()

    first = _run_immediate(document_routes.upload_document(ImmediateUpload("first.csv", b"Revenue,100\n")))
    second = _run_immediate(document_routes.upload_document(ImmediateUpload("renamed.csv", b"Revenue,100\n")))

    assert first["execution_id"] == second["execution_id"]
    assert first["filename"] == "first.csv"
    assert second["filename"] == "renamed.csv"
    assert second["duplicate_upload"] is True
    assert second["duplicate_of"] == first["execution_id"]
    assert len(parse_calls) == 1
    assert len(orchestrator_calls) == 1
    assert len(list(upload_dir.glob("*.csv"))) == 1
