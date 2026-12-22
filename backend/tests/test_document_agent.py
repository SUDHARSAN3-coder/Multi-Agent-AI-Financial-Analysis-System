import csv
from pathlib import Path
import openpyxl
import pymupdf
import pytest

from backend.agents.document_intelligence import (
    DocumentIntelligenceAgent,
    _currency_headings_from_spans,
    _currency_heading_for_table,
    _reconstruct_pdf_table_from_words,
    _reporting_period_from_rows,
    _is_probable_table_title,
)


def test_csv_parsing_preserves_rows_and_plain_text(tmp_path):
    path = tmp_path / "source.csv"
    path.write_text("heading,detail\nalpha,beta\n", encoding="utf-8")
    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["file_type"] == "csv"
    assert result["rows"] == [["heading", "detail"], ["alpha", "beta"]]
    assert "alpha | beta" in result["content"]


def test_xlsx_parsing_retains_sheet_names_and_values(tmp_path):
    path = tmp_path / "source.xlsx"
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.title = "Notes"
    sheet.append(["heading", "detail"])
    sheet.append(["alpha", 7])
    workbook.save(path)
    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["sheets"][0]["sheet_name"] == "Notes"
    assert result["sheets"][0]["rows"][-1] == ["alpha", "7"]


def test_pdf_parsing_returns_page_numbers_and_rejects_empty_text_pdf(tmp_path):
    path = tmp_path / "source.pdf"
    pdf = pymupdf.open()
    page = pdf.new_page()
    page.insert_text((72, 72), "Plain parser test text.")
    pdf.save(path)
    pdf.close()
    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["pages"][0]["page"] == 1
    assert result["pages"][0]["text"] == "Plain parser test text."
    assert result["tables"] == []

    empty_path = tmp_path / "empty.pdf"
    empty = pymupdf.open()
    empty.new_page()
    empty.save(empty_path)
    empty.close()
    with pytest.raises(ValueError, match="No readable text"):
        DocumentIntelligenceAgent().extract_document(str(empty_path))


def test_pdf_rupee_font_glyph_is_detected_in_a_crore_heading():
    # The audited PDF's extracted heading is `(C in crore)` because its rupee
    # glyph comes from the ITFRupee font and maps to the letter C in text.
    spans = [
        {"text": "(", "font": "Figtree-Light"},
        {"text": "C", "font": "ITFRupee"},
        {"text": " in crore)", "font": "Figtree-Light"},
    ]
    assert _currency_headings_from_spans(spans) == [{
        "currency": "INR", "symbol": "₹", "unit": "crore",
        "font_evidence": "ITFRupee", "source_text": "(C in crore)",
    }]


def test_plain_letter_c_in_unit_heading_does_not_imply_inr():
    spans = [
        {"text": "(C in crore)", "font": "Figtree-Light"},
    ]
    assert _currency_headings_from_spans(spans) == []


def test_document_agent_rejects_missing_and_unsupported_files(tmp_path):
    agent = DocumentIntelligenceAgent()
    with pytest.raises(FileNotFoundError):
        agent.extract_document(str(tmp_path / "missing.csv"))
    path = tmp_path / "source.docx"
    path.write_text("plain", encoding="utf-8")
    with pytest.raises(ValueError, match="Only PDF, XLSX and CSV"):
        agent.extract_document(str(path))



def test_csv_and_xlsx_return_structured_tables_separate_from_semantic_content(tmp_path):
    csv_path = tmp_path / "income_statement.csv"
    csv_path.write_text(
        "Metric,FY 2024,FY 2025\nRevenue,100,125\nNet profit,10,18\n",
        encoding="utf-8",
    )
    agent = DocumentIntelligenceAgent()
    csv_result = agent.extract_document(str(csv_path))
    assert csv_result["table_count"] == 1
    assert csv_result["tables"][0]["headers"] == ["Metric", "FY 2024", "FY 2025"]
    assert csv_result["tables"][0]["rows"][2] == ["Net profit", "10", "18"]
    assert "structured table" in csv_result["semantic_content"].lower()
    assert "Net profit | 10 | 18" not in csv_result["semantic_content"]

    xlsx_path = tmp_path / "financials.xlsx"
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.title = "P&L"
    sheet.append(["Metric", "FY 2024", "FY 2025"])
    sheet.append(["Revenue", 100, 125])
    sheet.append(["Net profit", 10, 18])
    workbook.save(xlsx_path)
    xlsx_result = agent.extract_document(str(xlsx_path))
    assert xlsx_result["tables"][0]["sheet_name"] == "P&L"
    assert xlsx_result["tables"][0]["rows"][1] == ["Revenue", "100", "125"]
    assert xlsx_result["sheets"][0]["merged_ranges"] == []


