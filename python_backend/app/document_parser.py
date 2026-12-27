"""Adaptive document classifier and parser selector for local Windows execution.

Supports digitally generated PDFs (PyMuPDF + pdfplumber), scanned PDFs (optional Tesseract OCR),
XLSX (openpyxl), CSV (stdlib csv), and DOCX (python-docx), preserving immutable originals.
"""
from __future__ import annotations

import csv
import io
import re
from pathlib import Path
from typing import Any

from .table_ir import StructuredTableIR

CONSOLIDATED_RE = re.compile(r"\bconsolidated\b", re.IGNORECASE)
STANDALONE_RE = re.compile(r"\bstandalone\b", re.IGNORECASE)


def detect_statement_type(text: str) -> str:
    t = str(text or "")
    has_cons = bool(CONSOLIDATED_RE.search(t))
    has_std = bool(STANDALONE_RE.search(t))
    if has_cons and not has_std:
        return "consolidated"
    if has_std and not has_cons:
        return "standalone"
    return "unknown"


def classify_document(file_path: Path) -> dict[str, Any]:
    """Inspect file format and whether a PDF contains selectable text or scanned pages."""
    ext = file_path.suffix.lower()
    if ext == ".csv":
        return {"file_type": "csv", "needs_ocr": False, "parser": "stdlib_csv"}
    if ext in {".xlsx", ".xlsm"}:
        return {"file_type": "xlsx", "needs_ocr": False, "parser": "openpyxl"}
    if ext == ".docx":
        return {"file_type": "docx", "needs_ocr": False, "parser": "python_docx"}
    if ext != ".pdf":
        raise ValueError(f"Unsupported file type: {ext}")

    try:
        import fitz  # PyMuPDF
    except ImportError:
        return {"file_type": "pdf", "needs_ocr": False, "parser": "pdfplumber", "note": "PyMuPDF not installed"}

    scanned_pages: list[int] = []
    text_pages: list[int] = []
    with fitz.open(str(file_path)) as doc:
        for i, page in enumerate(doc, start=1):
            txt = page.get_text("text").strip()
            if len(txt) < 30:
                scanned_pages.append(i)
            else:
                text_pages.append(i)

    return {
        "file_type": "pdf",
        "page_count": len(scanned_pages) + len(text_pages),
        "text_pages": text_pages,
        "scanned_pages": scanned_pages,
        "needs_ocr": len(scanned_pages) > 0,
        "parser": "pymupdf_pdfplumber" if text_pages else "tesseract_ocr",
    }


