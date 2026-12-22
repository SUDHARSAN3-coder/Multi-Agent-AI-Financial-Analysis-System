import json

import pymupdf

from backend.api.routes import documents
from backend.services.report_export import agent_payload, build_csv, render_pdf, safe_filename


def sample_execution(execution_id="doc-a"):
    metrics = [
        {"name": "revenue", "value": "120", "currency": "INR", "unit": "crore", "period": "FY 2024",
         "reporting_scope": "standalone", "statement_type": "income_statement", "source": "annual.pdf", "page": 10,
         "evidence": "Revenue 120 crore"},
        {"name": "revenue", "value": "100", "currency": "INR", "unit": "crore", "period": "FY 2023",
         "reporting_scope": "standalone", "statement_type": "income_statement", "source": "annual.pdf", "page": 11,
         "evidence": "Revenue 100 crore"},
        {"name": "operating_cash_flow", "value": "-15", "currency": "INR", "unit": "crore", "period": "FY 2024",
         "reporting_scope": "standalone", "statement_type": "cash_flow", "source": "annual.pdf", "page": 20,
         "evidence": "Net cash used: (15)"},
        {"name": "operating_cash_flow", "value": "-10", "currency": "INR", "unit": "crore", "period": "FY 2023",
         "reporting_scope": "standalone", "statement_type": "cash_flow", "source": "annual.pdf", "page": 21,
         "evidence": "Net cash used: (10)"},
    ]
    return {
        "execution_id": execution_id, "filename": "annual.pdf", "upload_timestamp": "2026-12-09T10:00:00Z",
        "status": "partial", "orchestration_status": "partial", "document_agent": {"status": "success"},
        "extraction_status": "partial", "extraction": {"metrics": metrics, "calculations": [], "failed_sections": [{"page": 30, "error": "HTTP 429"}], "missing_metrics": ["eps"]},
        "validated_extraction": {"metrics": metrics, "calculations": []},
        "validation_status": "success", "validation": {"status": "success", "validated_metrics": metrics,
            "rejected_metrics": [{"name": "debt", "reason": "Insufficient evidence"}], "review_required_metrics": []},
        "red_flag_status": "success", "red_flags": {"findings": [{"title": "Negative operating cash flow", "severity": "Medium", "sources": [{"source": "annual.pdf", "page": 20}]}]},
        "analysis_status": "success", "analysis": "Evidence-backed summary", "evaluation_status": "success",
        "evaluation": {"overall_score": 75, "verdict": "Partial Pass"},
        "stage_errors": [{"stage": "extraction", "error": "HTTP 429"}],
    }


def test_agent_exports_only_corresponding_actual_results_and_meaningful_name():
    execution = sample_execution()
    extraction = agent_payload(execution, "extraction")
    risk = agent_payload(execution, "red_flag")
    assert extraction["result"]["metrics"][0]["evidence"] == "Revenue 120 crore"
    assert "findings" not in extraction
    assert risk["findings"][0]["title"] == "Negative operating cash flow"
    assert "metrics" not in risk
    assert safe_filename(execution, "red_flag", "pdf") == "MarketPulse_annual_pdf_Red_Flag.pdf"


def test_pdf_is_openable_and_contains_scoped_financial_values_and_negative_cash_flow():
    pdf_bytes = render_pdf(sample_execution(), "complete")
    pdf = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    text = "\n".join(page.get_text() for page in pdf)
    assert len(pdf) >= 4
    assert "annual.pdf" in text
    assert "120 INR crore" in text
    assert "standalone" in text
    assert "-15 INR crore" in text
    assert "HTTP 429" in text
    assert "EPS" not in text
    assert pdf.get_toc()
    pdf.close()


def test_csv_preserves_values_period_scope_currency_unit_and_page():
    csv_text = build_csv(sample_execution())
    assert "name,value,currency,unit,period,reporting_scope" in csv_text
    assert "operating_cash_flow,-15,INR,crore,FY 2024,standalone" in csv_text
    assert "annual.pdf,20,,Net cash used: (15)" in csv_text


def test_consolidated_json_is_valid_and_isolated_to_execution():
    execution = sample_execution("only-this-document")
    content = json.dumps(agent_payload(execution, "complete"))
    data = json.loads(content)
    assert data["document"]["execution_id"] == "only-this-document"
    assert data["red_flags"]["findings"][0]["title"] == "Negative operating cash flow"
    assert "missing_metrics" not in data["extraction"]


def test_report_api_uses_exact_execution_id_and_headers(monkeypatch):
    execution = sample_execution("requested-doc")
    calls = []
    monkeypatch.setattr(documents, "get_execution", lambda execution_id: calls.append(execution_id) or execution)
    response = documents.download_agent_report("requested-doc", "extraction")
    assert calls == ["requested-doc"]
    assert response.media_type == "application/pdf"
    assert "MarketPulse_annual_pdf_Extraction_Agent.pdf" in response.headers["content-disposition"]
    assert pymupdf.open(stream=response.body, filetype="pdf").page_count >= 2


def test_json_and_csv_download_routes_are_execution_scoped(monkeypatch):
    execution = sample_execution("scope-check")
    calls = []
    monkeypatch.setattr(documents, "get_execution", lambda execution_id: calls.append(execution_id) or execution)
    json_response = documents.download_agent_json("scope-check", "validation")
    csv_response = documents.download_extraction_csv("scope-check")
    assert calls == ["scope-check", "scope-check"]
    assert json_response.media_type == "application/json"
    assert '"rejected_metrics"' in json_response.body.decode()
    assert csv_response.media_type.startswith("text/csv")
    assert "-15,INR,crore,FY 2024" in csv_response.body.decode()


def test_download_does_not_synthesize_missing_values_or_zero_chart_bars():
    execution = sample_execution()
    execution["validated_extraction"]["metrics"].append({"name": "revenue", "value": None, "period": "FY 2022",
        "currency": "INR", "unit": "crore", "reporting_scope": "standalone"})
    pdf = pymupdf.open(stream=render_pdf(execution, "complete"), filetype="pdf")
    combined = "\n".join(page.get_text() for page in pdf)
    assert "None INR crore" not in combined
    pdf.close()


def test_successful_pdf_is_reused_from_bounded_memory_cache(monkeypatch):
    import backend.services.report_export as reports

    reports._PDF_CACHE.clear()
    execution = sample_execution("cache-execution")
    first = reports.render_pdf(execution, "extraction")
    monkeypatch.setattr(reports.pymupdf, "open", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("PDF regenerated")))
    second = reports.render_pdf(execution, "extraction")
    assert second == first




def test_report_preview_uses_inline_content_disposition(monkeypatch):
    execution = sample_execution("preview-doc")
    monkeypatch.setattr(documents, "get_execution", lambda execution_id: execution)
    response = documents.download_agent_report("preview-doc", "complete", inline=True)
    assert response.media_type == "application/pdf"
    assert response.headers["content-disposition"].startswith("inline;")
