import json
from types import SimpleNamespace

import pytest

from backend.agents.extraction_agent import (
    Metric,
    _amount_tokens_without_periods,
    _candidate_pdf_sections,
    _contains_financial_value_candidate,
    _calculate,
    _apply_currency_to_result,
    _explicit_statement_currencies,
    _local_row_metrics,
    _statement_periods,
    _number_is_reported,
    _sections,
    calculate_growth,
    calculate_ratio,
    extract_financial_data,
    _sections,
)
from backend.agents.extraction_agent import clear_extraction_cache
from backend.services import groq_client
from backend.agents.validation_agent import validate_extraction


# Verbatim row/header excerpts captured from the uploaded Reliance Industries
# annual report PDF with PyMuPDF. Values and odd column/line breaks are retained.
ACTUAL_REPORT_PAGES = [
    ("annual.pdf", 57, None, """STANDALONE FINANCIAL STATEMENTS
(C in crore)
Notes
As at
31st March, 2025
As at
31st March, 2024
Assets
Total Assets
10,22,401
9,59,643
Balance Sheet
As at 31st March, 2025
(C in crore)
Notes
As at
31st March, 2025
As at
31st March, 2024
Borrowings
15
1,72,025
1,61,059
Total Liabilities
4,79,314
4,44,547"""),
    ("annual.pdf", 58, None, """STANDALONE FINANCIAL STATEMENTS
(C in crore)
Notes
2024-25
2023-24
Revenue from Operations
25
5,32,792
5,47,942
Profit for the Year
35,262
42,042
Statement of Profit and Loss
For the year ended 31st March, 2025"""),
    ("annual.pdf", 60, None, """STANDALONE FINANCIAL STATEMENTS
(C in crore)
2024-25
2023-24
A. Cash Flow from Operating Activities
Net Cash Flow from Operating Activities*
79,392
73,998
Net Cash Used in Investing Activities
(28,106)
(38,292)
C. Cash Flow From Financing Activities
Net Cash Used in Financing Activities
(38,063)
(27,465)
Statement of Cash Flows
For the year ended 31st March, 2025"""),
    ("annual.pdf", 99, None, """CONSOLIDATED FINANCIAL STATEMENTS
(C in crore)
As at
31st March, 2025
As at
31st March, 2024
Total Assets
19,50,121
17,55,986
Consolidated Balance Sheet
As at 31st March, 2025
Borrowings
16
2,36,899
2,22,712
Total Liabilities
9,40,495
8,30,198"""),
    ("annual.pdf", 100, None, """CONSOLIDATED FINANCIAL STATEMENTS
(C in crore)
Notes
2024-25
2023-24
Revenue from Operations
25
9,80,136
9,14,472
Profit for the year
81,309
79,020
Consolidated Statement of Profit and Loss
For the year ended 31st March, 2025"""),
    ("annual.pdf", 102, None, """CONSOLIDATED FINANCIAL STATEMENTS
(C in crore)
2024-25
2023-24
Net Cash Flow from Operating Activities *
1,78,703
1,58,788
Net Cash Flow used in Investing Activities
(1,37,535)
(1,13,581)
C. Cash Flow from Financing Activities
Net Cash Flow Used in Financing Activities
(31,891)
(16,646)
Consolidated Statement of Cash Flows
For the year ended 31st March, 2025"""),
]


class FakeCompletions:
    def __init__(self, payloads):
        self.payloads = iter(payloads)
        self.calls = 0
        self.requests = []

    def create(self, **kwargs):
        self.calls += 1
        self.requests.append(kwargs)
        payload = next(self.payloads)
        if isinstance(payload, Exception):
            raise payload
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(payload)))])


def fake_client(*payloads):
    return SimpleNamespace(chat=SimpleNamespace(completions=FakeCompletions(payloads)))


@pytest.fixture(autouse=True)
def clear_agent_cache(monkeypatch):
    clear_extraction_cache()
    groq_client._LIMITER.reset()
    monkeypatch.setenv("GROQ_TPM_LIMIT", "100000")
    monkeypatch.setenv("GROQ_SAFE_TOKEN_BUDGET", "80000")
    monkeypatch.setenv("GROQ_MAX_COMPLETION_TOKENS", "4000")
    monkeypatch.setenv("GROQ_REQUESTS_PER_MINUTE", "10000")
    yield
    clear_extraction_cache()
    groq_client._LIMITER.reset()


def test_calculations_handle_negative_and_zero_values():
    assert calculate_growth(-5, 10) == -150
    assert calculate_growth(10, 0) is None
    assert calculate_growth("NaN", 3) is None
    assert calculate_ratio(10, 4) == 2.5
    assert calculate_ratio(10, 0) is None


@pytest.mark.parametrize("value", ["25", "-25"])
def test_reporting_period_years_are_not_accepted_as_metric_values(value):
    from decimal import Decimal

    assert not _number_is_reported(Decimal(value), "Revenue and EBITDA growth for the Digital Services business in FY 2024-25 were")
    assert not _number_is_reported(Decimal(value), "Revenue of Oil to Chemicals for FY25")


def test_quarter_label_number_is_not_accepted_but_amount_is():
    from decimal import Decimal

    assert not _number_is_reported(Decimal("1"), "Revenue Q1 FY2025")
    assert _number_is_reported(Decimal("25"), "Revenue INR 25 crore, Q1 FY2025")