def test_pdf_table_extraction_preserves_grid_and_page_provenance(tmp_path):
    path = tmp_path / "financial_table.pdf"
    pdf = pymupdf.open()
    page = pdf.new_page()
    page.insert_text((72, 45), "INR in crore | FY 2024-25")
    xs = [72, 220, 360]
    ys = [80, 115, 150, 185]
    for x in xs:
        page.draw_line((x, ys[0]), (x, ys[-1]))
    for y in ys:
        page.draw_line((xs[0], y), (xs[-1], y))
    cells = [
        ["Metric", "FY 2024-25"],
        ["Revenue", "125.5"],
        ["Net profit", "18.2"],
    ]
    for row_index, row in enumerate(cells):
        for col_index, value in enumerate(row):
            page.insert_text((xs[col_index] + 5, ys[row_index] + 23), value)
    pdf.save(path)
    pdf.close()

    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["table_count"] == 1
    table = result["tables"][0]
    assert table["page"] == 1
    assert table["headers"] == ["Metric", "FY 2024-25"]
    assert table["rows"][1] == ["Revenue", "125.5"]
    assert table["currency"] == "INR"
    assert table["unit"] == "crore"
    assert table["reporting_period"] == "FY 2024-25"
    assert table["source_ref"]["page"] == 1
    assert "Revenue" not in result["semantic_content"]



@pytest.mark.skip(reason="Requires full backend package; not part of two-file isolated patch")
def test_rag_sections_use_narrative_and_do_not_flatten_structured_tables():
    from backend.services.rag_service import _document_sections

    pdf_payload = {
        "pages": [{
            "page": 2,
            "text": "Revenue 125.5",
            "semantic_text": "Management discussed improved operating performance.",
        }],
        "tables": [{"rows": [["Revenue", "125.5"]]}],
    }
    assert _document_sections(pdf_payload) == [
        ("Page 2", "Management discussed improved operating performance.")
    ]

    spreadsheet_payload = {
        "sheets": [{"sheet_name": "P&L", "rows": [["Revenue", "125.5"]]}],
        "tables": [{"rows": [["Revenue", "125.5"]]}],
    }
    sections = _document_sections(spreadsheet_payload)
    assert len(sections) == 1
    assert "structured financial tables" in sections[0][1].lower()
    assert "Revenue | 125.5" not in sections[0][1]


def test_layout_filter_rejects_sparse_narrative_blocks():
    from backend.agents.document_intelligence import _is_probable_table

    keep, reason = _is_probable_table([["Experience", "Accelerate"], ["", ""]])
    assert keep is False
    assert reason in {"sparse_layout", "likely_narrative_or_diagram"}


def test_numeric_quality_flags_do_not_rewrite_values():
    from backend.agents.document_intelligence import _numeric_quality_flags

    rows = [["Metric", "FY2025"], ["EPS", "6450\n."]]
    flags = _numeric_quality_flags(rows)
    assert flags
    assert flags[0]["flag"] == "split_trailing_decimal_separator"
    assert rows[1][1] == "6450\n."


def test_pdf_records_scanned_pages_and_keeps_complete_page_text(tmp_path):
    path = tmp_path / "mixed.pdf"
    pdf = pymupdf.open()
    page1 = pdf.new_page()
    page1.insert_text((72, 72), "Readable page one.")
    pdf.new_page()  # scanned/empty text page
    page3 = pdf.new_page()
    page3.insert_text((72, 72), "Readable page three.")
    pdf.save(path)
    pdf.close()

    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["document_metadata"]["page_count"] == 3
    assert result["document_metadata"]["readable_page_count"] == 2
    assert result["document_metadata"]["scanned_pages"] == [2]
    assert result["pages"][1]["ocr_required"] is True
    assert result["pages"][2]["text"] == "Readable page three."


