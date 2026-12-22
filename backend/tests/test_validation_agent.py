from backend.agents.validation_agent import validate_extraction


def test_validation_checks_value_evidence_and_page_against_document_agent_output():
    document = {"filename": "report.pdf", "pages": [{"page": 2, "text": "FY 2025 Revenue INR 100 crore"}]}
    extraction = {"status": "success", "metrics": [
        {"name": "revenue", "value": "100", "period": "FY 2025", "source": "report.pdf", "page": 2, "evidence": "Revenue INR 100 crore"},
        {"name": "revenue", "value": "100", "period": "FY 2025", "source": "report.pdf", "page": 3, "evidence": "Revenue INR 100 crore"},
    ]}
    result = validate_extraction(extraction, document)
    assert result["status"] == "partial"
    assert result["checked_metrics"] == 1
    assert result["errors"][0]["reason"] == "Evidence does not match the cited source location."
    assert result["validated_metrics"] == [extraction["metrics"][0]]
    assert result["rejected_metrics"][0]["review_reason"] == "Evidence does not match the cited source location."


def test_validation_rejects_unknown_period_and_value_not_found_in_quote():
    document = {"filename": "report.pdf", "pages": [{"page": 5, "text": "FY 2025 Revenue INR 100 crore"}]}
    extraction = {"status": "success", "metrics": [
        {"name": "revenue", "value": "100", "period": "unknown", "source": "report.pdf", "page": 5, "evidence": "Revenue INR 100 crore"},
        {"name": "total_debt", "value": "42", "period": "FY 2025", "source": "report.pdf", "page": 5, "evidence": "Revenue INR 100 crore"},
    ]}
    result = validate_extraction(extraction, document)
    assert result["status"] == "failed"
    assert result["validated_metrics"] == []
    assert {item["reason"] for item in result["errors"]} == {
        "Reporting period is missing or not supported at the cited source location.",
        "Metric value is not present in its evidence snippet.",
    }


def test_validation_rejects_eps_adjustment_as_actual_eps():
    document = {"filename": "infosys.pdf", "pages": [{"page": 30, "text":
        "This has resulted in a positive impact on the Basic and Diluted EPS by ₹1.03 "
        "on standalone and consolidated basis for the year ended March 31, 2025."}]}
    metric = {"name": "eps", "value": "1.03", "period": "FY 2025", "currency": "INR",
              "unit": "per share", "source": "infosys.pdf", "page": 30,
              "evidence": "Basic and Diluted EPS by ₹1.03"}
    result = validate_extraction({"status": "success", "metrics": [metric]}, document)
    assert not result["validated_metrics"]
    assert result["rejected_metrics"][0]["review_reason"] == "Evidence does not support the requested financial metric concept."


def test_validation_rejects_accrued_expense_note_as_statement_expense_metric():
    page = """Consolidated Statement of Profit and Loss
(` crore)
Year ended March 31, 2025
Year ended March 31, 2024
TOTAL EXPENSES
1,000
900
FY 2025 accounts payable days exclude accrued expenses of 100 crore."""
    document = {"filename": "report.pdf", "pages": [{"page": 181, "text": page}]}
    metric = {"name": "expenses", "value": "100", "period": "FY 2025", "currency": "INR",
              "unit": "crore", "source": "report.pdf", "page": 181,
              "evidence": "FY 2025 accounts payable days exclude accrued expenses of 100 crore."}
    result = validate_extraction({"status": "success", "metrics": [metric]}, document)
    assert not result["validated_metrics"]
    assert result["rejected_metrics"][0]["review_reason"] == "Evidence does not support the requested financial metric concept."