def test_period_year_is_removed_but_actual_financial_amount_remains():
    tokens = [match.group(0) for match in _amount_tokens_without_periods("Revenue INR 25 crore (FY 2024-25)")]
    assert tokens == ["25"]
    assert _contains_financial_value_candidate("Revenue INR 25 crore (FY 2024-25)")
    assert not _contains_financial_value_candidate("Revenue of Oil to Chemicals for FY25")


def test_local_extraction_does_not_parse_fiscal_year_suffix_as_revenue():
    metrics, residual = _local_row_metrics([
        ("annual.pdf", 8, None, "Revenue and EBITDA growth for the Digital Services business in FY 2024-25 were"),
        ("annual.pdf", 40, None, "Revenue of Oil to Chemicals for FY25"),
    ])
    assert metrics == []
    assert len(residual) == 2


def test_actual_pdf_statement_pages_are_detected_and_narrative_pages_are_excluded():
    sections = ACTUAL_REPORT_PAGES + [
        ("annual.pdf", 8, None, "Revenue and EBITDA growth for the Digital Services business in FY 2024-25 were 15.9% and 14.7% Y-o-Y."),
    ]
    selected = _candidate_pdf_sections(sections)
    assert [section[1] for section in selected] == [57, 58, 60, 99, 100, 102]


def test_three_financial_years_are_preserved_and_sorted_as_reported():
    text = """STANDALONE FINANCIAL STATEMENTS
(₹ in crore)
2022-23
2023-24
2024-25
Revenue from Operations
100
120
150
Statement of Profit and Loss"""
    assert _statement_periods(text) == ["FY 2022-23", "FY 2023-24", "FY 2024-25"]
    metrics, _ = _local_row_metrics([("three-years.pdf", 31, None, text)], {31: "INR"})
    assert [(metric.period, metric.value) for metric in metrics] == [
        ("FY 2022-23", 100), ("FY 2023-24", 120), ("FY 2024-25", 150),
    ]
    assert all(metric.currency == "INR" and metric.unit == "crore" for metric in metrics)


def test_three_balance_sheet_dates_are_retained_as_distinct_periods():
    text = """CONSOLIDATED FINANCIAL STATEMENTS
(₹ in crore)
As at 31st March, 2023
As at 31st March, 2024
As at 31st March, 2025
Total Assets
300
340
380
Balance Sheet"""
    assert _statement_periods(text) == [
        "As at 31st March, 2023", "As at 31st March, 2024", "As at 31st March, 2025",
    ]


def test_local_expense_category_rows_keep_their_reported_definitions():
    text = """STANDALONE FINANCIAL STATEMENTS
(₹ in crore)
2024-25
2023-24
Employee Benefits Expense
100
90
Finance Costs
20
18
Depreciation and Amortisation
12
10
Other Expenses
30
28
Statement of Profit and Loss"""
    metrics, _ = _local_row_metrics([("expenses.pdf", 44, None, text)], {44: "INR"})
    found = {(metric.name, metric.period): metric.value for metric in metrics}
    assert found == {
        ("employee_expenses", "FY 2024-25"): 100,
        ("employee_expenses", "FY 2023-24"): 90,
        ("finance_costs", "FY 2024-25"): 20,
        ("finance_costs", "FY 2023-24"): 18,
        ("depreciation", "FY 2024-25"): 12,
        ("depreciation", "FY 2023-24"): 10,
        ("other_expenses", "FY 2024-25"): 30,
        ("other_expenses", "FY 2023-24"): 28,
    }


def test_local_note_column_accepts_parenthetical_note_references_without_reading_them_as_values():
    text = """STANDALONE FINANCIAL STATEMENTS
(₹ crore)
Notes
2024-25
2023-24
Other expenses
15(b)
30,481
28,900
Statement of Profit and Loss"""
    metrics, _ = _local_row_metrics([("tcs.pdf", 253, None, text)], {253: "INR"})
    found = [(metric.value, metric.period, metric.name) for metric in metrics]
    assert found == [(30481, "FY 2024-25", "other_expenses"), (28900, "FY 2023-24", "other_expenses")]


def test_local_rows_are_limited_to_their_statement_type():
    income = ("annual.pdf", 10, None, """STANDALONE FINANCIAL STATEMENTS
(₹ in crore)
2024-25
2023-24
Profit for the Year
50
40
Finance Costs
10
9
Statement of Profit and Loss""")
    cash_flow = ("annual.pdf", 11, None, """STANDALONE FINANCIAL STATEMENTS
(₹ in crore)
2024-25
2023-24
Profit for the Year
50
40
Finance Costs
10
9
Net Cash Flow from Operating Activities
20
18
Statement of Cash Flows""")
    metrics, _ = _local_row_metrics([income, cash_flow], {10: "INR", 11: "INR"})
    assert {(metric.name, metric.page) for metric in metrics} == {
        ("net_profit", 10), ("net_profit", 10),
        ("finance_costs", 10), ("finance_costs", 10),
        ("operating_cash_flow", 11), ("operating_cash_flow", 11),
    }


