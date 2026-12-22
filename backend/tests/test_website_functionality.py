from pathlib import Path

from fastapi.testclient import TestClient

from backend.main import app
from backend.services.execution_store import save_execution


def test_session_and_document_controls_have_persistent_api_workflow():
    with TestClient(app) as client:
        created = client.post("/api/sessions", json={"name": "Website flow"})
        assert created.status_code == 201
        session = created.json()
        session_id = session["id"]

        listed = client.get("/api/sessions")
        assert listed.status_code == 200
        assert any(item["id"] == session_id for item in listed.json())

        renamed = client.patch(f"/api/sessions/{session_id}", json={"name": "Website flow renamed"})
        assert renamed.status_code == 200
        assert renamed.json()["name"] == "Website flow renamed"

        document = client.post(f"/api/sessions/{session_id}/documents", json={
            "title": "annual-report.pdf",
            "file_name": "annual-report.pdf",
            "file_size": 123,
            "status": "partial",
        })
        assert document.status_code == 201
        document_id = document.json()["id"]
        rows = client.get(f"/api/sessions/{session_id}/documents")
        assert rows.status_code == 200
        assert rows.json()[0]["id"] == document_id

        removed = client.delete(f"/api/documents/{document_id}")
        assert removed.status_code == 204
        assert client.get(f"/api/sessions/{session_id}/documents").json() == []

        deleted = client.delete(f"/api/sessions/{session_id}")
        assert deleted.status_code == 204
        assert client.get(f"/api/sessions/{session_id}").status_code == 404


def test_document_history_returns_summaries_without_document_payloads():
    execution_id = "website-history-test.pdf"
    save_execution(execution_id, {
        "execution_id": execution_id,
        "filename": "annual-report.pdf",
        "status": "partial",
        "orchestration_status": "partial",
        "evaluation_status": "partial",
        "content_preview": "must not be returned in the history listing",
    })
    with TestClient(app) as client:
        response = client.get("/api/documents/history")
    assert response.status_code == 200
    item = next(row for row in response.json()["executions"] if row["execution_id"] == execution_id)
    assert item["filename"] == "annual-report.pdf"
    assert item["orchestration_status"] == "partial"
    assert "content_preview" not in item


def test_active_frontend_controls_use_backend_or_truthful_empty_states():
    root = Path(__file__).parents[2]
    html = (root / "frontend" / "index.html").read_text(encoding="utf-8")
    integration = (root / "frontend" / "js" / "website_audit.js").read_text(encoding="utf-8")
    assert '<script src="./js/website_audit.js"></script>' in html
    assert "POST', headers: { 'Content-Type': 'application/json' }" in integration
    assert "PATCH" in integration and "DELETE" in integration
    assert "/documents/upload" in integration
    assert "/documents/history" in integration
    assert "Uploaded files and saved analysis results remain" in integration
    assert "renderFinancialAnalysisPage" in integration
    assert "renderReportsPage" in integration
    assert "marketpulseUploadHud" in integration
    assert "event.stopImmediatePropagation()" in integration
    assert "addEventListener('change', async event =>" in integration
    assert "reports/complete?inline=true" in integration
    assert "marketpulseChartBot" in integration
    assert "POST" in integration and "/ai/chat" in integration
    assert "function getSession(" in html
    assert "let yoyComparison=" in html
    assert "row.createdAt" in integration and "doc.fileName" in integration
    eval_js = (root / "frontend" / "js" / "evaluation.js").read_text(encoding="utf-8")
    assert "Deterministic evidence summary" in eval_js


