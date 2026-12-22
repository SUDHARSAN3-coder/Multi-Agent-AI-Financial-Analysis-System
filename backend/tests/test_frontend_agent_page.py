from pathlib import Path


FRONTEND = Path(__file__).resolve().parents[2] / "frontend" / "index.html"


def test_ai_agents_template_wires_actual_execution_fields_and_empty_states():
    source = FRONTEND.read_text(encoding="utf-8")
    for agent_id, label in (
        ("document", "Document Agent"),
        ("extraction", "Extraction Agent"),
        ("validation", "Validation Agent"),
        ("red_flag", "Red Flag Agent"),
        ("orchestrator", "Sequential Orchestrator"),
        ("evaluation", "Evaluation Agent"),
        ("comparison", "Comparison Agent"),
    ):
        assert f"['{agent_id}','{label}'" in source
    assert "function renderDocumentAgent()" in source
    assert "function renderExtractionAgent()" in source
    assert "function renderRedFlagAgent()" in source
    assert "function renderUsage(stats)" in source
    assert source.count("function renderExtractionAgent()") == 1
    assert "partial=execution.extraction_status==='partial'" in source
    assert "No uploaded document" in source
    assert "No extraction execution" in source
    for response_field in (
        "evaluation_status", "evaluation_error", "overall_score", "faithfulness_score",
        "completeness_score", "citation_score", "indexed_chunks", "retrieved_chunks",
        "source_info", "extraction_status",
        "red_flag_status", "red_flags", "validation_status", "usage_stats",
    ):
        assert response_field in source


def test_frontend_loads_backend_latest_and_keeps_results_separate_per_upload():
    source = FRONTEND.read_text(encoding="utf-8")
    assert "/api/documents/latest/results" in source
    assert "executionId:savedResult.execution_id" in source
    assert "result:savedResult" in source
    assert "latestStoredExecution()" in source
    assert "function compactExecution(data)" in source
    assert "function bindAgentPage()" in source
    assert "/api/usage" in source
    assert "duplicate_upload" in source


def test_financial_and_risk_pages_use_latest_extraction_results():
    source = FRONTEND.read_text(encoding="utf-8")
    assert "function financialHealth()" in source
    assert "function riskIntelligence()" in source
    assert "function trendPoints(name,kind,scope=null)" in source
    assert "currentExecution?.validated_extraction||currentExecution?.extraction" in source
    assert "acceptedCount=(execution.validated_extraction?.metrics" in source
    assert "Failed batches" in source
    assert "Partial: results available" in source
    assert "execution.orchestration_status==='partial'" in source
    assert "Counts represent findings returned by the Red Flag Agent" in source
    assert "'Financial Health':financialHealth" in source
    assert "'Risk Intelligence':riskIntelligence" in source
    assert "name===\"Financial Health\"||name===\"Risk Intelligence\"" in source


def test_frontend_migrates_prior_browser_sessions_and_saved_documents():
    source = FRONTEND.read_text(encoding="utf-8")
    assert "function loadSessionsFromBrowser()" in source
    assert "marketpulse_sessions" in source
    assert "marketpulse_active_session" in source
    assert "d.fileName" in source
    assert "d.evaluationStatus" in source
    assert "d.indexedChunks" in source


def test_agent_presentation_hides_absence_catalogs_but_keeps_failures_and_validation():
    source = FRONTEND.read_text(encoding="utf-8")
    assert "<h3>Missing metrics</h3>" not in source
    assert "<h3>Extraction data gaps</h3>" not in source
    assert "<h3>Data gaps</h3>" not in source
    assert "Sections needing retry" in source
    assert "renderValidationSummary(execution)" in source
    assert "missing_metric_categories" in source
    assert "No significant red flags identified." in source


def test_peer_comparison_charts_use_real_api_results_and_exclude_nulls_and_scope_mixing():
    source = FRONTEND.read_text(encoding="utf-8")
    assert "const rows=comparisonResult.comparisons||[]" in source
    assert "row.left?.normalized_value!==null" in source
    assert "${row.reporting_scope||'unknown'}" in source
    assert "comparisonResult.trends||[]" in source
    assert "function comparisonChartSvg" in source
    assert "role=\"img\" aria-label=\"${esc(title)} bar chart\"" in source


def test_evaluation_panel_loads_deterministic_category_scores_and_verdict():
    source = FRONTEND.read_text(encoding="utf-8")
    evaluation_js = FRONTEND.parent / "js" / "evaluation.js"
    renderer = evaluation_js.read_text(encoding="utf-8")
    assert '<script src="./js/evaluation.js"></script>' in source
    assert "evaluation.category_scores" in renderer
    assert "evaluation.failed_checks" in renderer
    assert "evaluation.warnings" in renderer
    assert "evaluation.deductions" in renderer
    assert "evaluation.disclaimer" in renderer
    assert "Evaluation counts" in renderer