def test_actual_pdf_split_table_rows_yield_only_explicit_metrics_and_provenance():
    selected = _candidate_pdf_sections(ACTUAL_REPORT_PAGES)
    metrics, _ = _local_row_metrics(selected)
    observed = {
        (metric.name, metric.page, metric.period): metric.value
        for metric in metrics
    }
    assert observed[("revenue", 58, "FY 2024-25")] == 532792
    assert observed[("revenue", 58, "FY 2023-24")] == 547942
    assert observed[("net_profit", 58, "FY 2024-25")] == 35262
    assert observed[("operating_cash_flow", 60, "FY 2024-25")] == 79392
    assert observed[("investing_cash_flow", 60, "FY 2024-25")] == -28106
    assert observed[("financing_cash_flow", 102, "FY 2023-24")] == -16646
    assert observed[("total_assets", 57, "As at 31st March, 2025")] == 1022401
    assert observed[("total_liabilities", 99, "As at 31st March, 2024")] == 830198
    assert not any(metric.name == "total_debt" for metric in metrics)

    revenue = next(metric for metric in metrics if metric.name == "revenue" and metric.page == 58)
    assert revenue.source == "annual.pdf"
    assert revenue.unit == "crore"
    assert revenue.currency is None  # The extracted glyph is `(C in crore)`, not an explicit currency code.
    assert "Revenue from Operations\n25\n5,32,792\n5,47,942" == revenue.evidence

    document = {
        "filename": "annual.pdf",
        "pages": [{"page": page, "text": text} for _, page, _, text in ACTUAL_REPORT_PAGES],
    }
    validation = validate_extraction(
        {"status": "success", "metrics": [metric.model_dump(mode="json") for metric in metrics]},
        document,
    )
    assert validation["checked_metrics"] == len(metrics)
    assert validation["rejected_metrics"] == []


def test_actual_statement_font_evidence_applies_inr_to_all_28_local_metrics():
    document = {
        "filename": "annual.pdf",
        "pages": [{
            "page": page,
            "text": text,
            "currency_headings": [{
                "currency": "INR", "symbol": "₹", "unit": "crore",
                "font_evidence": "ITFRupee", "source_text": "(C in crore)",
            }],
        } for _, page, _, text in ACTUAL_REPORT_PAGES],
    }
    currency_by_page = _explicit_statement_currencies(document)
    metrics, _ = _local_row_metrics(_candidate_pdf_sections(_sections(document)), currency_by_page)

    assert len(metrics) == 28
    assert {metric.currency for metric in metrics} == {"INR"}
    assert {metric.unit for metric in metrics} == {"crore"}
    values_before_currency = {
        (metric.name, metric.value, metric.period, metric.page, metric.unit, metric.evidence)
        for metric in _local_row_metrics(_candidate_pdf_sections(_sections(document)))[0]
    }
    values_after_currency = {
        (metric.name, metric.value, metric.period, metric.page, metric.unit, metric.evidence)
        for metric in metrics
    }
    assert values_after_currency == values_before_currency


def test_missing_or_ambiguous_statement_currency_heading_stays_unknown():
    page = next(item for item in ACTUAL_REPORT_PAGES if item[1] == 58)
    missing = {"filename": "annual.pdf", "pages": [{"page": page[1], "text": page[3]}]}
    assert _explicit_statement_currencies(missing) == {}

    ambiguous = {"filename": "annual.pdf", "pages": [{
        "page": page[1], "text": page[3],
        "currency_headings": [
            {"currency": "INR", "symbol": "₹", "unit": "crore"},
            {"currency": "USD", "symbol": "USD", "unit": "crore"},
        ],
    }]}
    assert _explicit_statement_currencies(ambiguous) == {}
    metrics, _ = _local_row_metrics(
        _candidate_pdf_sections(_sections(ambiguous)),
        _explicit_statement_currencies(ambiguous),
    )
    assert metrics
    assert all(metric.currency is None for metric in metrics)


def test_currency_enrichment_does_not_mutate_cached_result_object():
    cached = {
        "metrics": [{"name": "revenue", "value": "532792", "page": 58, "currency": None}],
        "calculations": [{"sources": [{"name": "revenue", "page": 58, "currency": None}]}],
    }
    result = json.loads(json.dumps(cached))
    _apply_currency_to_result(result, {58: "INR"})
    assert result["metrics"][0]["currency"] == "INR"
    assert result["calculations"][0]["sources"][0]["currency"] == "INR"
    assert cached["metrics"][0]["currency"] is None
    assert cached["calculations"][0]["sources"][0]["currency"] is None