def test_full_isolated_api_workflow_with_mocked_ai(tmp_path, monkeypatch):
    from types import SimpleNamespace
    import backend.api.routes.documents as document_routes

    upload_dir = tmp_path / "uploads"
    monkeypatch.setattr(document_routes, "get_settings", lambda: SimpleNamespace(upload_dir=str(upload_dir)))

    def fake_extract(path):
        text = Path(path).read_bytes().decode("utf-8", errors="ignore")
        return {
            "filename": Path(path).name,
            "file_type": "csv",
            "character_count": len(text),
            "content": text,
            "pages": [{"page": 1, "text": text}],
            "sheets": [],
        }

    def make_orchestrate(company, rev_23, rev_24, np_23, np_24):
        def _orchestrate(extracted, execution_id):
            src = extracted["filename"]
            metrics = [
                {"name": "revenue", "value": str(rev_23), "currency": "INR", "unit": "crore",
                 "period": "FY 2023-24", "reporting_scope": "consolidated", "source": src, "page": 1,
                 "evidence": f"Revenue FY 2023-24: {rev_23} INR crore"},
                {"name": "revenue", "value": str(rev_24), "currency": "INR", "unit": "crore",
                 "period": "FY 2024-25", "reporting_scope": "consolidated", "source": src, "page": 1,
                 "evidence": f"Revenue FY 2024-25: {rev_24} INR crore"},
                {"name": "net_profit", "value": str(np_23), "currency": "INR", "unit": "crore",
                 "period": "FY 2023-24", "reporting_scope": "consolidated", "source": src, "page": 1,
                 "evidence": f"Net profit FY 2023-24: {np_23} INR crore"},
                {"name": "net_profit", "value": str(np_24), "currency": "INR", "unit": "crore",
                 "period": "FY 2024-25", "reporting_scope": "consolidated", "source": src, "page": 1,
                 "evidence": f"Net profit FY 2024-25: {np_24} INR crore"},
            ]
            return {
                "document_agent": {"status": "success"},
                "document_metadata": {"company_name": company},
                "extraction_status": "success",
                "extraction": {"status": "success", "metrics": metrics, "calculations": [], "failed_sections": []},
                "validated_extraction": {"status": "success", "metrics": metrics, "calculations": []},
                "validation_status": "success",
                "validation": {"status": "success", "validated_metrics": metrics, "rejected_metrics": [], "review_required_metrics": []},
                "red_flag_status": "success",
                "red_flags": {"status": "success", "findings": [], "review_required": []},
                "rag_status": "success",
                "indexed_chunks": 2,
                "retrieved_chunks": 2,
                "analysis_status": "success",
                "analysis": f"Mocked evidence summary for {company}",
                "evaluation_status": "success",
                "evaluation": {
                    "status": "success",
                    "overall_score": 92,
                    "faithfulness_score": 95,
                    "completeness_score": 90,
                    "citation_score": 92,
                    "verdict": "Pass",
                    "category_scores": {"faithfulness": 95, "completeness": 90, "citations": 92},
                    "counts": {"accepted_metrics": 4, "rejected_metrics": 0, "review_required_metrics": 0, "failed_extraction_batches": 0, "risk_findings": 0, "supported_risk_findings": 0},
                    "issues": [],
                    "recommendations": [],
                    "failed_checks": [],
                    "warnings": [],
                    "deductions": [],
                },
                "orchestration_status": "success",
                "stage_errors": [],
            }
        return _orchestrate

    monkeypatch.setattr(document_routes.document_agent, "extract_document", fake_extract)

    with TestClient(app) as client:
        # 1. Create session
        s_resp = client.post("/api/sessions", json={"name": "E2E Audit Session"})
        assert s_resp.status_code == 201
        session = s_resp.json()
        assert "createdAt" in session
        sid = session["id"]

        # 2. Upload first report (Company Alpha)
        monkeypatch.setattr(document_routes, "orchestrate_document", make_orchestrate("Alpha Corp", 100, 125, 15, 22))
        up_a = client.post("/api/documents/upload", files={"file": ("alpha_fy25.csv", b"metric,value\nrevenue,125\n", "text/csv")})
        assert up_a.status_code == 200
        exec_a = up_a.json()
        assert exec_a["status"] == "success"
        eid_a = exec_a["execution_id"]

        # 3. Associate document with session
        link_a = client.post(f"/api/sessions/{sid}/documents", json={
            "title": "alpha_fy25.csv",
            "file_name": "alpha_fy25.csv",
            "file_size": 30,
            "document_type": "csv",
            "status": "success",
        })
        assert link_a.status_code == 201
        doc_a_id = link_a.json()["id"]
        assert "fileName" in link_a.json() and link_a.json()["fileName"] == "alpha_fy25.csv"

        # 4. Upload second report (Company Beta)
        monkeypatch.setattr(document_routes, "orchestrate_document", make_orchestrate("Beta Corp", 80, 96, 10, 14))
        up_b = client.post("/api/documents/upload", files={"file": ("beta_fy25.csv", b"metric,value\nrevenue,96\n", "text/csv")})
        assert up_b.status_code == 200
        eid_b = up_b.json()["execution_id"]

        # 5. YoY comparison for Alpha
        yoy = client.get(f"/api/comparison/year-over-year/{eid_a}")
        assert yoy.status_code == 200
        assert yoy.json()["previous_period"] == "FY 2023-24"
        assert yoy.json()["current_period"] == "FY 2024-25"
        assert len(yoy.json()["comparisons"]) == 2

        # 6. Peer comparison Alpha vs Beta
        peer = client.post("/api/comparison/compare", json={
            "mode": "companies",
            "left_document_id": eid_a,
            "right_document_id": eid_b,
            "left_company_name": "Alpha Corp",
            "right_company_name": "Beta Corp",
            "confirm_company_identity": True,
            "period": "FY 2024-25",
            "scope": "consolidated",
        })
        assert peer.status_code == 200
        assert peer.json()["comparison_count"] == 2

        # 7. Downloads (PDF, JSON, CSV) + CORS Content-Disposition exposure
        cors_check = client.get(
            f"/api/documents/{eid_a}/reports/complete",
            headers={"Origin": "http://127.0.0.1:8080"},
        )
        assert cors_check.status_code == 200
        assert cors_check.headers["content-type"] == "application/pdf"
        assert "content-disposition" in cors_check.headers.get("access-control-expose-headers", "").lower()

        for url, prefix in [
            (f"/api/documents/{eid_a}/exports/complete.json", "application/json"),
            (f"/api/documents/{eid_a}/exports/extraction.csv", "text/csv"),
            (f"/api/documents/{eid_a}/reports/extraction", "application/pdf"),
            (f"/api/documents/{eid_a}/reports/validation", "application/pdf"),
            (f"/api/documents/{eid_a}/reports/red_flag", "application/pdf"),
            (f"/api/documents/{eid_a}/reports/orchestrator", "application/pdf"),
        ]:
            resp = client.get(url)
            assert resp.status_code == 200
            assert resp.headers["content-type"].startswith(prefix)

        # 8. Remove document from session -> execution history retained
        assert client.delete(f"/api/documents/{doc_a_id}").status_code == 204
        assert client.get(f"/api/sessions/{sid}/documents").json() == []
        assert client.get(f"/api/documents/{eid_a}/results").status_code == 200

        # 9. Health & Usage & Settings endpoints
        assert client.get("/api/health").json()["status"] == "ok"
        usage_json = client.get("/api/usage").json()
        assert len(usage_json["provider_configuration"]) == 3
        assert client.get("/api/ai/queue").status_code == 200
