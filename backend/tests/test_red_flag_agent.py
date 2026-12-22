from backend.agents.red_flag_agent import analyze_red_flags
from backend.agents.extraction_agent import Calculation, Metric


def test_detects_declining_revenue_and_links_source_pages():
    result = analyze_red_flags({
        "metrics": [],
        "calculations": [{
            "name": "revenue_growth", "value": "-12.50", "period": "FY 2025",
            "sources": [
                {"name": "revenue", "value": "100", "period": "FY 2024", "source": "annual.pdf", "page": 4, "unit": "crore", "currency": "INR", "evidence": "Revenue 100"},
                {"name": "revenue", "value": "87.5", "period": "FY 2025", "source": "annual.pdf", "page": 5, "unit": "crore", "currency": "INR", "evidence": "Revenue 87.5"},
            ],
        }],
        "missing_metrics": [],
    })
    finding = result["findings"][0]
    assert finding["code"] == "declining_revenue"
    assert finding["severity"] == "Medium"
    assert {source["page"] for source in finding["sources"]} == {4, 5}


def test_missing_information_is_a_gap_not_a_red_flag_finding():
    result = analyze_red_flags({"metrics": [], "calculations": [], "missing_metrics": ["revenue", "eps"]})
    assert result["findings"] == []
    assert {gap["metric"] for gap in result["data_gaps"]} == {"revenue", "eps"}
    assert all("not a confirmed anomaly" in gap["reason"] for gap in result["data_gaps"])


def test_auditor_qualification_detected_with_page_evidence_and_negation_ignored():
    result = analyze_red_flags(
        {"metrics": [], "calculations": [], "missing_metrics": []},
        {"filename": "audit.pdf", "pages": [
            {"page": 8, "text": "The auditor issued a qualified opinion on the statements."},
            {"page": 9, "text": "The auditor did not issue a qualified opinion."},
            {"page": 10, "text": "The company received an unqualified opinion."},
        ]},
    )
    matches = [item for item in result["findings"] if item["code"] == "qualified_opinion"]
    assert len(matches) == 1
    assert matches[0]["severity"] == "High"
    assert matches[0]["sources"][0]["page"] == 8
    assert "qualified opinion" in matches[0]["sources"][0]["evidence"].lower()


def test_inconsistent_values_are_flagged_with_both_source_references():
    result = analyze_red_flags({
        "metrics": [
            {"name": "revenue", "value": "100", "period": "FY 2025", "currency": "INR", "unit": "crore", "reporting_scope": "standalone", "source": "report.pdf", "page": 1, "evidence": "Revenue 100"},
            {"name": "revenue", "value": "110", "period": "FY 2025", "currency": "INR", "unit": "crore", "reporting_scope": "standalone", "source": "report.pdf", "page": 2, "evidence": "Revenue 110"},
        ], "calculations": [], "missing_metrics": [],
    })
    finding = next(item for item in result["findings"] if item["code"] == "inconsistent_reported_values")
    assert len(finding["supporting_metrics"]) == 2
    assert {source["page"] for source in finding["sources"]} == {1, 2}


def test_auditor_material_weakness_risk_assessment_is_review_not_confirmed_flag():
    result = analyze_red_flags({"metrics": [], "calculations": [], "missing_metrics": []}, {
        "filename": "audit.pdf", "pages": [
            {"page": 178, "text": "Our audit involved assessing the risk that a material weakness exists."},
            {"page": 251, "text": "Our audit involved assessing the risk that a material weakness exists."},
        ],
    })
    assert not any(item["code"] == "material_weakness" for item in result["findings"])
    assert len(result["review_required"]) == 1
    assert result["review_required"][0]["status"] == "review_required"
    assert "risk that a material weakness exists" in result["review_required"][0]["evidence"]


def test_explicitly_identified_material_weakness_is_confirmed_high_finding():
    result = analyze_red_flags({"metrics": [], "calculations": [], "missing_metrics": []}, {
        "filename": "audit.pdf", "pages": [
            {"page": 12, "text": "The auditor identified a material weakness in internal controls."},
        ],
    })
    finding = next(item for item in result["findings"] if item["code"] == "material_weakness")
    assert finding["severity"] == "High"
    assert finding["sources"][0]["page"] == 12


