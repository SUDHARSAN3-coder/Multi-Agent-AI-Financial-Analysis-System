"""Executable unit tests for pure-Python MarketPulse backend core modules."""
from __future__ import annotations

import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

from app.chunking import build_narrative_chunks, build_observation_and_evidence_chunks, build_table_chunks
from app.decimal_parser import parse_decimal_safe, safe_ratio_decimal
from app.retrieval_rrf import hybrid_search
from app.table_ir import StructuredTableIR
from app.workflow import classify_research_intent, run_upload_pipeline_core


class TestDecimalParser(unittest.TestCase):
    def test_preserves_exact_decimals(self) -> None:
        r = parse_decimal_safe("125.75")
        self.assertEqual(r.status, "VERIFIED")
        self.assertEqual(r.normalized_value, Decimal("125.75"))
        self.assertEqual(r.raw_value_text, "125.75")

    def test_preserves_parenthetical_negative(self) -> None:
        r = parse_decimal_safe("(125.75)")
        self.assertEqual(r.status, "VERIFIED")
        self.assertTrue(r.is_negative)
        self.assertEqual(r.normalized_value, Decimal("-125.75"))

    def test_indian_and_european_formats(self) -> None:
        ind = parse_decimal_safe("₹ 1,62,990.50 crore")
        self.assertEqual(ind.status, "VERIFIED")
        self.assertEqual(ind.normalized_value, Decimal("162990.50"))
        self.assertEqual(ind.currency, "INR")
        self.assertEqual(ind.unit, "crore")

        eur = parse_decimal_safe("1.250,75")
        self.assertEqual(eur.status, "VERIFIED")
        self.assertEqual(eur.normalized_value, Decimal("1250.75"))
        self.assertEqual(eur.locale_format, "european")

    def test_missing_never_zero_and_ambiguous_flagged(self) -> None:
        for token in ("", "—", "-", "N/A"):
            r = parse_decimal_safe(token)
            self.assertEqual(r.status, "MISSING")
            self.assertIsNone(r.normalized_value)
            self.assertTrue(r.is_missing)

        amb = parse_decimal_safe("125,75")
        self.assertEqual(amb.status, "NEEDS_REVIEW")
        self.assertIsNone(amb.normalized_value)

    def test_safe_ratio_decimal(self) -> None:
        self.assertIsNone(safe_ratio_decimal(Decimal("100"), Decimal("0")))
        self.assertEqual(safe_ratio_decimal(Decimal("50"), Decimal("200"), Decimal("100")), Decimal("25.00"))


class TestTableIRAndChunking(unittest.TestCase):
    def test_one_row_per_observation_and_repeated_headers(self) -> None:
        tbl = StructuredTableIR(
            table_id="tbl_p42_1",
            document_id="doc1",
            page_number=42,
            title="Table 3: Statement of Profit and Loss",
            headers=["Metric", "FY2023", "FY2024", "FY2025"],
            rows=[
                ["Revenue", "100.25", "125.75", "150.50"],
                ["Net Loss", "(10.50)", "—", "25.00"],
            ],
            statement_type="consolidated",
            currency="INR",
            unit="crore",
        )
        tbl.build_cells()
        q = tbl.validate_quality()
        self.assertTrue(q["passed"])

        obs = tbl.to_observations("abc_ltd")
        # 6 cells minus 1 missing ("—") = 5 separate observations
        self.assertEqual(len(obs), 5)
        fy24_rev = next(o for o in obs if o["metric_code"] == "revenue" and o["financial_year"] == "FY2024")
        self.assertEqual(fy24_rev["value_numeric"], "125.75")
        self.assertEqual(fy24_rev["source_page"], 42)
        self.assertEqual(fy24_rev["currency"], "INR")
        self.assertEqual(fy24_rev["unit"], "crore")

        fy23_loss = next(o for o in obs if o["metric_code"] == "net_loss" and o["financial_year"] == "FY2023")
        self.assertEqual(fy23_loss["value_numeric"], "-10.50")

        # Table split repeats headers, unit, currency, periods on every chunk
        tchunks = build_table_chunks("ar.pdf", "ABC Ltd", tbl, rows_per_chunk=1)
        self.assertEqual(len(tchunks), 2)
        for tc in tchunks:
            self.assertEqual(tc.chunk_type, "table")
            self.assertIn("Metric | FY2023 | FY2024 | FY2025", tc.text)
            self.assertIn("Currency: INR", tc.text)
            self.assertIn("Unit: crore", tc.text)

        nchunks = build_narrative_chunks("doc1", "ar.pdf", "ABC Ltd", 1, "MD&A", "consolidated", "Revenue rose steadily in FY2025.")
        self.assertEqual(nchunks[0].chunk_type, "narrative")
        oe = build_observation_and_evidence_chunks("ar.pdf", "ABC Ltd", obs)
        self.assertTrue(any(c.chunk_type == "observation" for c in oe))
        self.assertTrue(any(c.chunk_type == "evidence" for c in oe))


class TestHybridRetrievalAndWorkflow(unittest.TestCase):
    def test_bm25_rrf_and_metadata_filter(self) -> None:
        chunks = [
            {
                "chunk_id": "c1",
                "document_id": "doc1",
                "company_name": "ABC Ltd",
                "chunk_type": "table",
                "statement_type": "consolidated",
                "periods": ["FY2025"],
                "page_start": 42,
                "text": "Revenue from operations FY2025 150.50 INR crore",
                "embedding": [0.9, 0.1, 0.0],
            },
            {
                "chunk_id": "c2",
                "document_id": "doc1",
                "company_name": "ABC Ltd",
                "chunk_type": "narrative",
                "statement_type": "standalone",
                "periods": ["FY2024"],
                "page_start": 10,
                "text": "Management commentary about offices and staff hiring.",
                "embedding": [0.1, 0.9, 0.0],
            },
        ]
        res = hybrid_search(
            "150.50 revenue FY2025",
            chunks,
            query_embedding=[0.95, 0.05, 0.0],
            filters={"statement_type": "consolidated"},
            top_k=5,
        )
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["chunk_id"], "c1")
        self.assertGreater(res[0]["retrieval_scores"]["bm25"], 0)
        self.assertGreater(res[0]["retrieval_scores"]["rrf"], 0)

    def test_intent_routing_selective_agents(self) -> None:
        self.assertEqual(classify_research_intent("What was revenue in FY2025?")["required_agents"], ["research"])
        self.assertIn("comparison", classify_research_intent("Compare Apple vs Microsoft")["required_agents"])
        self.assertIn("red_flag", classify_research_intent("Identify auditor material weakness risks")["required_agents"])
        self.assertIn("report", classify_research_intent("Generate PDF research report")["required_agents"])

    def test_csv_upload_pipeline_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "abc_consolidated.csv"
            p.write_text("Metric,FY2023,FY2024,FY2025\nRevenue,100.25,125.75,150.50\nOperating Cash Flow,(25.50),40.00,60.25\n", encoding="utf-8")
            out = run_upload_pipeline_core(p, "doc-csv-1", "abc", "ABC Ltd")
            self.assertEqual(out["status"], "completed")
            self.assertEqual(len(out["validated_observations"]), 6)
            self.assertEqual(len(out["review_queue"]), 0)
            self.assertTrue(any(r["category"] == "negative_performance" for r in out["risk_findings"]))
            types = {c["chunk_type"] for c in out["chunks"]}
            self.assertEqual(types, {"narrative", "table", "observation", "evidence"})


if __name__ == "__main__":
    unittest.main()