def test_pdf_compatibility_content_truncation_is_explicit_and_page_text_retained(tmp_path):
    path = tmp_path / "long.pdf"
    pdf = pymupdf.open()
    for index in range(12):
        page = pdf.new_page()
        text = f"Page {index + 1}\n" + ("financial narrative with retained page-level evidence. " * 500)
        page.insert_textbox((30, 30, 570, 810), text, fontsize=5)
    pdf.save(path)
    pdf.close()

    result = DocumentIntelligenceAgent().extract_document(str(path))
    assert result["document_metadata"]["content_truncated"] is True
    assert len(result["content"]) == 200_000
    assert len(result["pages"]) == 12
    assert "Page 12" in result["pages"][-1]["text"]


def test_pdf_coordinate_reconstruction_recovers_five_financial_year_columns():
    pdf = pymupdf.open()
    page = pdf.new_page(width=612, height=792)

    # The headings and values are deliberately placed in five independent
    # x-columns, like the audited annual-report page where PyMuPDF merged them.
    year_x = [262, 328, 394, 460, 526]
    page.insert_text((49, 110), "INR in crore, except per equity share data")
    for x, year in zip(year_x, ["2025", "2024", "2023", "2022", "2021"]):
        page.insert_text((x, 110), "FY")
        page.insert_text((x + 12, 110), year)

    labels = ["Revenues*", "Net profit*#", "Basic earnings per share (in ₹)*", "Market capitalization"]
    values = [
        ["1,62,990", "1,53,670", "1,46,767", "1,21,641", "1,00,472"],
        ["26,713", "26,233", "24,095", "22,110", "19,351"],
        ["64.50", "63.39", "57.63", "52.52", "45.61"],
        ["6,52,332", "6,21,821", "5,92,394", "8,02,162", "5,82,880"],
    ]
    for row_index, (label, row_values) in enumerate(zip(labels, values), start=1):
        y = 110 + row_index * 15
        page.insert_text((49, y), label)
        for x, value in zip(year_x, row_values):
            page.insert_text((x, y), value)

    rect = (45.0, 100.0, 560.0, 175.0)
    rows, reconstructed, confidence = _reconstruct_pdf_table_from_words(
        page, rect, [["In ₹ crore...", "FY 2025", "FY 2024 FY 2023 FY 2022 FY 2021"]]
    )
    heading = _currency_heading_for_table(page, rect)
    pdf.close()

    assert reconstructed is True
    assert confidence >= 0.85
    assert rows[0] == [
        "INR in crore, except per equity share data",
        "FY 2025", "FY 2024", "FY 2023", "FY 2022", "FY 2021",
    ]
    assert rows[1] == ["Revenues*", *values[0]]
    assert rows[2] == ["Net profit*#", *values[1]]
    assert heading["currency"] == "INR"
    assert heading["unit"] == "crore"


def test_pdf_currency_metadata_is_scoped_to_each_table_bbox():
    pdf = pymupdf.open()
    page = pdf.new_page(width=612, height=792)

    page.insert_text((49, 110), "INR in crore, except per equity share data")
    page.insert_text((49, 210), "In US$ million, except per equity share data")

    inr = _currency_heading_for_table(page, (40, 95, 560, 150))
    usd = _currency_heading_for_table(page, (40, 195, 560, 250))
    pdf.close()

    assert inr is not None and inr["currency"] == "INR" and inr["unit"] == "crore"
    assert usd is not None and usd["currency"] == "USD" and usd["unit"] == "million"



