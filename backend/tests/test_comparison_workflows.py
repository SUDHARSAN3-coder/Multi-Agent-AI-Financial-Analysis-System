from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend.database import connection
from backend.database.connection import init_db
from backend.agents.comparison_agent import compare_latest_years
from backend.api.routes.comparison import (compare_documents, comparison_history,
                                           eligible_documents, year_over_year_comparison, _subject)
from backend.schemas.comparison import ComparisonRequest
from backend.services import comparison_store, execution_store


def _metric(name, value, period, scope="standalone", currency="INR", unit="crore", page=1, source="annual.pdf"):
    return {"name": name, "value": str(value), "period": period, "currency": currency,
            "unit": unit, "reporting_scope": scope, "source": source, "page": page,
            "evidence": f"{name} reported {value} {currency} {unit} for {period}"}


def test_same_document_year_over_year_matches_latest_periods_and_scopes():
    result = {"execution_id": "exec-1", "filename": "company.pdf", "validated_extraction": {"metrics": [
        _metric("revenue", 10, "FY 2023-24", "standalone", page=4),
        _metric("revenue", 15, "FY 2024-25", "standalone", page=4),
        _metric("revenue", 100, "FY 2023-24", "consolidated", page=6),
        _metric("revenue", 120, "FY 2024-25", "consolidated", page=6),
        _metric("net_profit", -2, "FY 2023-24", "standalone", page=5),
        _metric("net_profit", -1, "FY 2024-25", "standalone", page=5),
        _metric("operating_cash_flow", 0, "FY 2023-24", "standalone", page=9),
        _metric("operating_cash_flow", -3, "FY 2024-25", "standalone", page=9),
    ]}}
    compared = compare_latest_years(result)
    assert compared["previous_period"] == "FY 2023-24"
    assert compared["current_period"] == "FY 2024-25"
    revenue = [row for row in compared["comparisons"] if row["metric"] == "revenue"]
    assert {(row["reporting_scope"], str(row["left"]["value"]), str(row["right"]["value"])) for row in revenue} == {
        ("standalone", "10", "15"), ("consolidated", "100", "120")}
    standalone_revenue = next(row for row in revenue if row["reporting_scope"] == "standalone")
    assert standalone_revenue["absolute_change"] == "5"
    assert standalone_revenue["percentage_change"] == "50.00"
    assert standalone_revenue["left"]["page"] == 4 and standalone_revenue["right"]["page"] == 4
    zero_base = next(row for row in compared["comparisons"] if row["metric"] == "operating_cash_flow")
    assert zero_base["percentage_change"] is None
    assert "zero" in zero_base["change_note"]


def test_yoy_does_not_pair_standalone_and_consolidated_values():
    result = {"execution_id": "exec-2", "validated_extraction": {"metrics": [
        _metric("revenue", 10, "FY 2023-24", "standalone"),
        _metric("revenue", 20, "FY 2024-25", "consolidated"),
    ]}}
    compared = compare_latest_years(result)
    assert compared["comparisons"] == []
    assert any(item.get("status") == "missing" for item in compared["excluded_metrics"])


def test_yoy_reports_currency_mismatch_as_excluded():
    result = {"execution_id": "exec-3", "validated_extraction": {"metrics": [
        _metric("revenue", 10, "FY 2023-24", currency="USD"),
        _metric("revenue", 12, "FY 2024-25", currency="INR"),
    ]}}
    compared = compare_latest_years(result)
    assert not compared["comparisons"]
    assert any(item.get("status") == "currency_mismatch" for item in compared["excluded_metrics"])


def test_persisted_execution_and_comparison_survive_process_cache_clear(tmp_path):
    previous = connection.engine.url.render_as_string(hide_password=False)
    connection.configure_database(f"sqlite:///{(tmp_path / 'persist.db').as_posix()}")
    init_db()
    try:
        result = {"execution_id": "exec-persist", "filename": "annual.pdf", "status": "partial",
                  "validated_extraction": {"metrics": [_metric("revenue", 2, "FY 2023-24"),
                                                          _metric("revenue", 3, "FY 2024-25")]}}
        execution_store.save_execution("exec-persist", result, "ab" * 32)
        execution_store.clear_memory_cache()
        assert execution_store.get_execution("exec-persist")["filename"] == "annual.pdf"
        assert eligible_documents()["persistence"] == "sqlite"
        assert eligible_documents()["documents"][0]["document_id"] == "exec-persist"

        comparison = year_over_year_comparison("exec-persist")
        identifier = comparison["comparison_id"]
        comparison_store.clear_memory_cache()
        reloaded = comparison_store.get_comparison(identifier)
        assert reloaded["comparison_kind"] == "year_over_year"
        assert float(reloaded["comparisons"][0]["right"]["value"]) == 3
        assert comparison_history(kind="year_over_year")["comparisons"][0]["comparison_id"] == identifier
    finally:
        execution_store.clear_memory_cache()
        comparison_store.clear_memory_cache()
        connection.configure_database(previous)