def test_extract_metrics_calculations_and_page_provenance():
    first = "STANDALONE FINANCIAL STATEMENTS\nFY 2023 Revenue INR 100 crore; Net profit INR 10 crore; Total debt INR 20 crore; Shareholders equity INR 10 crore; Current assets INR 30 crore; Current liabilities INR 15 crore."
    second = "STANDALONE FINANCIAL STATEMENTS\nFY 2024 Revenue INR 125 crore; Net profit INR 15 crore."
    client = fake_client({"metrics": [
            {"name": "revenue", "value": "100", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 100 crore"},
            {"name": "net_profit", "value": "10", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Net profit INR 10 crore"},
            {"name": "total_debt", "value": "20", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Total debt INR 20 crore"},
            {"name": "shareholders_equity", "value": "10", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Shareholders equity INR 10 crore"},
            {"name": "current_assets", "value": "30", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Current assets INR 30 crore"},
            {"name": "current_liabilities", "value": "15", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Current liabilities INR 15 crore"},
            {"name": "eps", "value": "999", "period": "FY 2023", "currency": "INR", "unit": "per share", "evidence": "Invented evidence not in source"},
            {"name": "gross_profit", "value": "999", "period": "FY 2023", "currency": "INR", "unit": "crore", "evidence": "Net profit INR 10 crore"},
            {"name": "revenue", "value": "125", "period": "FY 2024", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 125 crore", "section_id": 1},
            {"name": "net_profit", "value": "15", "period": "FY 2024", "currency": "INR", "unit": "crore", "evidence": "Net profit INR 15 crore", "section_id": 1},
        ]})
    result = extract_financial_data({"filename": "annual.pdf", "pages": [
        {"page": 2, "text": first}, {"page": 14, "text": second},
    ]}, client=client)

    assert result["status"] == "success"
    assert len(result["metrics"]) == 8
    revenue = next(m for m in result["metrics"] if m["name"] == "revenue" and m["period"] == "FY 2023")
    assert revenue["source"] == "annual.pdf" and revenue["page"] == 2
    assert revenue["currency"] == "INR" and revenue["unit"] == "crore"
    assert result["review_metrics"] == []
    assert "Revenue INR 100 crore" in revenue["evidence"]
    assert "eps" in result["missing_metrics"]
    calculated = {(item["name"], item["period"]): item["value"] for item in result["calculations"]}
    assert calculated[("profit_margin", "FY 2023")] == "10.00"
    assert calculated[("debt_to_equity", "FY 2023")] == "2.0000"
    assert calculated[("current_ratio", "FY 2023")] == "2.0000"
    assert calculated[("revenue_growth", "FY 2024")] == "25.00"
    assert calculated[("net_profit_growth", "FY 2024")] == "50.00"
    assert client.chat.completions.calls == 0


def test_extraction_rejects_empty_source_and_reports_invalid_response():
    with pytest.raises(ValueError, match="No extracted document text"):
        extract_financial_data({"filename": "empty.csv", "content": "  "}, client=fake_client())
    with pytest.raises(ValueError, match="invalid JSON"):
        extract_financial_data({"filename": "bad.csv", "content": "Revenue 10 FY 2024"}, client=SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_: SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="not json"))]
            )))
        ))


def test_extraction_rejects_response_without_choices():
    no_choices = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
        create=lambda **_: SimpleNamespace(choices=[])
    )))
    with pytest.raises(ValueError, match="no response choices"):
        extract_financial_data({"filename": "bad.csv", "content": "FY 2024 Revenue 10"}, client=no_choices)


def test_sheet_provenance_and_mismatched_units_skip_ratios():
    client = fake_client({"metrics": [
        {"name": "current_assets", "value": 20, "period": "FY 2024", "currency": "USD", "unit": "million", "evidence": "Current assets USD 20 million"},
        {"name": "current_liabilities", "value": 10, "period": "FY 2024", "currency": "USD", "unit": "thousand", "evidence": "Current liabilities USD 10 thousand"},
    ]})
    result = extract_financial_data({"filename": "statements.xlsx", "sheets": [{"sheet_name": "Balance Sheet", "rows": [
        ["Current assets USD 20 million"], ["Current liabilities USD 10 thousand"],
    ]}]}, client=client)
    assert all(metric["sheet"] == "Balance Sheet" for metric in result["metrics"])
    assert not result["calculations"]