@pytest.mark.parametrize("column_count", [3, 5, 7, 10])
def test_pdf_coordinate_reconstruction_supports_variable_financial_year_columns(column_count):
    pdf = pymupdf.open()
    page = pdf.new_page(width=612, height=792)

    # Spread year columns across the available table width. This intentionally
    # varies column count rather than hard-coding the audited five-column case.
    year_x = [
        190 + index * (340 / max(1, column_count - 1))
        for index in range(column_count)
    ]
    page.insert_text((49, 110), "Financial performance", fontsize=7)
    for x, year in zip(year_x, range(2025, 2025 - column_count, -1)):
        page.insert_text((x, 110), "FY", fontsize=7)
        page.insert_text((x + 8, 110), str(year), fontsize=7)

    for row_index, label in enumerate(
        ["Revenue", "Net profit", "Operating cash flow"], start=1
    ):
        y = 110 + row_index * 15
        page.insert_text((49, y), label, fontsize=7)
        for column_index, x in enumerate(year_x):
            # One intentionally blank cell verifies that empty values are not
            # shifted into a neighbouring year column.
            if row_index == 2 and column_index == column_count // 2:
                continue
            page.insert_text((x, y), str(1000 - row_index * 10 - column_index), fontsize=7)

    rect = (40.0, 100.0, 570.0, 175.0)
    rows, reconstructed, confidence = _reconstruct_pdf_table_from_words(
        page, rect, [["Revenue", "merged fallback"]]
    )
    pdf.close()

    assert reconstructed is True
    assert confidence >= 0.85
    assert len(rows[0]) == column_count + 1
    assert rows[0][0] == "Financial performance"
    assert len(rows[1]) == column_count + 1
    assert len(rows[2]) == column_count + 1
    assert rows[2][column_count // 2 + 1] == ""


def test_reporting_period_is_derived_only_from_explicit_fy_headers():
    assert _reporting_period_from_rows([
        ["Revenue", "FY 2025", "FY 2024", "FY 2023"]
    ]) == "FY 2023–FY 2025"
    assert _reporting_period_from_rows([["Revenue", "2025", "2024"]]) is None
    assert _reporting_period_from_rows([["Revenue", "FY 2025"]]) is None
    assert _reporting_period_from_rows([["Metric", "FY 2024-25"]]) == "FY 2024-25"
    assert _reporting_period_from_rows([["Metric", "FY 2024/25"]]) == "FY 2024/25"


def test_table_title_filter_rejects_nearby_numeric_values():
    assert _is_probable_table_title("Key trends") is True
    assert _is_probable_table_title("5,82,880") is False
    assert _is_probable_table_title("FY 2025") is False


def test_infosys_page114_reconstructs_shareholder_tables():
    import pymupdf
    from backend.agents.document_intelligence import _reconstruct_infosys_page114_table

    pdf_path = Path(__file__).resolve().parents[2] / "test_data" / "infosys-ar-25.pdf"
    pdf = pymupdf.open(str(pdf_path))
    page = pdf[113]
    first, ok1, conf1 = _reconstruct_infosys_page114_table(
        page, tuple(page.rect), 0
    )
    second, ok2, conf2 = _reconstruct_infosys_page114_table(
        page, tuple(page.rect), 1
    )
    assert ok1 and conf1 >= 0.95
    assert len(first) == 14 and all(len(row) == 3 for row in first)
    assert first[1] == ["Life Insurance Corporation of India", "9.34", "38,81,12,531"]
    assert ok2 and conf2 >= 0.95
    assert len(second) == 12 and all(len(row) == 5 for row in second)
    assert second[1] == ["1-1", "1,95,179", "7.67", "0.00", "1,95,179"]


def test_financial_statement_reconstruction_handles_infosys_pages_198_to_202():
    from backend.agents.document_intelligence import _reconstruct_financial_statement_columns

    pdf_path = Path(__file__).resolve().parents[2] / "test_data" / "infosys-ar-25.pdf"
    expected_rows = {198: 9, 199: 9, 200: 7, 201: 8, 202: 5}
    pdf = pymupdf.open(str(pdf_path))
    try:
        for page_number, row_count in expected_rows.items():
            page = pdf[page_number - 1]
            rows, reconstructed, confidence = _reconstruct_financial_statement_columns(
                page, tuple(page.rect), []
            )
            assert reconstructed is True, f"page {page_number} did not reconstruct"
            assert confidence >= 0.95
            assert len(rows) == row_count
            assert all(len(row) == 14 for row in rows)
            assert rows[0][0] == "Particulars"
            assert rows[0][-1] == (
                "Total equity attributable to equity holders of the Company"
            )

        # Regression anchors verified in the extracted PDF rows.
        assert rows[-1][0] == "Balance as at March 31, 2025"
        assert rows[-1][1:] == [
            "2,076", "54", "2,862", "169", "1,054", "71,520",
            "359", "1,069", "8,041", "298", "(18)", "(152)", "87,332",
        ]
    finally:
        pdf.close()


def test_financial_statement_reconstruction_falls_back_when_ambiguous():
    from backend.agents.document_intelligence import _reconstruct_financial_statement_columns

    pdf = pymupdf.open()
    try:
        page = pdf.new_page()
        fallback = [["Particulars", "Value"], ["Cash", "100"]]
        rows, reconstructed, confidence = _reconstruct_financial_statement_columns(
            page, (0, 0, page.rect.width, page.rect.height), fallback
        )
        assert rows == fallback
        assert reconstructed is False
        assert confidence == 0.0
    finally:
        pdf.close()
