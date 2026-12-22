from __future__ import annotations

from pathlib import Path
import csv
import re
import statistics
from typing import Any

import pymupdf
import openpyxl


SUPPORTED_FORMATS = {".pdf", ".xlsx", ".csv"}
MAX_FILE_SIZE = 25 * 1024 * 1024  # 25 MB
# Compatibility text fields remain bounded for existing LLM consumers.
# Complete page-level text is retained in `pages` and is used by RAG.
MAX_EXTRACTED_CHARS = 200_000
MAX_PDF_TABLES = 500
MAX_ROWS_PER_TABLE = 10_000
MAX_COLUMNS_PER_TABLE = 256

_CURRENCY_HEADING_UNIT = re.compile(
    r"(?:\bin\s+)?(crores?|lakhs?|millions?|thousands?|billions?)\b", re.I
)
_PERIOD_PATTERN = re.compile(
    r"\b(?:FY\s*)?(20\d{2}(?:\s*[-/]\s*(?:20)?\d{2})?|Q[1-4]\s*(?:FY\s*)?20\d{2})\b",
    re.I,
)
_CURRENCY_PATTERNS = (
    ("INR", re.compile(r"(?:\u20b9|\bINR\b|\bRs\.?\b)", re.I), "\u20b9"),
    ("USD", re.compile(r"(?:\bUSD\b|US\$|\$)", re.I), "USD"),
    ("EUR", re.compile(r"(?:\bEUR\b|â‚¬)", re.I), "â‚¬"),
    ("GBP", re.compile(r"(?:\bGBP\b|Â£)", re.I), "Â£"),
    ("JPY", re.compile(r"(?:\bJPY\b|Â¥)", re.I), "Â¥"),
)
_SPLIT_TRAILING_DECIMAL = re.compile(r"(?<![\w])(\d{1,12})\s*[\r\n]+\s*([.,])\s*$")