def test_currency_and_unit_are_not_inferred_when_absent_from_source():
    client = fake_client({"metrics": [
        {"name": "revenue", "value": 120, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue 120"},
    ]})
    result = extract_financial_data({"filename": "report.csv", "content": "FY 2025 Revenue 120"}, client=client)
    metric = result["metrics"][0]
    assert metric["value"] == "120"
    assert metric["currency"] is None
    assert metric["unit"] is None


def test_missing_units_prevent_ratio_and_growth_calculations():
    client = fake_client(
        {"metrics": [
            {"name": "revenue", "value": 100, "period": "FY 2024", "currency": None, "unit": None, "evidence": "Revenue 100"},
            {"name": "net_profit", "value": 10, "period": "FY 2024", "currency": None, "unit": None, "evidence": "Net profit 10"},
            {"name": "revenue", "value": 120, "period": "FY 2025", "currency": None, "unit": None, "evidence": "Revenue 120", "section_id": 1},
            ]},
    )
    result = extract_financial_data({"filename": "report.pdf", "pages": [
        {"page": 1, "text": "FY 2024 Revenue 100; Net profit 10"},
        {"page": 2, "text": "FY 2025 Revenue 120"},
    ]}, client=client)
    assert not result["calculations"]


def test_reporting_period_requires_reported_quarter():
    client = fake_client({"metrics": [
        {"name": "revenue", "value": 120, "period": "Q3 FY 2025", "currency": None, "unit": None, "evidence": "Revenue 120"},
    ]})
    result = extract_financial_data({"filename": "report.csv", "content": "FY 2025 Revenue 120"}, client=client)
    assert result["metrics"] == []
    assert "response_format" not in client.chat.completions.requests[0]


def test_empty_period_is_normalized_only_when_source_has_one_reporting_year_and_inr_units_are_canonical():
    client = fake_client({"metrics": [{
        "name": "revenue", "value": 12, "period": "", "currency": "₹", "unit": "lakhs",
        "section_id": 0, "evidence": "Revenue ₹ 12 lakhs",
    }]})
    result = extract_financial_data({"filename": "report.pdf", "pages": [{
        "page": 7, "text": "Financial year ended 31 March 2025; Revenue ₹ 12 lakhs",
    }]}, client=client)
    metric = result["metrics"][0]
    assert metric["period"] == "FY 2025"
    assert metric["currency"] == "INR"
    assert metric["unit"] == "lakh"
    assert metric["source"] == "report.pdf" and metric["page"] == 7
    assert result["review_metrics"] == []
    assert client.chat.completions.calls == 0


def test_ambiguous_period_is_retained_for_review_not_silently_dropped():
    client = fake_client({"metrics": [{
        "name": "revenue", "value": 12, "period": "", "currency": "INR", "unit": "crore",
        "section_id": 0, "evidence": "Revenue INR 12 crore",
    }]})
    result = extract_financial_data({"filename": "report.pdf", "pages": [{
        "page": 4, "text": "FY 2024 Revenue INR 10 crore; FY 2025 Revenue INR 12 crore",
    }]}, client=client)
    assert {(item["period"], item["value"]) for item in result["metrics"]} == {
        ("FY 2024", "10"), ("FY 2025", "12"),
    }
    assert result["review_metrics"] == []
    assert client.chat.completions.calls == 0


def test_ambiguous_page_location_is_reported_for_review():
    client = fake_client({"metrics": [{
        "name": "revenue", "value": 12, "period": "FY 2025", "currency": "INR", "unit": "crore",
        "evidence": "FY 2025 Revenue INR 12 crore",
    }]})
    result = extract_financial_data({"filename": "report.pdf", "pages": [
        {"page": 4, "text": "FY 2025 Revenue INR 12 crore"},
        {"page": 9, "text": "FY 2025 Revenue INR 12 crore"},
    ]}, client=client)
    assert result["metrics"] == []
    assert result["review_metrics"][0]["review_reason"] == "ambiguous_source_location"
    assert {item["page"] for item in result["review_metrics"][0]["candidate_sources"]} == {4, 9}
    assert "revenue" in result["missing_metrics"]


def test_conflicting_same_period_values_are_not_used_in_ratios():
    client = fake_client({"metrics": [
            {"name": "revenue", "value": 100, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue 100 crore INR"},
            {"name": "net_profit", "value": 10, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Net profit 10 crore INR"},
            {"name": "revenue", "value": 120, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue 120 crore INR", "section_id": 1},
        ]})
    result = extract_financial_data({"filename": "report.pdf", "pages": [
        {"page": 2, "text": "STANDALONE FINANCIAL STATEMENTS\nFY 2025 Revenue 100 crore INR; Net profit 10 crore INR"},
        {"page": 3, "text": "STANDALONE FINANCIAL STATEMENTS\nFY 2025 Revenue 120 crore INR"},
    ]}, client=client)
    assert len([m for m in result["metrics"] if m["name"] == "revenue"]) == 2
    assert not any(c["name"] == "profit_margin" for c in result["calculations"])


def test_growth_compares_matching_annual_periods_and_supports_short_fiscal_years():
    client = fake_client({"metrics": [
            {"name": "revenue", "value": 100, "period": "FY 24", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 100 crore"},
            {"name": "revenue", "value": 80, "period": "Q1 FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 80 crore", "section_id": 1},
            {"name": "revenue", "value": 120, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 120 crore", "section_id": 2},
        ]})
    result = extract_financial_data({"filename": "report.pdf", "pages": [
        {"page": 1, "text": "STANDALONE FINANCIAL STATEMENTS\nFY 24 Revenue INR 100 crore"},
        {"page": 2, "text": "STANDALONE FINANCIAL STATEMENTS\nQ1 FY 2025 Revenue INR 80 crore"},
        {"page": 3, "text": "STANDALONE FINANCIAL STATEMENTS\nFY 2025 Revenue INR 120 crore"},
    ]}, client=client)
    growth = [item for item in result["calculations"] if item["name"] == "revenue_growth"]
    assert [(item["period"], item["value"]) for item in growth] == [("FY 2025", "20.00")]


def test_content_hash_cache_reuses_extraction_and_relabels_source():
    payload = {"metrics": [
        {"name": "revenue", "value": 100, "period": "FY 2025", "currency": "INR", "unit": "crore", "evidence": "Revenue INR 100 crore"},
    ]}
    first_client = fake_client(payload)
    source = {"filename": "first.pdf", "pages": [{"page": 1, "text": "FY 2025 Revenue INR 100 crore"}]}
    first = extract_financial_data(source, client=first_client)
    second_client = fake_client()
    second = extract_financial_data({**source, "filename": "second.pdf"}, client=second_client)
    assert first_client.chat.completions.calls == 0  # Simple, unambiguous row parsed locally.
    assert second_client.chat.completions.calls == 0
    assert second["cache_hit"] is True
    assert second["source"] == "second.pdf"
    assert second["metrics"][0]["source"] == "second.pdf"


def test_partial_retry_reuses_successful_batch_and_only_retries_failed_batch(monkeypatch):
    from backend.agents import extraction_agent

    monkeypatch.setattr(extraction_agent, "MAX_BATCH_CHARS", 50)
    source = {"filename": "annual.pdf", "pages": [
        {"page": 1, "text": "FY 2025 Revenue INR 100 crore prior INR 90 crore " + ("a " * 20)},
        {"page": 2, "text": "FY 2025 Net profit INR 10 crore prior INR 8 crore " + ("b " * 20)},
    ]}
    first_client = fake_client({"metrics": []}, RuntimeError("temporary provider error"))
    first = extract_financial_data(source, client=first_client)
    assert first["status"] == "partial"
    assert first_client.chat.completions.calls == 2

    retry_client = fake_client({"metrics": []})
    retried = extract_financial_data(source, client=retry_client)
    assert retry_client.chat.completions.calls == 1
    assert retried["status"] == "success"


def test_429_fails_over_without_marking_unstarted_batches_as_skipped(monkeypatch):
    from backend.agents import extraction_agent
    monkeypatch.setenv("MARKETPULSE_EXTRACTION_WORKERS", "1")

    class Provider429(Exception):
        status_code = 429

    monkeypatch.setattr(extraction_agent, "MAX_BATCH_CHARS", 10)
    source = {"filename": "annual.pdf", "pages": [
        {"page": page, "text": f"FY 2025 Revenue INR {100 + page} crore prior INR {90 + page} crore"}
        for page in range(1, 4)
    ]}
    first_metric = {
        "name": "revenue", "value": 101, "period": "FY 2025", "currency": "INR",
        "unit": "crore", "section_id": 0,
        "evidence": "FY 2025 Revenue INR 101 crore prior INR 91 crore",
    }
    client = fake_client({"metrics": [first_metric]}, Provider429("rate limited"), {"metrics": []})
    result = extract_financial_data(source, client=client)

    assert client.chat.completions.calls == 2
    assert result["status"] == "partial"
    assert len(result["metrics"]) == 1
    assert result["metrics"][0]["page"] == 1
    assert len(result["failed_sections"]) == 2
    assert {item["page"] for item in result["failed_sections"]} == {2, 3}
    assert all("Not attempted after provider rejection" not in item["error"] for item in result["failed_sections"])


def test_http_400_stops_without_retry_and_preserves_local_metrics():
    class BadRequest400(Exception):
        status_code = 400

    source = {"filename": "annual.pdf", "pages": [
        {"page": 1, "text": "FY 2025 Revenue INR 101 crore"},
        {"page": 2, "text": "FY 2025 Net profit INR 11 crore prior INR 9 crore"},
        {"page": 3, "text": "FY 2025 Total debt INR 12 crore prior INR 10 crore"},
    ]}
    client = fake_client(BadRequest400("provider rejected response_format"), {"metrics": []})
    result = extract_financial_data(source, client=client)

    assert client.chat.completions.calls == 1
    assert result["status"] == "partial"
    assert len(result["failed_sections"]) == 2
    assert len(result["metrics"]) == 1


def test_relevant_pdf_pages_are_grouped_and_second_pass_uses_cache():
    source = {"filename": "annual.pdf", "pages": [
        {"page": page, "text": f"FY 2025 FY 2024 Revenue INR {page} crore INR {page - 1} crore"}
        for page in range(1, 21)
    ] + [
        {"page": page, "text": f"Management discussion and outlook text {page} " * 20}
        for page in range(21, 81)
    ]}
    first_client = fake_client(*([{"metrics": []}] * 10))
    first = extract_financial_data(source, client=first_client)
    second_client = fake_client()
    second = extract_financial_data(source, client=second_client)

    assert first_client.chat.completions.calls < 20  # Grouped requests, not a call per financial page.
    assert second_client.chat.completions.calls == 0
    assert second["cache_hit"] is True


def test_batch_failure_keeps_results_from_successful_batches():
    page_texts = [
        f"FY 2025 Revenue INR {index + 1} crore prior INR {index} crore " + ("text " * 2200)
        for index in range(4)
    ]
    client = fake_client(
        {"metrics": [{
            "name": "revenue", "value": 1, "period": "FY 2025", "currency": "INR",
            "unit": "crore", "section_id": 0, "evidence": "Revenue INR 1 crore",
        }]},
        RuntimeError("second batch failed"),
        *([{"metrics": []}] * 20),
    )
    result = extract_financial_data({"filename": "large.pdf", "pages": [
        {"page": index + 1, "text": text} for index, text in enumerate(page_texts)
    ]}, client=client)
    assert result["status"] == "partial"
    assert len(result["metrics"]) == 1
    assert result["metrics"][0]["page"] == 1
    assert result["failed_sections"]
    assert client.chat.completions.calls > 2


def test_r_and_d_expenditure_narrative_is_not_selected_as_expenses():
    page76 = ("annual.pdf", 76, None,
              "FY 2025 R&D expenditure 202; Total R&D and innovation expenditure 2,546 crore")
    assert _candidate_pdf_sections([page76]) == []
    metrics, _ = _local_row_metrics([page76])
    assert not any(metric.name == "expenses" for metric in metrics)


def test_accrued_expenses_in_payables_note_is_not_selected_as_expenses():
    page135 = ("annual.pdf", 135, None,
               "FY 2025 The accounts payable days do not take into consideration accrued expenses of 6,252 crore.")
    assert _candidate_pdf_sections([page135]) == []
    metrics, _ = _local_row_metrics([page135])
    assert not any(metric.name == "expenses" for metric in metrics)


def test_actual_financial_statement_expenses_row_is_extracted_with_normalized_pdf_digits():
    from backend.agents.extraction_agent import _is_financial_statement_table

    text = """Consolidated Statement of Profit and Loss
(` crore)
No te
Y ear en d ed
Marc h 31, 2025
Y ear en d ed
Marc h 31, 2024
Revenue from operations
12
2,55,32ϰ
2,ϰ0,893
TOTAL EXPENSES
1, 93, 955
1, 82, 360"""
    assert _is_financial_statement_table(text)
    metrics, _ = _local_row_metrics([("annual.pdf", 181, None, text)], {181: "INR"})
    expenses = [metric for metric in metrics if metric.name == "expenses"]
    assert [(str(m.value), m.period, m.reporting_scope, m.currency, m.unit) for m in expenses] == [
        ("193955", "FY 2025", "consolidated", "INR", "crore"),
        ("182360", "FY 2024", "consolidated", "INR", "crore"),
    ]
    assert "1, 93, 955" in expenses[0].evidence


def test_ratios_do_not_combine_standalone_and_consolidated_inputs():
    revenue = Metric(name="revenue", value=100, period="FY 2025", currency="INR", unit="crore",
                     reporting_scope="consolidated", source="annual.pdf", page=1, evidence="Revenue 100")
    profit = Metric(name="net_profit", value=10, period="FY 2025", currency="INR", unit="crore",
                    reporting_scope="standalone", source="annual.pdf", page=2, evidence="Net profit 10")
    assert _calculate([revenue, profit]) == []


def test_eps_tax_adjustment_is_not_classified_as_actual_eps():
    from backend.agents.extraction_agent import _metric_concept_supported

    adjustment = "This has resulted in a positive impact on the Basic and Diluted EPS by ₹1.03"
    assert not _metric_concept_supported("eps", adjustment, adjustment)


def test_actual_eps_statement_row_is_supported():
    from backend.agents.extraction_agent import _metric_concept_supported

    statement = """STANDALONE STATEMENT OF PROFIT AND LOSS
(In ₹ crore, except per equity share data)
Year ended March 31, 2025
Year ended March 31, 2024
Basic earnings per share (in ₹)
61.58
64.50"""
    evidence = "Basic earnings per share (in ₹)\n61.58"
    assert _metric_concept_supported("eps", evidence, statement)


def test_infosys_standalone_crore_values_inherit_heading_and_indian_number_format():
    text = """STANDALONE STATEMENT OF PROFIT AND LOSS
(In ₹ crore, except equity share and per equity share data)
Year ended March 31, 2025
Year ended March 31, 2024
Revenue from Operations
1,36,592
1,28,933
Profit for the Year
25,568
27,234"""
    metrics, _ = _local_row_metrics([("infosys.pdf", 196, None, text)], {196: "INR"})
    by_fact = {(metric.name, metric.period): metric for metric in metrics}
    assert by_fact[("revenue", "FY 2025")].value == 136592
    assert by_fact[("revenue", "FY 2024")].value == 128933
    assert by_fact[("net_profit", "FY 2025")].value == 25568
    assert by_fact[("net_profit", "FY 2024")].value == 27234
    assert all(metric.currency == "INR" and metric.unit == "crore" for metric in metrics)
    assert all(metric.reporting_scope == "standalone" for metric in metrics)


def test_standalone_and_consolidated_statement_scopes_remain_separate():
    from backend.agents.extraction_agent import _statement_scope

    standalone = "STANDALONE STATEMENT OF PROFIT AND LOSS\nRevenue 100"
    consolidated = "CONSOLIDATED STATEMENT OF PROFIT AND LOSS\nRevenue 120"
    narrative = "Revenue growth commentary with no formal statement title"
    assert _statement_scope(standalone) == "standalone"
    assert _statement_scope(consolidated) == "consolidated"
    assert _statement_scope(narrative) is None


def test_conflicting_metric_values_are_flagged_for_review():
    text = "FY 2025 Revenue 100 crore\nFY 2025 Revenue 110 crore"
    client = fake_client({"metrics": [
        {"name": "revenue", "value": "100", "period": "FY 2025", "currency": "INR", "unit": "crore",
         "section_id": 0, "evidence": "Revenue 100 crore"},
        {"name": "revenue", "value": "110", "period": "FY 2025", "currency": "INR", "unit": "crore",
         "section_id": 0, "evidence": "Revenue 110 crore"},
    ]})
    result = extract_financial_data({"filename": "conflict.pdf", "pages": [{"page": 12, "text": text}]}, client=client)
    assert any(item["review_reason"] == "conflicting_metric_values" for item in result["review_metrics"])


def test_http_200_malformed_json_has_safe_diagnostic():
    from backend.services.groq_client import safe_error_summary

    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **_: SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="not json"))]
    ))))
    with pytest.raises(ValueError) as error:
        extract_financial_data({"filename": "bad.csv", "content": "FY 2025 Revenue 100"}, client=client)
    assert "HTTP 200: extraction response malformed json" in safe_error_summary(error.value)


