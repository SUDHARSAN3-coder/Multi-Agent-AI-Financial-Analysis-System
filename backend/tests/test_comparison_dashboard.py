from pathlib import Path

import pytest
from pydantic import ValidationError

from backend.main import app
from backend.schemas.comparison import ComparisonRequest


def test_comparison_api_routes_are_registered():
    paths = {route.path for route in app.routes}
    assert "/api/comparison/documents" in paths
    assert "/api/comparison/compare" in paths
    assert "/api/comparison/results/{comparison_id}" in paths
    assert "/api/comparison/results/{comparison_id}/evidence" in paths


@pytest.mark.parametrize("payload", [
    {"mode": "companies", "left_document_id": "one"},
    {"mode": "periods", "left_document_id": "one", "previous_period": "FY 2024", "current_period": "FY 2024"},
    {"mode": "unknown", "left_document_id": "one"},
])
def test_comparison_request_rejects_invalid_inputs(payload):
    with pytest.raises(ValidationError):
        ComparisonRequest.model_validate(payload)


def test_dashboard_switches_modes_and_uses_backend_document_ids_and_results():
    source = (Path(__file__).parents[2] / "frontend" / "index.html").read_text(encoding="utf-8")
    assert "Company vs Company" in source
    assert "Financial Year vs Financial Year" in source
    assert "comparisonFormChanged" in source
    assert "comparisonResult=null" in source
    assert "/api/comparison/documents" in source
    assert "left_document_id:leftId" in source
    assert "row.absolute_change" in source
    assert "row.left.evidence" in source
    assert "comparisonResult.insights" in source
    assert "No metrics met the comparison rules" in source
    assert "Math.random" not in source[source.index("function comparisonPage"):source.index("function renderAgentPage")]


def test_financial_dashboard_charts_are_driven_by_actual_comparison_api_values():
    source = (Path(__file__).parents[2] / "frontend" / "index.html").read_text(encoding="utf-8")
    chart_source = source[source.index("function comparisonChartSvg"):source.index("function renderComparisonOutput")]
    for metric in (
        "revenue", "operating_profit", "gross_profit", "net_profit", "employee_expenses",
        "finance_costs", "depreciation", "other_expenses", "total_assets", "total_liabilities",
        "shareholders_equity", "total_debt", "operating_cash_flow", "investing_cash_flow",
        "financing_cash_flow", "free_cash_flow", "current_ratio", "debt_to_equity_ratio",
        "return_on_assets", "return_on_equity",
    ):
        assert metric in chart_source
    assert "comparisonResult.comparisons" in chart_source
    assert "comparisonResult.trends" in chart_source
    assert "normalized_value" in chart_source
    assert "percentage_change" in chart_source
    assert "comparisonChartMode" in chart_source
    assert 'comparisonChartMode=\'percent\'' in source
    assert "Insufficient validated financial data to generate this chart." in chart_source
    assert "<title>${tooltip}</title>" in chart_source
    assert "row.left.value" in chart_source and "row.right.value" in chart_source
    assert "value<0?'#df6b73'" in chart_source
    assert "maxNegative" in chart_source and "baseline" in chart_source
    assert "year(a)-year(b)" in chart_source
    assert "INR" in chart_source or "unitLabel" in chart_source
    assert "Number(v)-Number" not in chart_source
