import pytest
from fastapi import HTTPException

from backend.agents.comparison_agent import compare_financial_results
from backend.agents.extraction_agent import Metric, _calculate
from backend.api.routes import comparison as comparison_routes
from backend.schemas.comparison import ComparisonRequest


def metric(name="revenue", value="100", period="FY 2024-25", **overrides):
    return {
        "name": name, "value": value, "period": period, "currency": "INR", "unit": "crore",
        "reporting_scope": "standalone", "source": "report.pdf", "page": 12,
        "evidence": f"{name} {value} crore",
        **overrides,
    }


def subject(label, metrics, calculations=None):
    return {"label": label, "execution_id": label, "identity": {"company_name": label, "human_confirmed": True, "source": "document_metadata"},
            "result": {"validated_extraction": {"metrics": metrics, "calculations": calculations or []}}}


def test_company_comparison_uses_only_matching_validated_metrics_and_keeps_citations():
    result = compare_financial_results({
        "mode": "companies",
        "left": subject("Company A", [metric(value="100")]),
        "right": subject("Company B", [metric(value="125", source="b.pdf", page=8)]),
    })

    assert result["status"] == "partial"
    row = result["comparisons"][0]
    assert row["right_minus_left"] == "25"
    assert row["percentage_change_from_left"] == "25.00"
    assert row["left"]["source"] == "report.pdf"
    assert row["left"]["page"] == 12
    assert row["right"]["source"] == "b.pdf"
    assert row["right"]["evidence"] == "revenue 125 crore"


def test_company_comparison_does_not_mix_period_scope_unit_or_currency():
    left_metrics = [metric(value="100")]
    right_metrics = [
        metric(value="110", period="FY 2023-24"),
        metric(value="120", reporting_scope="consolidated"),
        metric(value="130", unit="million"),
        metric(value="140", currency="USD"),
    ]
    result = compare_financial_results({
        "left": subject("A", left_metrics), "right": subject("B", right_metrics),
    })
    assert len(result["comparisons"]) == 1
    assert result["comparisons"][0]["unit_normalized"] is True
    assert result["status"] == "partial"
    assert result["excluded_count"] >= 1