def test_http_200_schema_failure_has_safe_diagnostic():
    from backend.services.groq_client import safe_error_summary
    client = fake_client({"items": []})
    with pytest.raises(ValueError) as error:
        extract_financial_data({"filename": "bad.csv", "content": "FY 2025 Revenue 100"}, client=client)
    assert "schema validation failure" in safe_error_summary(error.value)


@pytest.mark.parametrize(("content", "finish_reason", "diagnostic"), [
    ("{not json}", "stop", "malformed_json"),
    ('{"metrics": [', "stop", "truncated_json"),
    ("", "stop", "empty_content"),
    ('{"items": []}', "stop", "schema_validation_failure"),
    ('{"metrics": [', "length", "truncated_json"),
])
def test_http_200_response_failure_categories_are_safe_and_single_attempt(content, finish_reason, diagnostic):
    from backend.agents.extraction_agent import ResponseDiagnosticError, _extract_batch
    from backend.services.groq_client import safe_error_summary

    class FakeCompletions:
        calls = 0
        def create(self, **_kwargs):
            self.calls += 1
            return SimpleNamespace(choices=[SimpleNamespace(
                finish_reason=finish_reason,
                message=SimpleNamespace(content=content),
            )])

    completions = FakeCompletions()
    client = SimpleNamespace(chat=SimpleNamespace(completions=completions))
    fragments = [{"section_id": 0, "filename": "safe.pdf", "page": 1, "sheet": None,
                  "text": "FY 2025 Revenue 100 crore"}]
    with pytest.raises(ResponseDiagnosticError) as error:
        _extract_batch(client, "test-model", fragments)
    summary = safe_error_summary(error.value)
    assert error.value.safe_diagnostic == diagnostic
    assert "content_chars=" in summary
    assert "FY 2025 Revenue" not in summary
    assert "not json" not in summary
    assert completions.calls == 1