def test_frontend_has_distinct_yoy_and_two_report_upload_workflows():
    from pathlib import Path
    source = Path("frontend/index.html").read_text(encoding="utf-8")
    assert "/api/comparison/year-over-year/" in source
    assert "id=\"peerReportA\"" in source and "id=\"peerReportB\"" in source
    assert "/api/documents/upload" in source
    assert "Compare Companies" in source
    assert "navigate('Annual Comparison')" in source
    assert "/api/comparison/results?kind=peer" in source


def test_two_pdf_uploads_use_existing_pipeline_then_peer_comparison_persists(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "uploads"
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))
    monkeypatch.setattr(document_routes, "get_execution_by_content_hash", lambda _hash: None)

    async def inline(function, *args):
        return function(*args)

    monkeypatch.setattr(document_routes, "run_in_threadpool", inline)

    def parse(path):
        company = Path(path).read_bytes().decode("utf-8")
        return {"filename": Path(path).name, "file_type": "pdf", "character_count": len(company),
                "content": company, "pages": [{"page": 1, "text": company}], "sheets": []}

    def orchestrate(extracted, execution_id):
        company = extracted["content"].strip()
        metric = _metric("revenue", 100 if company == "Company Alpha" else 80, "FY 2024-25",
                         source=extracted["filename"])
        return {"document_agent": {"status": "success"}, "document_metadata": {"company_name": company},
                "extraction_status": "success", "extraction": {"status": "success", "metrics": [metric]},
                "validated_extraction": {"status": "success", "metrics": [metric]},
                "validation_status": "success", "validation": {"status": "success", "validated_metrics": [metric]},
                "red_flag_status": "success", "red_flags": {"status": "success", "findings": []},
                "rag_status": "success", "indexed_chunks": 1, "retrieved_chunks": 1,
                "analysis_status": "success", "analysis": "Deterministic test output",
                "evaluation_status": "success", "evaluation": {"verdict": "Pass"},
                "orchestration_status": "success", "stage_errors": []}

    monkeypatch.setattr(document_routes.document_agent, "extract_document", parse)
    monkeypatch.setattr(document_routes, "orchestrate_document", orchestrate)

    class Upload:
        def __init__(self, filename, content):
            from io import BytesIO
            self.filename = filename
            self.stream = BytesIO(content)
        async def read(self, size):
            return self.stream.read(size)
        async def close(self):
            self.stream.close()

    def run(coro):
        try:
            coro.send(None)
        except StopIteration as result:
            return result.value
        raise AssertionError("upload route unexpectedly yielded external I/O")

    alpha = run(document_routes.upload_document(Upload("alpha.pdf", b"Company Alpha")))
    beta = run(document_routes.upload_document(Upload("beta.pdf", b"Company Beta")))
    assert alpha["status"] == beta["status"] == "success"
    assert alpha["execution_id"] != beta["execution_id"]
    assert {item["document_id"] for item in eligible_documents()["documents"]} >= {
        alpha["execution_id"], beta["execution_id"]}

    compared = compare_documents(ComparisonRequest(
        left_document_id=alpha["execution_id"], right_document_id=beta["execution_id"],
        left_company_name="Company Alpha", right_company_name="Company Beta",
        confirm_company_identity=True, period="FY 2024-25", scope="standalone",
    ))
    assert compared["comparison_count"] == 1
    assert compared["comparisons"][0]["left"]["value"] == 100
    assert compared["comparisons"][0]["right"]["value"] == 80
    comparison_store.clear_memory_cache()
    assert comparison_store.get_comparison(compared["comparison_id"])["comparison_kind"] == "peer"


def test_peer_upload_rejects_unsupported_format_before_saving(tmp_path, monkeypatch):
    import backend.api.routes.documents as document_routes
    from io import BytesIO

    class Upload:
        filename = "not-supported.docx"
        async def read(self, size):
            return b""

    with pytest.raises(HTTPException) as caught:
        document_routes.upload_document(Upload()).send(None)
    assert caught.value.status_code == 400


def test_user_can_confirm_correction_to_detected_company_name():
    result = {
        "execution_id": "exec-company-correction",
        "filename": "annual-report.pdf",
        "document_metadata": {"company_name": "Incorrect Metadata Name"},
        "validated_extraction": {"metrics": []},
    }
    subject = _subject(result, "Correct Company Name", True)
    assert subject["identity"]["company_name"] == "Correct Company Name"
    assert subject["identity"]["human_confirmed"] is True
    assert subject["identity"]["source"] == "user_attestation"