def test_period_comparison_compares_adjacent_periods_within_one_document():
    result = compare_financial_results({
        "mode": "periods",
        "left": subject("Annual report", [
            metric(value="80", period="FY 2023-24"),
            metric(value="100", period="FY 2024-25", page=13),
        ]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    assert result["status"] == "partial"
    assert len(result["comparisons"]) == 1
    row = result["comparisons"][0]
    assert row["left"]["period"] == "FY 2023-24"
    assert row["right"]["period"] == "FY 2024-25"
    assert row["right_minus_left"] == "20"
    assert row["percentage_change_from_left"] == "25.00"


def test_period_comparison_matches_balance_sheet_date_by_ending_year_without_relabeling_it():
    result = compare_financial_results({
        "mode": "periods",
        "left": subject("Annual report", [
            metric(name="total_assets", value="300", period="As at March 31, 2024"),
            metric(name="total_assets", value="360", period="As at March 31, 2025"),
            metric(value="100", period="FY 2023-24"),
            metric(value="120", period="FY 2024-25"),
        ]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25", "scope": "standalone",
    })
    rows = {row["metric"]: row for row in result["comparisons"]}
    assert rows["total_assets"]["left"]["period"] == "As at March 31, 2024"
    assert rows["total_assets"]["right"]["period"] == "As at March 31, 2025"
    assert rows["revenue"]["left"]["period"] == "FY 2023-24"
    assert rows["revenue"]["right"]["period"] == "FY 2024-25"


def test_period_comparison_marks_zero_baseline_percent_as_unavailable():
    result = compare_financial_results({
        "mode": "periods",
        "left": subject("Report", [
            metric(value="0", period="FY 2023-24"),
            metric(value="10", period="FY 2024-25"),
        ]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    row = result["comparisons"][0]
    assert row["right_minus_left"] == "10"
    assert row["percentage_change_from_left"] is None
    assert "zero" in row["change_note"]


def test_unknown_currency_or_missing_evidence_is_excluded_not_inferred():
    result = compare_financial_results({
        "left": subject("A", [
            metric(currency=None),
            metric(name="net_profit", value="12", evidence=""),
        ]),
        "right": subject("B", [metric(value="120")]),
    })
    assert result["comparisons"] == []
    reasons = " ".join(item["reason"] for item in result["excluded_metrics"])
    assert "Currency or unit is unknown" in reasons
    assert "Source filename" in reasons


def test_duplicate_same_basis_values_are_not_silently_chosen():
    result = compare_financial_results({
        "left": subject("A", [metric(value="100"), metric(value="101", page=13)]),
        "right": subject("B", [metric(value="120")]),
    })
    assert result["comparisons"] == []
    assert any("ambiguous" in item["reason"] for item in result["excluded_metrics"])


def test_comparison_api_fetches_validated_metrics_from_backend_store(monkeypatch):
    executions = {
        "a": {"execution_id": "a", "filename": "a.pdf", "validated_extraction": {"metrics": [metric(value="100")] }},
        "b": {"execution_id": "b", "filename": "b.pdf", "validated_extraction": {"metrics": [metric(value="110")] }},
    }
    monkeypatch.setattr(comparison_routes, "get_execution", lambda execution_id: executions.get(execution_id))
    payload = ComparisonRequest(
        mode="companies",
        left_document_id="a", right_document_id="b", left_company_name="Company A",
        right_company_name="Company B", confirm_company_identity=True,
        period="FY 2024-25", scope="standalone",
    )
    response = comparison_routes.compare_documents(payload)
    assert response["status"] == "partial"
    assert response["comparison_count"] == 1
    assert response["comparisons"][0]["left"]["source"] == "report.pdf"
    assert response["comparisons"][0]["identity_status"] == "user_attested"
    assert response["warnings"]
    stored = comparison_routes.comparison_result(response["comparison_id"])
    cited = comparison_routes.comparison_evidence(response["comparison_id"])
    assert stored["document_ids"] == ["a", "b"]
    assert cited["evidence"][0]["left"]["page"] == 12


def test_eligible_document_endpoint_lists_only_backend_validated_results(monkeypatch):
    monkeypatch.setattr(comparison_routes, "list_executions", lambda: [
        {"execution_id": "ready", "filename": "ready.pdf", "validated_extraction": {"metrics": [metric()]}},
        {"execution_id": "empty", "filename": "empty.pdf", "validated_extraction": {"metrics": []}},
    ])
    response = comparison_routes.eligible_documents()
    assert [item["document_id"] for item in response["documents"]] == ["ready"]
    assert response["persistence"] == "sqlite"


def test_units_with_explicit_monetary_scale_are_normalized_with_traceability():
    result = compare_financial_results({
        "left": subject("A", [metric(value="1", unit="crore")]),
        "right": subject("B", [metric(value="100", unit="lakh")]),
    })
    row = result["comparisons"][0]
    assert row["absolute_change"] == "0"
    assert row["percentage_change"] == "0.00"
    assert row["unit_normalized"] is True
    assert row["left"]["unit"] == "crore" and row["right"]["unit"] == "lakh"


def test_negative_baseline_percentage_uses_absolute_denominator():
    result = compare_financial_results({
        "mode": "periods", "left": subject("A", [metric(value="-10", period="FY 2023-24"), metric(value="-5", period="FY 2024-25")]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    row = result["comparisons"][0]
    assert row["absolute_change"] == "5"
    assert row["percentage_change"] == "50.00"


def test_percentages_and_ratios_can_compare_without_applicable_currency():
    left = metric(name="profit_margin", value="10", unit="percent", currency=None)
    right = metric(name="profit_margin", value="12", unit="percent", currency=None)
    result = compare_financial_results({"left": subject("A", [left]), "right": subject("B", [right])})
    assert result["comparisons"][0]["currency"] is None
    assert result["comparisons"][0]["right_minus_left"] == "2"


def test_margin_ratio_is_safely_normalized_to_reported_percentage():
    left = subject("A", [metric(name="profit_margin", value="0.10", unit="ratio", currency=None, period="FY 2023-24")])
    right = subject("B", [metric(name="profit_margin", value="12", unit="percent", currency=None, period="FY 2024-25")])
    right["identity"]["company_name"] = "A"
    result = compare_financial_results({
        "mode": "periods", "left": left, "right": right,
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    row = result["comparisons"][0]
    assert row["unit_normalized"] is True
    assert row["absolute_change"] == "0.02"
    assert row["percentage_change"] == "20.00"


def test_eps_cannot_be_compared_as_a_monetary_total():
    result = compare_financial_results({
        "left": subject("A", [metric(name="eps", value="15", unit="crore")]),
        "right": subject("B", [metric(name="eps", value="20", unit="crore")]),
    })
    assert result["comparisons"] == []
    assert any(item["status"] == "unit_mismatch" for item in result["excluded_metrics"])


def test_company_identity_must_be_confirmed_before_numeric_company_comparison():
    left = subject("A", [metric()]); right = subject("B", [metric(value="120")])
    left["identity"]["human_confirmed"] = False
    result = compare_financial_results({"left": left, "right": right})
    assert result["comparisons"] == []
    assert any(item["status"] == "requires_human_review" for item in result["excluded_metrics"])


def test_period_comparison_requires_same_confirmed_company_across_two_reports():
    left = subject("report-a", [metric(value="100", period="FY 2023-24")])
    right = subject("report-b", [metric(value="120", period="FY 2024-25")])
    right["identity"]["company_name"] = "Different Company"
    result = compare_financial_results({
        "mode": "periods", "left": left, "right": right,
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    assert result["comparisons"] == []
    assert any(item["status"] == "requires_human_review" for item in result["excluded_metrics"])


def test_annual_trends_include_three_source_backed_periods():
    result = compare_financial_results({
        "mode": "periods",
        "left": subject("annual.pdf", [
            metric(value="80", period="FY 2022-23"),
            metric(value="90", period="FY 2023-24"),
            metric(value="100", period="FY 2024-25"),
        ]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
    })
    assert len(result["trends"]) == 1
    assert [point["value"] for point in result["trends"][0]["points"]] == ["80", "90", "100"]
    assert all(point["source"] == "report.pdf" and point["page"] == 12 for point in result["trends"][0]["points"])


def test_financial_chart_inputs_are_real_comparable_values_with_sign_units_periods_and_scope():
    metrics = []
    for period, revenue, investing in (
        ("FY 2023-24", "100", "-20"),
        ("FY 2024-25", "125", "-30"),
    ):
        metrics.extend([
            metric(value=revenue, period=period, evidence=f"Revenue {revenue} crore"),
            metric(name="investing_cash_flow", value=investing, period=period,
                   evidence=f"Investing cash flow {investing} crore"),
        ])
    result = compare_financial_results({
        "mode": "periods", "left": subject("annual.pdf", metrics),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
        "scope": "standalone",
    })
    rows = {row["metric"]: row for row in result["comparisons"]}
    assert str(rows["revenue"]["left"]["value"]) == "100"
    assert str(rows["revenue"]["right"]["value"]) == "125"
    assert rows["revenue"]["left"]["period"] == "FY 2023-24"
    assert rows["revenue"]["right"]["period"] == "FY 2024-25"
    assert rows["revenue"]["currency"] == "INR"
    assert rows["revenue"]["unit"] == "crore"
    assert rows["revenue"]["reporting_scope"] == "standalone"
    assert str(rows["investing_cash_flow"]["left"]["value"]) == "-20"
    assert str(rows["investing_cash_flow"]["right"]["value"]) == "-30"
    assert rows["investing_cash_flow"]["left"]["evidence"] == "Investing cash flow -20 crore"


def test_chart_comparison_has_no_zero_substitute_for_missing_metrics():
    result = compare_financial_results({
        "mode": "periods", "left": subject("annual.pdf", [metric(period="FY 2023-24")]),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25",
        "scope": "standalone",
    })
    assert result["comparisons"] == []
    assert all("value" not in item for item in result["excluded_metrics"])


def test_comparison_exposes_only_calculated_ratios_from_validated_source_metrics():
    metrics = []
    for period, revenue, profit, operating, debt, equity, current_assets, current_liabilities in (
        ("FY 2023-24", 100, 10, 20, 40, 20, 30, 15),
        ("FY 2024-25", 120, 15, 30, 50, 25, 40, 20),
    ):
        for name, value in (
            ("revenue", revenue), ("net_profit", profit), ("operating_profit", operating),
            ("total_debt", debt), ("shareholders_equity", equity),
            ("current_assets", current_assets), ("current_liabilities", current_liabilities),
        ):
            metrics.append(Metric(
                name=name, value=value, period=period, currency="INR", unit="crore",
                source="report.pdf", page=12, reporting_scope="standalone",
                evidence=f"{name} {value} crore",
            ).model_dump(mode="json"))
    calculations = [item.model_dump(mode="json") for item in _calculate([Metric.model_validate(item) for item in metrics])]
    result = compare_financial_results({
        "mode": "periods", "left": subject("report.pdf", metrics, calculations),
        "previous_period": "FY 2023-24", "current_period": "FY 2024-25", "scope": "standalone",
    })
    rows = {row["metric"]: row for row in result["comparisons"]}
    assert rows["profit_margin"]["left"]["value"] == 10
    assert rows["profit_margin"]["right"]["value"] == 12.5
    assert rows["profit_margin"]["unit"] == "percent"
    assert rows["operating_margin"]["right"]["value"] == 25
    assert rows["current_ratio"]["right"]["value"] == 2
    assert rows["current_ratio"]["unit"] == "ratio"
    assert rows["debt_to_equity_ratio"]["right"]["value"] == 2
    assert rows["profit_margin"]["left"]["cited_sources"][0]["page"] == 12
    assert "net_profit 10 crore" in rows["profit_margin"]["left"]["evidence"]


def test_comparison_api_returns_404_for_backend_missing_document(monkeypatch):
    monkeypatch.setattr(comparison_routes, "get_execution", lambda _execution_id: None)
    payload = ComparisonRequest(
        mode="companies", left_document_id="missing-a", right_document_id="missing-b",
        period="FY 2024-25",
    )
    with pytest.raises(HTTPException) as error:
        comparison_routes.compare_documents(payload)
    assert error.value.status_code == 404