def test_oversized_extraction_batch_is_split_and_retried():
    class TooLarge(Exception):
        status_code = 413

    client = fake_client(
        TooLarge("Request too large: tokens per minute exceeded; reduce your message size"),
        {"metrics": []},
        {"metrics": []},
    )
    from backend.agents.extraction_agent import _extract_batch_adaptive

    fragments = [
        {"section_id": index, "filename": "report.pdf", "page": index + 1,
         "sheet": None, "text": f"source page {index + 1}"}
        for index in range(2)
    ]
    metrics, failures, successes = _extract_batch_adaptive(client, "test-model", fragments)

    assert metrics == []
    assert failures == []
    assert successes == 2
    assert client.chat.completions.calls == 3


def _install_truncated_then_valid_ai_responses(monkeypatch):
    from backend.agents.extraction_agent import ResponseDiagnosticError
    import backend.agents.extraction_agent as extraction_agent

    responses = iter([
        ResponseDiagnosticError("truncated_json", content_chars=1500, finish_reason="length"),
        SimpleNamespace(choices=[SimpleNamespace(
            finish_reason="stop", message=SimpleNamespace(content='{"metrics": []}')
        )]),
        SimpleNamespace(choices=[SimpleNamespace(
            finish_reason="stop", message=SimpleNamespace(content='{"metrics": []}')
        )]),
    ])
    calls = {"count": 0}

    def fake_ai_completion(_client, _operation, **_kwargs):
        calls["count"] += 1
        result = next(responses)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(extraction_agent, "ai_completion", fake_ai_completion)
    return calls


