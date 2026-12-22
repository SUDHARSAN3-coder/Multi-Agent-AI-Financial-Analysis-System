# MarketPulse Stage 1.1 — PDF extraction quality patch

## Included
- Conservative filtering of sparse, non-numeric PDF layout candidates that are commonly narrative/diagram blocks.
- Table titles are selected from the closest compact text block immediately above the table, with horizontal overlap checks. Long paragraph blocks are not promoted to titles.
- Each table includes a density score and `numeric_quality_flags`. Suspicious values with a trailing decimal separator split onto another line are flagged for review; values are never silently rewritten.
- Every PDF page is represented in `pages`, including pages with no extractable text. Such pages carry `ocr_required: true` and are listed in `document_metadata.scanned_pages`.
- `document_metadata.page_count` reports the actual PDF page count; `readable_page_count` is separate.
- The legacy `content` and `semantic_content` fields remain capped at 200,000 characters for compatibility. Explicit truncation flags/warnings are emitted, while complete page-level text remains available in `pages`.
- `analysis_version` is now `2.1`.

## Compatibility / data safety
- No API routes, SQL schema, ChromaDB collection names, embedding model, or vector database paths were changed.
- No existing DB or Chroma data is included for replacement.
- No financial number is automatically "corrected". A split decimal marker is an audit flag because text extraction alone cannot prove where the decimal belongs.
- RAG already indexes page-level `semantic_text` through `_document_sections`; this patch retains that interface.

## Not included yet
- OCR engine integration. Scanned pages are detected and marked, not OCR'd.
- Chart/graph numeric extraction.
- Full reconstruction of multi-level/merged PDF table headers or column alignment from glyph coordinates.
- A separate SQL structured-table retrieval service.

## Validation
- `backend/tests/test_document_agent.py`: 13 tests passed in isolated test execution.
- The full project pytest startup was not run in this build environment because the project-wide `conftest.py` imports `groq`, which is not installed in the build environment.
- A PyMuPDF smoke test confirmed a normal financial table, INR/crore/FY metadata, page provenance, and scanned-page marking.