def parse_document(file_path: Path, document_id: str, ocr_enabled: bool = True) -> dict[str, Any]:
    """Parse an immutable source file into pages and StructuredTableIR tables."""
    classification = classify_document(file_path)
    file_type = classification["file_type"]
    pages: list[dict[str, Any]] = []
    tables: list[StructuredTableIR] = []

    if file_type == "csv":
        raw = file_path.read_text(encoding="utf-8-sig", errors="replace")
        rows = [r for r in csv.reader(io.StringIO(raw)) if any(cell.strip() for cell in r)]
        if len(rows) >= 2:
            tbl = StructuredTableIR(
                table_id=f"{document_id}_csv_1",
                document_id=document_id,
                page_number=1,
                title=file_path.stem,
                headers=rows[0],
                rows=rows[1:],
                statement_type=detect_statement_type(raw),
                parser_name="stdlib_csv",
            )
            tbl.build_cells()
            tbl.validate_quality()
            tables.append(tbl)
        pages.append({"page": 1, "text": raw, "statement_type": detect_statement_type(raw), "parser": "stdlib_csv"})
        return {"classification": classification, "pages": pages, "tables": tables}

    if file_type == "xlsx":
        import openpyxl

        wb = openpyxl.load_workbook(str(file_path), data_only=True, read_only=True)
        try:
            for idx, sheet_name in enumerate(wb.sheetnames, start=1):
                ws = wb[sheet_name]
                rows = [["" if v is None else str(v).strip() for v in r] for r in ws.iter_rows(values_only=True)]
                rows = [r for r in rows if any(c for c in r)]
                text = "\n".join(" | ".join(r) for r in rows)
                stmt = detect_statement_type(f"{sheet_name}\n{text[:400]}")
                if len(rows) >= 2:
                    tbl = StructuredTableIR(
                        table_id=f"{document_id}_sh{idx}_1",
                        document_id=document_id,
                        page_number=idx,
                        title=sheet_name,
                        headers=rows[0],
                        rows=rows[1:],
                        statement_type=stmt,
                        parser_name="openpyxl",
                    )
                    tbl.build_cells()
                    tbl.validate_quality()
                    tables.append(tbl)
                pages.append({"page": idx, "sheet": sheet_name, "text": text, "statement_type": stmt, "parser": "openpyxl"})
        finally:
            wb.close()
        return {"classification": classification, "pages": pages, "tables": tables}

    if file_type == "docx":
        from docx import Document

        doc = Document(str(file_path))
        text = "\n".join(p.text for p in doc.paragraphs if p.text.strip())
        stmt = detect_statement_type(text[:1000])
        pages.append({"page": 1, "text": text, "statement_type": stmt, "parser": "python_docx"})
        for t_idx, dtable in enumerate(doc.tables, start=1):
            rows = [[cell.text.strip() for cell in row.cells] for row in dtable.rows]
            if len(rows) >= 2:
                tbl = StructuredTableIR(
                    table_id=f"{document_id}_docx_t{t_idx}",
                    document_id=document_id,
                    page_number=1,
                    title=f"Table {t_idx}",
                    headers=rows[0],
                    rows=rows[1:],
                    statement_type=stmt,
                    parser_name="python_docx",
                )
                tbl.build_cells()
                tbl.validate_quality()
                tables.append(tbl)
        return {"classification": classification, "pages": pages, "tables": tables}

    # PDF path: pdfplumber extracts tables + text while preserving exact numbers & page numbers
    import pdfplumber

    last_table: StructuredTableIR | None = None
    with pdfplumber.open(str(file_path)) as pdf:
        for page_num, page in enumerate(pdf.pages, start=1):
            txt = page.extract_text(layout=True) or ""
            parser_used = "pdfplumber"
            if len(txt.strip()) < 30 and ocr_enabled:
                ocr_txt = _try_ocr_page(file_path, page_num)
                if ocr_txt:
                    txt = ocr_txt
                    parser_used = "tesseract_ocr"

            stmt = detect_statement_type(txt[:1000])
            pages.append({"page": page_num, "text": txt, "statement_type": stmt, "parser": parser_used})

            extracted_tables = page.extract_tables() or []
            for t_seq, raw_tbl in enumerate(extracted_tables, start=1):
                cleaned = [["" if c is None else str(c).replace("\n", " ").strip() for c in row] for row in raw_tbl if row]
                cleaned = [r for r in cleaned if any(r)]
                if len(cleaned) < 2:
                    continue
                first_row = cleaned[0]
                is_continuation = (
                    last_table is not None
                    and last_table.page_number == page_num - 1
                    and len(first_row) == len(last_table.headers)
                    and not any(k in " ".join(first_row).upper() for k in ("PARTICULARS", "METRIC", "FY", "202"))
                )
                if is_continuation and last_table is not None:
                    headers = list(last_table.headers)
                    data_rows = cleaned
                    group_id = last_table.table_group_id or last_table.table_id
                    title = f"{last_table.title} (contd.)"
                    cont_page = last_table.page_number
                    cont_id = last_table.table_id
                else:
                    headers = first_row
                    data_rows = cleaned[1:]
                    group_id = f"tbl_p{page_num}_{t_seq}"
                    title = f"Table {t_seq} (Page {page_num})"
                    cont_page = None
                    cont_id = None

                tbl = StructuredTableIR(
                    table_id=f"tbl_p{page_num}_{t_seq}",
                    document_id=document_id,
                    page_number=page_num,
                    title=title,
                    headers=headers,
                    rows=data_rows,
                    statement_type=stmt if stmt != "unknown" else (last_table.statement_type if is_continuation and last_table else "unknown"),
                    table_group_id=group_id,
                    continued_from_page=cont_page,
                    continued_from_table_id=cont_id,
                    parser_name=parser_used,
                )
                tbl.build_cells()
                tbl.validate_quality()
                tables.append(tbl)
                last_table = tbl

    return {"classification": classification, "pages": pages, "tables": tables}


def _try_ocr_page(file_path: Path, page_num: int) -> str:
    """Optional Tesseract OCR fallback for scanned PDF pages (only invoked when text < 30 chars)."""
    try:
        import fitz
        import pytesseract
        from PIL import Image
    except ImportError:
        return ""
    try:
        with fitz.open(str(file_path)) as doc:
            pix = doc[page_num - 1].get_pixmap(dpi=250)
            img = Image.open(io.BytesIO(pix.tobytes("png")))
            return pytesseract.image_to_string(img) or ""
    except Exception:
        return ""