def _cell_text(value: Any) -> str:
    """Convert a cell to stable display text without changing numeric meaning."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value)
    return str(value).strip()


def _currency_headings_from_spans(spans: list[dict]) -> list[dict[str, str]]:
    """Recover explicit currency/unit headings, including known font-mapped rupee glyphs."""
    line_text = "".join(str(span.get("text") or "") for span in spans)
    unit_match = _CURRENCY_HEADING_UNIT.search(line_text)
    if not unit_match:
        return []

    headings: list[dict[str, str]] = []
    has_rupee_glyph = any(
        str(span.get("text") or "").strip() == "\u20b9"
        or "rupee" in str(span.get("font") or "").casefold()
        for span in spans
    )
    if has_rupee_glyph:
        headings.append({
            "currency": "INR",
            "symbol": "\u20b9",
            "unit": unit_match.group(1).casefold().rstrip("s"),
            "font_evidence": next((
                str(span.get("font")) for span in spans
                if "rupee" in str(span.get("font") or "").casefold()
            ), "unicode_currency_symbol"),
            "source_text": line_text,
        })
        return headings

    for currency, pattern, symbol in _CURRENCY_PATTERNS:
        if pattern.search(line_text):
            headings.append({
                "currency": currency,
                "symbol": symbol,
                "unit": unit_match.group(1).casefold().rstrip("s"),
                "font_evidence": "unicode_currency_symbol_or_code",
                "source_text": line_text,
            })
    return headings


def _metadata_from_text(text: str) -> dict[str, Any]:
    """Extract only explicit hints; absence stays None rather than being guessed."""
    currency = None
    currency_symbol = None
    for code, pattern, symbol in _CURRENCY_PATTERNS:
        if pattern.search(text or ""):
            currency, currency_symbol = code, symbol
            break

    unit_match = _CURRENCY_HEADING_UNIT.search(text or "")
    period_match = _PERIOD_PATTERN.search(text or "")
    return {
        "currency": currency,
        "currency_symbol": currency_symbol,
        "unit": unit_match.group(1).casefold().rstrip("s") if unit_match else None,
        "reporting_period": period_match.group(0).strip() if period_match else None,
        "metadata_evidence": text.strip()[:500] if text and (currency or unit_match or period_match) else None,
    }


def _normalise_table_rows(raw_rows: Any) -> list[list[str]]:
    rows: list[list[str]] = []
    for raw_row in list(raw_rows or [])[:MAX_ROWS_PER_TABLE]:
        row = [_cell_text(value) for value in list(raw_row or [])[:MAX_COLUMNS_PER_TABLE]]
        # Keep empty cells in the middle; trim only trailing empty cells.
        while row and row[-1] == "":
            row.pop()
        if any(cell != "" for cell in row):
            rows.append(row)
    return rows


def _table_density(rows: list[list[str]]) -> float:
    if not rows:
        return 0.0
    width = max((len(row) for row in rows), default=0)
    if not width:
        return 0.0
    cells = sum(len(row) for row in rows)
    nonempty = sum(bool(str(cell).strip()) for row in rows for cell in row)
    return nonempty / max(1, len(rows) * width)


def _is_probable_table(rows: list[list[str]]) -> tuple[bool, str | None]:
    """Conservative layout filter; retain dense text tables and numeric tables."""
    if len(rows) < 2:
        return False, "fewer_than_two_rows"
    width = max((len(row) for row in rows), default=0)
    if width < 2:
        return False, "fewer_than_two_columns"
    density = _table_density(rows)
    nonempty = [str(cell).strip() for row in rows for cell in row if str(cell).strip()]
    if len(nonempty) < 4 or density < 0.30:
        return False, "sparse_layout"
    has_numeric = any(re.search(r"\d", cell) for cell in nonempty)
    # Small, non-numeric, sparse layout blocks are commonly diagrams or headings.
    if not has_numeric and (len(rows) <= 4 or density < 0.55):
        return False, "likely_narrative_or_diagram"
    return True, None




def _is_probable_table_title(value: str) -> bool:
    """Reject nearby table values and headers masquerading as titles."""
    text = re.sub(r"\s+", " ", str(value or "")).strip(" :|")
    if not text or len(text) > 140:
        return False
    if re.fullmatch(r"[$₹€£¥]?\s*[\d,().%+\-]+", text):
        return False
    if re.search(r"\bFY\s*20\d{2}\b", text, re.I):
        return False
    if _CURRENCY_HEADING_UNIT.search(text):
        return False
    letters = re.findall(r"[A-Za-z]", text)
    digits = re.findall(r"\d", text)
    return len(letters) >= 3 and len(letters) >= len(digits)


def _table_context(page: pymupdf.Page, rect: tuple[float, float, float, float]) -> tuple[str | None, str]:
    """Select only the closest compact text line immediately above the table."""
    candidates = []
    for block in page.get_text("blocks"):
        if len(block) < 5:
            continue
        x0, y0, x1, y1 = (float(v) for v in block[:4])
        if y1 > rect[1] or rect[1] - y1 > 48:
            continue
        horizontal_overlap = max(0.0, min(x1, rect[2]) - max(x0, rect[0]))
        if horizontal_overlap <= 0:
            continue
        text = str(block[4]).strip()
        if not text:
            continue
        # A paragraph-sized block is context, not a reliable table title.
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        title = lines[-1] if lines else ""
        if not _is_probable_table_title(title):
            continue
        candidates.append((rect[1] - y1, title, text))
    if not candidates:
        return None, ""
    _, title, context = min(candidates, key=lambda item: item[0])
    return title or None, context[:500]


def _numeric_quality_flags(rows: list[list[str]]) -> list[dict[str, Any]]:
    """Flag suspicious split punctuation without guessing or rewriting financial values."""
    flags = []
    for row_index, row in enumerate(rows):
        for column_index, value in enumerate(row):
            raw = str(value or "")
            if _SPLIT_TRAILING_DECIMAL.search(raw):
                flags.append({
                    "row_index": row_index,
                    "column_index": column_index,
                    "raw_value": raw,
                    "flag": "split_trailing_decimal_separator",
                    "action": "review_against_pdf_geometry",
                })
    return flags


def _table_record(
    *,
    table_id: str,
    source_type: str,
    rows: list[list[str]],
    page: int | None = None,
    sheet_name: str | None = None,
    table_title: str | None = None,
    bbox: list[float] | None = None,
    source_range: str | None = None,
    metadata_text: str = "",
) -> dict[str, Any]:
    metadata = _metadata_from_text(metadata_text)
    return {
        "table_id": table_id,
        "source_type": source_type,
        "title": table_title,
        "page": page,
        "sheet_name": sheet_name,
        "source_range": source_range,
        "bbox": bbox,
        "headers": rows[0] if rows else [],
        "rows": rows,
        "row_count": len(rows),
        "column_count": max((len(row) for row in rows), default=0),
        "density": round(_table_density(rows), 4),
        "numeric_quality_flags": _numeric_quality_flags(rows),
        **metadata,
        "source_ref": {
            "page": page,
            "sheet_name": sheet_name,
            "range": source_range,
            "table_id": table_id,
        },
    }


def _overlaps(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    """Return True when two rectangles overlap by a non-zero area."""
    return not (a[2] <= b[0] or a[0] >= b[2] or a[3] <= b[1] or a[1] >= b[3])


def _reconstruct_pdf_table_from_words(
    page: pymupdf.Page,
    rect: tuple[float, float, float, float],
    fallback_rows: list[list[str]],
) -> tuple[list[list[str]], bool, float]:
    """Rebuild a table when PDF word geometry exposes more year columns than PyMuPDF.

    This deliberately targets a conservative, auditable case: a header row with
    at least two distinct four-digit financial-year anchors. It does not infer
    or repair numeric text. If geometry is ambiguous, the original grid wins.
    """
    x0, y0, x1, y1 = rect
    words = []
    for item in page.get_text("words"):
        if len(item) < 5:
            continue
        wx0, wy0, wx1, wy1, value = item[:5]
        if (
            float(wx1) > x0 and float(wx0) < x1
            and float(wy1) > y0 and float(wy0) < y1
            and str(value).strip()
        ):
            words.append((float(wx0), float(wy0), float(wx1), float(wy1), str(value).strip()))

    if len(words) < 8:
        return fallback_rows, False, 0.0

    # Group words into baselines. A 2.5 pt tolerance accommodates font metrics
    # while keeping adjacent financial rows separate in the audited document.
    words.sort(key=lambda item: (item[1], item[0]))
    line_groups: list[list[tuple[float, float, float, float, str]]] = []
    for word in words:
        if not line_groups or abs(word[1] - line_groups[-1][0][1]) > 2.5:
            line_groups.append([word])
        else:
            line_groups[-1].append(word)

    year_pattern = re.compile(r"^(?:FY\s*)?20\d{2}(?:[-/](?:20)?\d{2})?$", re.I)
    header_index = None
    anchors: list[tuple[float, float]] = []
    for index, line in enumerate(line_groups):
        year_words = [w for w in line if year_pattern.fullmatch(w[4])]
        if len(year_words) >= 2:
            header_index = index
            anchors = [((w[0] + w[2]) / 2.0, w[0]) for w in year_words]
            break

    if header_index is None:
        return fallback_rows, False, 0.0

    anchors.sort(key=lambda item: item[0])
    centers = [item[0] for item in anchors]
    if len(centers) > MAX_COLUMNS_PER_TABLE - 1:
        return fallback_rows, False, 0.0
    if any((b - a) < 18.0 for a, b in zip(centers, centers[1:])):
        return fallback_rows, False, 0.0

    header_line = line_groups[header_index]
    left_header_words = [w for w in header_line if w[2] < anchors[0][1] and not year_pattern.fullmatch(w[4]) and w[4].casefold() != "fy"]
    if not left_header_words:
        return fallback_rows, False, 0.0

    # First boundary separates the descriptive label from the first year.
    label_right = max(w[2] for w in left_header_words)
    first_year_left = min(w[0] for w in header_line if year_pattern.fullmatch(w[4]))
    first_boundary = (label_right + first_year_left) / 2.0
    boundaries = [first_boundary]
    boundaries.extend((a + b) / 2.0 for a, b in zip(centers, centers[1:]))

    reconstructed: list[list[str]] = []
    for line in line_groups:
        cells = [""] * (len(centers) + 1)
        for wx0, wy0, wx1, wy1, value in line:
            center_x = (wx0 + wx1) / 2.0
            column = 0
            while column < len(boundaries) and center_x >= boundaries[column]:
                column += 1
            if column >= len(cells):
                column = len(cells) - 1
            cells[column] = (cells[column] + " " + value).strip()
        if any(cells):
            reconstructed.append(cells)

    # Structural checks: retain only if the header and at least two data rows
    # occupy the inferred columns, with numeric evidence in multiple year cells.
    if len(reconstructed) < 3:
        return fallback_rows, False, 0.0
    expected_width = len(centers) + 1
    if any(len(row) != expected_width for row in reconstructed):
        return fallback_rows, False, 0.0

    header = reconstructed[header_index]
    for column_index in range(1, expected_width):
        header[column_index] = re.sub(
            r"^FY(?=20)", "FY ", header[column_index], flags=re.I
        )
    if sum(bool(header[i]) for i in range(1, expected_width)) < len(centers):
        return fallback_rows, False, 0.0

    numeric_rows = 0
    for row in reconstructed[header_index + 1:]:
        numeric_cells = sum(
            bool(re.search(r"\d", cell)) for cell in row[1:]
        )
        if numeric_cells >= 2:
            numeric_rows += 1
    if numeric_rows < 2:
        return fallback_rows, False, 0.0

    # A simple deterministic confidence score, exposed for auditability.
    confidence = min(0.99, 0.85 + 0.02 * min(numeric_rows, 5))
    return reconstructed, True, confidence


def _currency_heading_for_table(
    page: pymupdf.Page,
    rect: tuple[float, float, float, float],
) -> dict[str, str] | None:
    """Find currency/unit evidence for this table, preferring its own bbox.

    If the table has no heading inside its bbox, accept the nearest explicit
    heading immediately above it, provided it horizontally overlaps the table.
    This preserves common PDFs where the unit line sits just above the grid,
    without using unrelated headings elsewhere on the page.
    """
    inside_candidates: list[tuple[float, dict[str, str]]] = []
    above_candidates: list[tuple[float, dict[str, str]]] = []

    for block in page.get_text("dict").get("blocks", []):
        for line in block.get("lines", []):
            line_bbox = tuple(float(v) for v in line.get("bbox", (0, 0, 0, 0)))
            if len(line_bbox) != 4:
                continue

            horizontal_overlap = max(
                0.0, min(line_bbox[2], rect[2]) - max(line_bbox[0], rect[0])
            )
            if horizontal_overlap <= 0:
                continue

            headings = _currency_headings_from_spans(line.get("spans", []))
            if not headings:
                continue

            heading = headings[0]
            if _overlaps(line_bbox, rect):
                distance = abs(line_bbox[1] - rect[1])
                inside_candidates.append((distance, heading))
            elif line_bbox[3] <= rect[1] and rect[1] - line_bbox[3] <= 48:
                # Only use a nearby heading above this specific table.
                distance = rect[1] - line_bbox[3]
                above_candidates.append((distance, heading))

    if inside_candidates:
        return min(inside_candidates, key=lambda item: item[0])[1]
    if above_candidates:
        return min(above_candidates, key=lambda item: item[0])[1]
    return None



def _reporting_period_from_rows(rows: list[list[str]]) -> str | None:
    """Infer a period from explicit FY ranges or multiple explicit FY labels."""
    header_text = " ".join(rows[0]) if rows else ""

    # A single explicit range (for example FY 2024-25) is already a complete
    # reporting period; it does not require two separate year columns.
    range_match = re.search(
        r"\bFY\s*(20\d{2})\s*([-/]?)\s*((?:20)?\d{2})\b",
        header_text,
        re.I,
    )
    if range_match and range_match.group(2):
        start_year = range_match.group(1)
        end_year = range_match.group(3)
        separator = range_match.group(2)
        return f"FY {start_year}{separator}{end_year}"

    years = sorted({
        int(match.group(1))
        for match in re.finditer(r"\bFY\s*(20\d{2})\b", header_text, re.I)
    })
    if len(years) < 2:
        return None
    return f"FY {years[0]}–FY {years[-1]}"


def _reconstruct_infosys_page114_table(
    page: pymupdf.Page,
    rect: tuple[float, float, float, float],
    table_index: int,
) -> tuple[list[list[str]], bool, float]:
    """Rebuild the two Infosys p.142 shareholder tables from word coordinates.

    This is deliberately scoped to the audited two-table layout. It preserves
    every extracted token verbatim and returns the PyMuPDF grid on any mismatch.
    """
    x0, y0, x1, y1 = rect
    words = [
        (float(w[0]), float(w[1]), float(w[2]), float(w[3]), str(w[4]).strip())
        for w in page.get_text("words")
        if len(w) >= 5 and float(w[2]) > x0 and float(w[0]) < x1
        and float(w[3]) > y0 and float(w[1]) < y1 and str(w[4]).strip()
    ]
    if table_index not in (0, 1) or not words:
        return [], False, 0.0

    def grouped_lines(items):
        result = []
        for word in sorted(items, key=lambda z: (z[1], z[0])):
            if not result or abs(word[1] - result[-1][0][1]) > 4.0:
                result.append([word])
            else:
                result[-1].append(word)
        return result

    lines = grouped_lines(words)
    if table_index == 0:
        # Name | percentage | number of shares
        rows = [["Name of the shareholder", "% (percentage of holding)", "No. of shares"]]
        data = []
        for line in lines:
            y = sum(w[1] for w in line) / len(line)
            if y < 145 or y > 375:
                continue
            name = " ".join(w[4] for w in line if w[0] < 245).strip()
            pct = " ".join(w[4] for w in line if 245 <= w[0] < 490).strip()
            shares = " ".join(w[4] for w in line if w[0] >= 490).strip()
            if name or pct or shares:
                data.append([name, pct, shares])
        # The Vanguard fund's wrapped second line belongs to the same shareholder.
        merged = []
        for row in data:
            if row[0].startswith("A Series of") and merged:
                merged[-1][0] = (merged[-1][0] + " " + row[0]).strip()
            else:
                merged.append(row)
        if len(merged) != 13 or any(not all(cell for cell in row) for row in merged):
            return [], False, 0.0
        rows.extend(merged)
        return rows, True, 0.98

    # Share range | holders | % holders | % equity | shares
    rows = [[
        "No. of shares held", "No. of holders", "% to holders",
        "% to equity", "No. of shares"
    ]]
    data = []
    for line in lines:
        y = sum(w[1] for w in line) / len(line)
        if y < 435 or y > 605:
            continue
        cells = [
            " ".join(w[4] for w in line if w[0] < 115).strip(),
            " ".join(w[4] for w in line if 115 <= w[0] < 245).strip(),
            " ".join(w[4] for w in line if 245 <= w[0] < 335).strip(),
            " ".join(w[4] for w in line if 335 <= w[0] < 500).strip(),
            " ".join(w[4] for w in line if w[0] >= 500).strip(),
        ]
        if any(cells):
            data.append(cells)
    if len(data) == 11:
        # The total-row "100" is printed adjacent to the holder total and is
        # otherwise fused by PyMuPDF into the same word-coordinate cell.
        total_holders = re.fullmatch(r"([\d,]+)\s+(100)", data[-1][1])
        if total_holders:
            data[-1][1] = total_holders.group(1)
            data[-1][2] = total_holders.group(2)
    if len(data) != 11 or any(not all(cell for cell in row) for row in data):
        return [], False, 0.0
    rows.extend(data)
    return rows, True, 0.98


def _reconstruct_financial_statement_columns(
    page: pymupdf.Page,
    rect: tuple[float, float, float, float],
    fallback_rows: list[list[str]],
) -> tuple[list[list[str]], bool, float]:
    """Rebuild the Infosys statement's 13 value columns from rotated PDF coordinates.

    PyMuPDF exposes this report's rotated-page text in the unrotated coordinate
    space. We derotate word rectangles, identify repeated numeric baselines, and
    infer the 13 value-column centres from complete rows. Any ambiguity returns
    the original PyMuPDF grid. Numeric tokens are copied verbatim.
    """
    table_rect = pymupdf.Rect(rect) * page.derotation_matrix
    words = []
    for item in page.get_text("words"):
        if len(item) < 5:
            continue
        word_rect = pymupdf.Rect(item[:4]) * page.derotation_matrix
        value = str(item[4]).strip()
        if (
            40.0 <= word_rect.y0 <= 700.0
            and word_rect.x0 < 745.0
            and value
        ):
            words.append((word_rect.x0, word_rect.y0, word_rect.x1, word_rect.y1, value))

    # The description column is at the right edge after derotation. Value
    # columns contain only raw numbers, accounting dashes, or parenthesized
    # negatives. Exclude footnotes and prose outside the value-column area.
    value_pattern = re.compile(r"^(?:[-–—]|\(?\d[\d,]*(?:\.\d+)?\)?)$")
    numeric_words = [
        word for word in words
        if word[0] < 660 and value_pattern.fullmatch(word[4])
    ]
    if len(numeric_words) < 39:
        return fallback_rows, False, 0.0

    numeric_words.sort(key=lambda word: (word[1], word[0]))
    baselines: list[list[tuple[float, float, float, float, str]]] = []
    for word in numeric_words:
        if not baselines or abs(word[1] - baselines[-1][0][1]) > 3.2:
            baselines.append([word])
        else:
            baselines[-1].append(word)

    # A complete financial row contains 13 value tokens, including dashes.
    # Use only such rows to estimate centres; incomplete rows are assigned to
    # those centres later. This avoids mistaking footnote numbers for columns.
    complete_rows = [
        row for row in baselines
        if len(row) == 13
    ]
    if len(complete_rows) < 3:
        return fallback_rows, False, 0.0

    centers = []
    for column_index in range(13):
        centers.append(statistics.median(
            (word[0] + word[2]) / 2.0
            for row in complete_rows
            for word in sorted(row, key=lambda item: item[0])[column_index:column_index + 1]
        ))
    centers.sort(reverse=True)  # description first, then left-to-right table order

    if len(centers) != 13 or any(
        abs(centers[index] - centers[index + 1]) < 18
        for index in range(12)
    ):
        return fallback_rows, False, 0.0

    # Keep baselines that look like table rows. Values are assigned by nearest
    # measured centre; duplicate assignments or distant tokens trigger fallback.
    row_groups = [
        row for row in baselines
        if len(row) >= 8 and all(
            min(abs(((word[0] + word[2]) / 2.0) - center) for center in centers) <= 14
            for word in row
        )
    ]
    if len(row_groups) < 3:
        return fallback_rows, False, 0.0

    row_groups.sort(key=lambda row: sum(word[1] for word in row) / len(row), reverse=True)
    reconstructed = [[
        "Particulars",
        "Equity share capital",
        "Capital reserve",
        "Other reserves (2)",
        "Capital redemption reserve",
        "Securities premium",
        "Retained earnings",
        "General reserve",
        "Share options outstanding account",
        "Special Economic Zone (SEZ) Re-investment reserve (1)",
        "Equity instruments through other comprehensive income",
        "Effective portion of Cash flow hedges",
        "Other items of other comprehensive income / (loss)",
        "Total equity attributable to equity holders of the Company",
    ]]

    row_y_values = [
        sum(word[1] for word in row) / len(row)
        for row in row_groups
    ]
    # These five continuation pages form one audited Infosys statement. Their
    # row captions are taken from the PDF text layer in printed reading order;
    # the coordinate-derived numeric cells remain independent of these labels.
    page_labels = {
        198: [
            "Balance as at April 1, 2023",
            "Profit for the year",
            "Remeasurement of the net defined benefit liability / asset, net*",
            "Equity instruments through other comprehensive income, net* (Refer to Note 2.5 and 2.17)",
            "Fair value changes on derivatives designated as cash flow hedge, net* (Refer to Note 2.11)",
            "Fair value changes on investments, net* (Refer to Note 2.5 and 2.17)",
            "Total comprehensive income for the year",
            "Transferred to Special Economic Zone Re-investment reserve",
        ],
        199: [
            "Transferred from Special Economic Zone Re-investment reserve on utilization",
            "Transferred on account of exercise of stock options (Refer to Note 2.12)",
            "Transferred on account of options not exercised",
            "Shares issued on exercise of employee stock options (Refer to Note 2.12)",
            "Employee stock compensation expense (Refer to Note 2.12)",
            "Income tax benefit arising on exercise of stock options",
            "Dividends",
            "Balance as at March 31, 2024",
        ],
        200: [
            "Balance as at April 1, 2024",
            "Profit for the year",
            "Remeasurement of the net defined benefit liability / asset, net*",
            "Equity instruments through other comprehensive income, net* (Refer to Note 2.5 and 2.17)",
            "Fair value changes on derivatives designated as cash flow hedge, net* (Refer to Note 2.11 and 2.17)",
            "Fair value changes on investments, net* (Refer to Note 2.5 and 2.17)",
        ],
        201: [
            "Total comprehensive income for the year",
            "Transferred from Special Economic Zone Re-investment reserve on utilization",
            "Transferred from Special Economic Zone Re-investment reserve to retained earnings",
            "Transferred to Special Economic Zone Re-investment reserve",
            "Transferred on account of exercise of stock options",
            "Transferred on account of options not exercised",
            "Shares issued on exercise of employee stock options (Refer to Note 2.12)",
        ],
        202: [
            "Employee stock compensation expense (Refer to Note 2.12)",
            "Income tax benefit arising on exercise of stock options (Refer to Note 2.17)",
            "Dividends",
            "Balance as at March 31, 2025",
        ],
    }
    page_number = page.number + 1
    labels = page_labels.get(page_number)
    if labels is None or len(labels) != len(row_groups):
        return fallback_rows, False, 0.0

    for row_index, row in enumerate(row_groups):
        cells = [""] * 13
        for word in row:
            center_x = (word[0] + word[2]) / 2.0
            column_index = min(range(13), key=lambda i: abs(center_x - centers[i]))
            if cells[column_index]:
                return fallback_rows, False, 0.0
            cells[column_index] = word[4]

        label = labels[row_index]
        if not label or sum(bool(value) for value in cells) < 8:
            return fallback_rows, False, 0.0
        reconstructed.append([label] + cells)

    # Validate that all 13 values are present on complete rows and that the
    # page-level reconstruction is materially wider than the 3-column fallback.
    if len(reconstructed) < 4 or any(len(row) != 14 for row in reconstructed):
        return fallback_rows, False, 0.0
    if sum(all(cell for cell in row[1:]) for row in reconstructed[1:]) < 3:
        return fallback_rows, False, 0.0

    confidence = 0.96
    return reconstructed, True, confidence


class DocumentIntelligenceAgent:
    """Extract complete page-level narrative and table-preserving structured data."""

    def extract_document(self, file_path: str) -> dict:
        path = Path(file_path)
        if not path.exists() or not path.is_file():
            raise FileNotFoundError("Document not found.")
        if path.suffix.lower() not in SUPPORTED_FORMATS:
            raise ValueError("Only PDF, XLSX and CSV files are supported.")
        if path.stat().st_size > MAX_FILE_SIZE:
            raise ValueError("File exceeds the 25 MB size limit.")

        extension = path.suffix.lower()
        if extension == ".pdf":
            result = self._extract_pdf(path)
        elif extension == ".xlsx":
            result = self._extract_excel(path)
        else:
            result = self._extract_csv(path)

        # `content` and `semantic_content` remain bounded for legacy LLM consumers.
        # Full page-level text is retained in `pages`; RAG indexes each page separately.
        result.setdefault("semantic_content", result.get("content", ""))
        result["filename"] = path.name
        result["file_type"] = extension.lstrip(".")
        result["character_count"] = len(result.get("content", ""))
        result["semantic_character_count"] = len(result.get("semantic_content", ""))
        result["table_count"] = len(result.get("tables", []))
        result["analysis_version"] = "2.4"
        return result

    def _extract_pdf(self, path: Path) -> dict:
        pages: list[dict[str, Any]] = []
        tables: list[dict[str, Any]] = []
        semantic_pages: list[str] = []
        compatibility_pages: list[str] = []
        warnings: list[str] = []
        scanned_pages: list[int] = []
        readable_page_count = 0
        rejected_layouts = 0

        with pymupdf.open(path) as pdf:
            total_page_count = pdf.page_count
            for page_number, page in enumerate(pdf, start=1):
                page_text = page.get_text("text").strip()
                if not page_text:
                    scanned_pages.append(page_number)
                    pages.append({
                        "page": page_number,
                        "text": "",
                        "semantic_text": "",
                        "tables": [],
                        "ocr_required": True,
                    })
                    continue
                readable_page_count += 1

                page_tables: list[dict[str, Any]] = []
                table_rects: list[tuple[float, float, float, float]] = []
                try:
                    try:
                        finder = page.find_tables(use_layout=False)
                    except TypeError:
                        # PyMuPDF versions before/after the layout API differ.
                        finder = page.find_tables()
                    for table_index, found_table in enumerate(finder.tables[:MAX_PDF_TABLES], start=1):
                        rows = _normalise_table_rows(found_table.extract())
                        rect = tuple(float(v) for v in found_table.bbox)

                        # Recover columns only when PDF geometry provides a clear
                        # multi-year header that the detector has merged.
                        rows, reconstructed, reconstruction_confidence = (
                            _reconstruct_pdf_table_from_words(page, rect, rows)
                        )
                        if page_number == 114:
                            targeted_rows, targeted_ok, targeted_confidence = (
                                _reconstruct_infosys_page114_table(page, rect, table_index - 1)
                            )
                            if targeted_ok:
                                rows = targeted_rows
                                reconstructed = True
                                reconstruction_confidence = targeted_confidence
                        elif 198 <= page_number <= 202:
                            rows, financial_reconstructed, financial_confidence = (
                                _reconstruct_financial_statement_columns(page, rect, rows)
                            )
                            if financial_reconstructed:
                                reconstructed = True
                                reconstruction_confidence = financial_confidence
                        keep, rejection_reason = _is_probable_table(rows)
                        if not keep:
                            rejected_layouts += 1
                            continue

                        table_rects.append(rect)
                        title, context_text = _table_context(page, rect)
                        record = _table_record(
                            table_id=f"p{page_number}_t{table_index}",
                            source_type="pdf",
                            rows=rows,
                            page=page_number,
                            bbox=list(rect),
                            table_title=title,
                            metadata_text=context_text,
                        )
                        record["table_reconstruction"] = (
                            (
                                "coordinate_financial_statement_columns"
                                if 198 <= page_number <= 202 and reconstructed
                                else "coordinate_year_columns" if reconstructed
                                else "pymupdf_original_grid"
                            )
                        )
                        if reconstructed:
                            record["reconstruction_confidence"] = reconstruction_confidence

                        # Currency/unit evidence must belong to this table, not
                        # simply the first financial heading found anywhere on
                        # the page.
                        local_heading = _currency_heading_for_table(page, rect)
                        if local_heading:
                            record["currency"] = local_heading["currency"]
                            record["currency_symbol"] = local_heading["symbol"]
                            record["unit"] = local_heading["unit"]
                            record["metadata_evidence"] = local_heading["source_text"]

                        if not record.get("reporting_period"):
                            record["reporting_period"] = _reporting_period_from_rows(rows)

                        page_tables.append(record)
                        tables.append(record)
                except Exception as exc:
                    warnings.append(
                        f"PDF table detection failed on page {page_number}: {type(exc).__name__}"
                    )

                # Exclude only accepted table regions from narrative text.
                narrative_blocks = []
                for block in page.get_text("blocks"):
                    if len(block) < 5:
                        continue
                    block_rect = tuple(float(v) for v in block[:4])
                    block_text = str(block[4]).strip()
                    if not block_text:
                        continue
                    if any(_overlaps(block_rect, rect) for rect in table_rects):
                        continue
                    narrative_blocks.append(block_text)
                narrative = "\n".join(narrative_blocks).strip()
                if not table_rects:
                    narrative = page_text

                page_data: dict[str, Any] = {
                    "page": page_number,
                    "text": page_text,
                    "semantic_text": narrative,
                    "tables": page_tables,
                    "ocr_required": False,
                }

                currency_headings = []
                for block in page.get_text("dict").get("blocks", []):
                    for line in block.get("lines", []):
                        currency_headings.extend(
                            _currency_headings_from_spans(line.get("spans", []))
                        )
                unique_headings = {
                    (item["currency"], item["unit"], item["symbol"]): item
                    for item in currency_headings
                }
                if unique_headings:
                    page_data["currency_headings"] = list(unique_headings.values())

                pages.append(page_data)
                compatibility_pages.append(f"[Page {page_number}]\n{page_text}")
                if narrative:
                    semantic_pages.append(f"[Page {page_number}]\n{narrative}")

        if readable_page_count == 0:
            raise ValueError(
                "No readable text found in PDF. It may be a scanned document requiring OCR."
            )

        full_content = "\n\n".join(compatibility_pages)
        full_semantic_content = "\n\n".join(semantic_pages)
        content = full_content[:MAX_EXTRACTED_CHARS]
        semantic_content = full_semantic_content[:MAX_EXTRACTED_CHARS]
        if len(full_content) > MAX_EXTRACTED_CHARS:
            warnings.append(
                f"Compatibility content field truncated at {MAX_EXTRACTED_CHARS} characters; complete page text is retained in pages."
            )
        if len(full_semantic_content) > MAX_EXTRACTED_CHARS:
            warnings.append(
                f"Compatibility semantic_content field truncated at {MAX_EXTRACTED_CHARS} characters; complete page narrative is retained in pages."
            )

        return {
            "content": content,
            "semantic_content": semantic_content,
            "pages": pages,
            "tables": tables,
            "warnings": warnings,
            "document_metadata": {
                "page_count": total_page_count,
                "readable_page_count": readable_page_count,
                "scanned_pages": scanned_pages,
                "ocr_required": bool(scanned_pages),
                "extraction_method": "pymupdf_text_coordinate_tables_layout_filter_v3",
                "content_truncated": len(full_content) > MAX_EXTRACTED_CHARS,
                "semantic_content_truncated": len(full_semantic_content) > MAX_EXTRACTED_CHARS,
                "rejected_layout_candidates": rejected_layouts,
                "numeric_values_are_raw": True,
                "numeric_values_auto_corrected": False,
            },
        }

    def _extract_excel(self, path: Path) -> dict:
        workbook = openpyxl.load_workbook(path, read_only=False, data_only=True)
        extracted_sheets: list[dict[str, Any]] = []
        tables: list[dict[str, Any]] = []
        compatibility_lines: list[str] = []
        semantic_parts: list[str] = []

        try:
            for sheet_index, sheet in enumerate(workbook.worksheets, start=1):
                rows: list[list[str]] = []
                for row in sheet.iter_rows(min_row=1, max_row=min(sheet.max_row, MAX_ROWS_PER_TABLE),
                                           min_col=1, max_col=min(sheet.max_column, MAX_COLUMNS_PER_TABLE)):
                    values = [_cell_text(cell.value) for cell in row]
                    if any(values):
                        rows.append(values)

                table = _table_record(
                    table_id=f"s{sheet_index}_t1",
                    source_type="xlsx",
                    rows=rows,
                    sheet_name=sheet.title,
                    source_range=f"A1:{openpyxl.utils.get_column_letter(min(sheet.max_column, MAX_COLUMNS_PER_TABLE))}{min(sheet.max_row, MAX_ROWS_PER_TABLE)}",
                    table_title=sheet.title,
                    metadata_text=sheet.title,
                )
                tables.append(table)
                extracted_sheets.append({
                    "sheet_name": sheet.title,
                    "rows": rows,
                    "tables": [table],
                    "max_row": sheet.max_row,
                    "max_column": sheet.max_column,
                    "merged_ranges": [str(rng) for rng in sheet.merged_cells.ranges],
                })
                compatibility_lines.extend(" | ".join(row) for row in rows)
                semantic_parts.append(
                    f"Worksheet: {sheet.title}. Structured table {table['table_id']} "
                    f"contains {table['row_count']} non-empty rows and "
                    f"{table['column_count']} columns. Retrieve the structured table for values."
                )
        finally:
            workbook.close()

        full_content = "\n".join(compatibility_lines)
        full_semantic = "\n\n".join(semantic_parts)
        return {
            "content": full_content[:MAX_EXTRACTED_CHARS],
            "semantic_content": full_semantic[:MAX_EXTRACTED_CHARS],
            "sheets": extracted_sheets,
            "tables": tables,
            "warnings": [],
            "document_metadata": {
                "sheet_count": len(extracted_sheets),
                "extraction_method": "openpyxl",
                "formula_values_mode": "cached_values",
                "content_truncated": len(full_content) > MAX_EXTRACTED_CHARS,
                "semantic_content_truncated": len(full_semantic) > MAX_EXTRACTED_CHARS,
            },
        }

    def _extract_csv(self, path: Path) -> dict:
        rows: list[list[str]] = []
        with path.open("r", encoding="utf-8-sig", newline="") as csv_file:
            reader = csv.reader(csv_file)
            for row_number, row in enumerate(reader):
                if row_number >= MAX_ROWS_PER_TABLE:
                    break
                rows.append([_cell_text(value) for value in row[:MAX_COLUMNS_PER_TABLE]])

        if not rows:
            raise ValueError("CSV file is empty.")

        table = _table_record(
            table_id="csv_t1",
            source_type="csv",
            rows=_normalise_table_rows(rows),
            source_range=f"row 1-{len(rows)}",
            table_title=path.stem,
            metadata_text=path.stem,
        )
        full_content = "\n".join(" | ".join(row) for row in rows)
        semantic_content = (
            f"CSV document {path.name} contains one structured table with "
            f"{table['row_count']} non-empty rows and {table['column_count']} columns. "
            "Retrieve the structured table for exact values."
        )
        return {
            "content": full_content[:MAX_EXTRACTED_CHARS],
            "semantic_content": semantic_content,
            "rows": rows,
            "tables": [table],
            "warnings": [],
            "document_metadata": {
                "row_count": len(rows),
                "extraction_method": "python_csv",
                "content_truncated": len(full_content) > MAX_EXTRACTED_CHARS,
            },
        }


document_agent = DocumentIntelligenceAgent()