def test_partial_extraction_never_presents_zero_findings_as_complete():
    result = analyze_red_flags({
        "status": "partial",
        "metrics": [],
        "calculations": [],
        "missing_metrics": ["revenue", "net_profit", "eps"],
        "failed_sections": [{"page": 196, "error": "Extraction Agent returned invalid JSON"}],
        "review_metrics": [],
    })
    assert result["findings"] == []
    assert result["screening_limited"] is True
    assert result["screening_status"] == "limited"
    assert {"revenue", "net_profit", "eps"} == set(result["missing_expected_metrics"])
    assert "zero findings" in result["screening_note"].casefold()


def test_complete_extraction_still_disclaims_zero_findings_as_no_risk():
    result = analyze_red_flags({
        "status": "success",
        "metrics": [],
        "calculations": [],
        "missing_metrics": [],
        "failed_sections": [],
        "review_metrics": [],
    })
    assert result["screening_limited"] is False
    assert "zero findings" in result["screening_note"].casefold()


def test_standalone_and_consolidated_values_are_not_inconsistent():
    base = {"name": "revenue", "period": "FY 2025", "currency": "INR", "unit": "crore", "source": "report.pdf"}
    result = analyze_red_flags({
        "metrics": [
            {**base, "value": "100", "reporting_scope": "standalone", "page": 1, "evidence": "Revenue 100"},
            {**base, "value": "120", "reporting_scope": "consolidated", "page": 2, "evidence": "Revenue 120"},
        ], "calculations": [], "missing_metrics": [],
    })
    assert not any(item["code"] == "inconsistent_reported_values" for item in result["findings"])


def test_inconsistent_values_without_matching_basis_or_context_are_not_compared():
    result = analyze_red_flags({
        "metrics": [
            {"name": "expenses", "value": "202", "period": "FY 2025", "currency": "INR", "unit": "crore", "reporting_scope": "standalone", "source": "report.pdf", "page": 76, "evidence": "Total R&D expenditure 202"},
            {"name": "expenses", "value": "6252", "period": "FY 2025", "currency": "INR", "unit": "crore", "reporting_scope": "standalone", "source": "report.pdf", "page": 135, "evidence": "Accrued expenses 6,252 crore"},
        ], "calculations": [], "missing_metrics": [],
    })
    assert not any(item["code"] == "inconsistent_reported_values" for item in result["findings"])


def test_inconsistent_values_with_different_currency_or_unit_are_not_compared():
    base = {"name": "revenue", "period": "FY 2025", "reporting_scope": "standalone",
            "source": "report.pdf"}
    result = analyze_red_flags({
        "metrics": [
            {**base, "value": "100", "currency": "INR", "unit": "crore", "page": 1, "evidence": "Revenue 100"},
            {**base, "value": "100", "currency": "USD", "unit": "million", "page": 2, "evidence": "Revenue 100"},
        ], "calculations": [], "missing_metrics": [],
    })
    assert not any(item["code"] == "inconsistent_reported_values" for item in result["findings"])


def test_red_flag_agent_accepts_actual_metric_and_calculation_models():
    metric = Metric(name="operating_cash_flow", value=-5, period="FY 2025", currency="INR", unit="crore",
                    source="report.pdf", page=10, reporting_scope="consolidated", evidence="Cash flow from operating activities (5)")
    calculation = Calculation(name="revenue_growth", value=-12, period="FY 2025", reporting_scope="consolidated",
                              formula="(current - prior) / prior * 100", sources=[
                                  {"name": "revenue", "value": 100, "period": "FY 2024", "source": "report.pdf", "page": 2, "evidence": "Revenue 100"},
                                  {"name": "revenue", "value": 88, "period": "FY 2025", "source": "report.pdf", "page": 3, "evidence": "Revenue 88"},
                              ])
    result = analyze_red_flags({"metrics": [metric], "calculations": [calculation], "missing_metrics": []})
    codes = {finding["code"] for finding in result["findings"]}
    assert "negative_operating_cash_flow" in codes
    assert "declining_revenue" in codes
    revenue_finding = next(item for item in result["findings"] if item["code"] == "declining_revenue")
    assert {item["page"] for item in revenue_finding["sources"]} == {2, 3}


def test_red_flag_agent_rejects_unknown_record_type_instead_of_dropping_it():
    class UnsupportedCalculation:
        name = "revenue_growth"
    import pytest
    with pytest.raises(TypeError, match="Unsupported calculation record type"):
        analyze_red_flags({"metrics": [], "calculations": [UnsupportedCalculation()], "missing_metrics": []})