def test_truncated_json_extraction_batch_is_split_and_retried(monkeypatch):
    from backend.agents.extraction_agent import _extract_batch_adaptive

    calls = _install_truncated_then_valid_ai_responses(monkeypatch)
    fragments = [
        {"section_id": index, "filename": "report.pdf", "page": index + 1,
         "sheet": None, "text": f"source page {index + 1} with financial statement data"}
        for index in range(2)
    ]

    metrics, failures, successes = _extract_batch_adaptive(None, "test-model", fragments)

    assert metrics == []
    assert failures == []
    assert successes == 2
    assert calls["count"] == 3


def test_truncated_json_single_large_fragment_is_split_and_retried(monkeypatch):
    from backend.agents.extraction_agent import _extract_batch_adaptive

    calls = _install_truncated_then_valid_ai_responses(monkeypatch)
    fragments = [{
        "section_id": 0, "filename": "report.pdf", "page": 1, "sheet": None,
        "text": "Revenue and expenses. " * 40,
    }]

    metrics, failures, successes = _extract_batch_adaptive(None, "test-model", fragments)

    assert metrics == []
    assert failures == []
    assert successes == 2
    assert calls["count"] == 3


def test_token_estimator_splits_before_sending_to_stay_inside_configured_budget(monkeypatch):
    monkeypatch.setenv("GROQ_TPM_LIMIT", "100000")
    monkeypatch.setenv("GROQ_SAFE_TOKEN_BUDGET", "1800")
    monkeypatch.setenv("GROQ_MAX_COMPLETION_TOKENS", "300")
    client = fake_client(
        {"metrics": [{
            "name": "revenue", "value": 12, "period": "FY 2025", "currency": "INR", "unit": "crore",
            "section_id": 0, "evidence": "Revenue INR 12 crore",
        }]},
        *([{"metrics": []}] * 20),
    )
    result = extract_financial_data({"filename": "short-report.pdf", "pages": [{
        "page": 3, "text": "\n".join(
            f"FY 2025 Revenue INR {index + 12} crore prior {index + 10} crore"
            for index in range(240)
        ),
    }]}, client=client)
    assert result["status"] == "success"
    assert result["metrics"][0]["page"] == 3
    assert client.chat.completions.calls > 1
    assert all(len(request["messages"][1]["content"]) < 4_000 for request in client.chat.completions.requests)
    assert all(1 <= request["max_completion_tokens"] <= 300 for request in client.chat.completions.requests)


def test_truncated_extraction_has_a_hard_split_depth_limit(monkeypatch):
    import backend.agents.extraction_agent as extraction_agent

    calls = {"count": 0}

    def always_truncated(*_args, **_kwargs):
        calls["count"] += 1
        raise extraction_agent.ResponseDiagnosticError(
            "truncated_json", content_chars=1200, finish_reason="length"
        )

    monkeypatch.setattr(extraction_agent, "_extract_batch", always_truncated)
    fragments = [{
        "section_id": index, "filename": "report.pdf", "page": index + 1,
        "sheet": None, "text": ("Revenue and financial statement evidence. " * 80),
    } for index in range(2)]

    metrics, failures, successes = extraction_agent._extract_batch_adaptive(
        None, "test-model", fragments
    )

    assert metrics == []
    assert failures
    assert successes == 0
    # Root + two children + no deeper recursive fan-out.
    assert calls["count"] <= 7
