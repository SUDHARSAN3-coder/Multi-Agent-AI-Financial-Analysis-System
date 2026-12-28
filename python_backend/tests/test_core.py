"""Executable unit tests for pure-Python MarketPulse backend core modules."""
from __future__ import annotations

import asyncio
import importlib
import os
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from app import config as config_mod
from app.chunking import build_narrative_chunks, build_observation_and_evidence_chunks, build_table_chunks
from app.decimal_parser import parse_decimal_safe, safe_ratio_decimal
from app.document_parser import detect_statement_type
from app.llm_provider import call_llm, classify_error, provider_status
from app.retrieval_rrf import hybrid_search
from app.table_ir import StructuredTableIR, normalize_period_label
from app.workflow import classify_research_intent, execute_upload_workflow, run_upload_pipeline_core


class TestConfigHardening(unittest.TestCase):
    def test_empty_env_strings_do_not_crash(self) -> None:
        env = {
            "PYTHON_BACKEND_PORT": "",
            "AI_PROVIDER_TIMEOUT_SECONDS": "",
            "WORKFLOW_MAX_RETRIES": "",
            "EMBEDDING_DIM": "",
            "MAX_UPLOAD_MB": "",
            "CORS_ALLOWED_ORIGINS": "*",
            "SQL_HOST": "localhost",
            "SQL_PORT": "",
            "SQL_DB_NAME": "marketpulse",
            "SQL_USER": "app@user",
            "SQL_PASSWORD": "p@ss:word/1#2",
            "DATABASE_URL": "",
        }
        with patch.dict(os.environ, env, clear=False):
            reloaded = importlib.reload(config_mod)
            s = reloaded.Settings()
            self.assertEqual(s.port, 8000)
            self.assertEqual(s.llm_timeout_seconds, 45.0)
            self.assertEqual(s.max_retries, 2)
            self.assertEqual(s.embedding_dim, 384)
            self.assertNotIn("*", s.cors_origins)
            self.assertIn("app%40user", s.database_url)
            self.assertIn("p%40ss%3Aword%2F1%232", s.database_url)
        importlib.reload(config_mod)


class TestDecimalParser(unittest.TestCase):
    def test_preserves_exact_decimals(self) -> None:
        r = parse_decimal_safe("125.75")
        self.assertEqual(r.status, "VERIFIED")
        self.assertEqual(r.normalized_value, Decimal("125.75"))
        self.assertEqual(r.raw_value_text, "125.75")

    def test_preserves_parenthetical_and_currency_prefixed_negatives(self) -> None:
        for raw, expected in (
            ("(125.75)", Decimal("-125.75")),
            ("₹ (1,250.50)", Decimal("-1250.50")),
            ("₹ -1,250.50", Decimal("-1250.50")),
            ("(₹ 1,62,990.50)", Decimal("-162990.50")),
        ):
            r = parse_decimal_safe(raw)
            self.assertEqual(r.status, "VERIFIED", f"Failed on {raw}: {r}")
            self.assertTrue(r.is_negative, f"Expected negative for {raw}")
            self.assertEqual(r.normalized_value, expected)

    def test_indian_and_european_formats_and_unit_period(self) -> None:
        ind = parse_decimal_safe("₹ 1,62,990.50 crore")
        self.assertEqual(ind.status, "VERIFIED")
        self.assertEqual(ind.normalized_value, Decimal("162990.50"))
        self.assertEqual(ind.currency, "INR")
        self.assertEqual(ind.unit, "crore")

        ind_cr_dot = parse_decimal_safe("₹ 1,62,990.50 Cr.")
        self.assertEqual(ind_cr_dot.status, "VERIFIED")
        self.assertEqual(ind_cr_dot.normalized_value, Decimal("162990.50"))
        self.assertEqual(ind_cr_dot.currency, "INR")
        self.assertEqual(ind_cr_dot.unit, "crore")

        eur = parse_decimal_safe("1.250,75")
        self.assertEqual(eur.status, "VERIFIED")
        self.assertEqual(eur.normalized_value, Decimal("1250.75"))
        self.assertEqual(eur.locale_format, "european")

    def test_missing_never_zero_and_malformed_grouping_flagged(self) -> None:
        for token in ("", "—", "-", "N/A"):
            r = parse_decimal_safe(token)
            self.assertEqual(r.status, "MISSING")
            self.assertIsNone(r.normalized_value)
            self.assertTrue(r.is_missing)

        for bad in ("125,75", "12,34,56", "1,23,4567", "NaN", "inf"):
            amb = parse_decimal_safe(bad)
            self.assertEqual(amb.status, "NEEDS_REVIEW", f"Expected NEEDS_REVIEW for {bad}, got {amb}")
            self.assertIsNone(amb.normalized_value)

    def test_safe_ratio_decimal(self) -> None:
        self.assertIsNone(safe_ratio_decimal(Decimal("100"), Decimal("0")))
        self.assertIsNone(safe_ratio_decimal(Decimal("NaN"), Decimal("10")))
        self.assertIsNone(safe_ratio_decimal(Decimal("10"), Decimal("Infinity")))
        self.assertEqual(safe_ratio_decimal(Decimal("50"), Decimal("200"), Decimal("100")), Decimal("25.00"))


class TestTableIRAndChunking(unittest.TestCase):
    def test_period_normalization_and_empty_row_skip(self) -> None:
        self.assertEqual(normalize_period_label("FY 25"), "FY2025")
        self.assertEqual(normalize_period_label("FY2024-25"), "FY2025")
        self.assertEqual(normalize_period_label("Q1 FY25"), "Q1FY2025")

        tbl = StructuredTableIR(
            table_id="t1",
            document_id="doc1",
            page_number=1,
            title="P&L",
            headers=["Particulars", "FY 25", "FY2024-25"],
            rows=[["Revenue", "100", "120"], ["", "999", "888"]],
            statement_type="consolidated",
        )
        tbl.build_cells()
        obs = tbl.to_observations("acme")
        self.assertEqual(len(obs), 2)
        self.assertTrue(all(o["financial_year"] == "FY2025" for o in obs))
        self.assertTrue(all(o["metric_code"] == "revenue" for o in obs))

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
        self.assertEqual(len(obs), 5)
        fy24_rev = next(o for o in obs if o["metric_code"] == "revenue" and o["financial_year"] == "FY2024")
        self.assertEqual(fy24_rev["value_numeric"], "125.75")
        self.assertEqual(fy24_rev["source_page"], 42)
        self.assertEqual(fy24_rev["currency"], "INR")
        self.assertEqual(fy24_rev["unit"], "crore")

        fy23_loss = next(o for o in obs if o["metric_code"] == "net_loss" and o["financial_year"] == "FY2023")
        self.assertEqual(fy23_loss["value_numeric"], "-10.50")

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


class TestCloudLLMProviderFallback(unittest.TestCase):
    def test_provider_status_includes_all_three(self) -> None:
        statuses = provider_status()
        self.assertEqual({s["provider"] for s in statuses}, {"groq", "gemini", "openrouter"})
        self.assertTrue(all(s["supported_in_python"] for s in statuses))

    def test_fallback_skips_retries_on_401_and_falls_back_through_gemini_to_openrouter(self) -> None:
        class FakeHttpError(Exception):
            def __init__(self, msg: str, status_code: int) -> None:
                super().__init__(msg)
                self.status_code = status_code

        calls: list[str] = []

        async def mock_transport(provider: str, model: str, messages: list[dict[str, str]]) -> str:
            calls.append(provider)
            if provider == "groq":
                raise FakeHttpError("Unauthorized gsk_secret1234567890abcdef", 401)
            if provider == "gemini":
                raise FakeHttpError("Rate limit hit", 429)
            return "Verified answer from openrouter"

        err_type, retryable, code = classify_error(FakeHttpError("Unauthorized", 401))
        self.assertEqual((err_type, retryable, code), ("permanent_auth", False, 401))

        res = asyncio.run(
            call_llm(
                [{"role": "user", "content": "test"}],
                provider_order=("groq", "gemini", "openrouter"),
                max_retries=1,
                transport_invoker=mock_transport,
            )
        )
        self.assertEqual(res["provider"], "openrouter")
        self.assertTrue(res["fallback_occurred"])
        self.assertEqual(calls.count("groq"), 1)  # 401 MUST NOT retry
        self.assertEqual(calls.count("gemini"), 2)  # 429 retries once then falls back
        self.assertEqual(calls.count("openrouter"), 1)


class TestHybridRetrievalAndWorkflow(unittest.TestCase):
    def test_statement_type_detection(self) -> None:
        self.assertEqual(detect_statement_type("Consolidated Balance Sheet"), "consolidated")
        self.assertEqual(detect_statement_type("Standalone Statement of Profit"), "standalone")
        self.assertEqual(detect_statement_type("Consolidated and Standalone notes"), "unknown")

    def test_bm25_rrf_metadata_filter_and_reranker_length_guard(self) -> None:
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

        # Mismatched reranker output must not drop candidates
        res_bad_rerank = hybrid_search("revenue", chunks, top_k=5, reranker=lambda q, c: [1.0])
        self.assertEqual(len(res_bad_rerank), 2)

    def test_intent_routing_selective_agents(self) -> None:
        self.assertEqual(classify_research_intent("What was revenue in FY2025?")["required_agents"], ["research"])
        self.assertIn("comparison", classify_research_intent("Compare Apple vs Microsoft")["required_agents"])
        self.assertIn("red_flag", classify_research_intent("Identify auditor material weakness risks")["required_agents"])
        self.assertIn("report", classify_research_intent("Generate PDF research report")["required_agents"])

    def test_missing_file_aborts_cleanly(self) -> None:
        out = run_upload_pipeline_core(Path("/nonexistent/missing.csv"), "doc-missing", "abc", "ABC Ltd")
        self.assertEqual(out["status"], "failed")
        self.assertEqual(out["current_node"], "validate_upload")

    def test_csv_upload_pipeline_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "abc_consolidated.csv"
            p.write_text(
                "Metric,FY2023,FY2024,FY2025\nRevenue,100.25,125.75,150.50\nOperating Cash Flow,(25.50),40.00,60.25\n",
                encoding="utf-8",
            )
            out = execute_upload_workflow(p, "doc-csv-1", "abc", "ABC Ltd")
            self.assertEqual(out["status"], "completed")
            self.assertEqual(len(out["validated_observations"]), 6)
            self.assertEqual(len(out["review_queue"]), 0)
            self.assertTrue(any(r["category"] == "negative_performance" for r in out["risk_findings"]))
            types = {c["chunk_type"] for c in out["chunks"]}
            self.assertEqual(types, {"narrative", "table", "observation", "evidence"})


class TestDatabaseArchitectureHardening(unittest.TestCase):
    def test_redact_db_error_strips_credentials(self) -> None:
        from app.db import redact_db_error

        raw = (
            "Connection failed: postgresql://appuser:supersecret@db.internal:5432/marketpulse "
            "password=my_pass token=tok_123 Bearer abc.def.ghi AIzaSyDummyKey123456789012345"
        )
        redacted = redact_db_error(raw)
        self.assertNotIn("supersecret", redacted)
        self.assertNotIn("my_pass", redacted)
        self.assertNotIn("tok_123", redacted)
        self.assertNotIn("abc.def.ghi", redacted)
        self.assertNotIn("AIzaSyDummyKey", redacted)
        self.assertIn("postgresql://[REDACTED]", redacted)

    def test_validate_vector_dimensions_never_truncates_or_pads(self) -> None:
        from app.db import check_vector_readiness, validate_vector_dimensions

        self.assertTrue(validate_vector_dimensions([0.1, 0.2, 0.3], expected_dim=3)["valid"])
        mismatch = validate_vector_dimensions([0.1, 0.2], expected_dim=3)
        self.assertFalse(mismatch["valid"])
        self.assertEqual(mismatch["reason"], "dimension_mismatch_expected_3_got_2")
        self.assertFalse(validate_vector_dimensions([0.1, float("nan")], expected_dim=2)["valid"])
        self.assertFalse(validate_vector_dimensions([], expected_dim=3)["valid"])
        self.assertFalse(validate_vector_dimensions("not-a-vec", expected_dim=3)["valid"])
        readiness = check_vector_readiness()
        self.assertFalse(readiness["fixed_dim_vector_index_created"])
        self.assertIn("embedding_dim", readiness)

    def test_search_chunks_fts_rejects_disallowed_table_and_invalid_user(self) -> None:
        from app.db import search_chunks_fts

        with self.assertRaises(ValueError):
            search_chunks_fts("revenue", table="users; DROP TABLE users;--")
        with self.assertRaises(ValueError):
            search_chunks_fts("revenue", user_id=0)
        with self.assertRaises(ValueError):
            search_chunks_fts("revenue", user_id=True)  # type: ignore[arg-type]

    def test_persist_observations_rolls_back_and_redacts_on_error(self) -> None:
        from app import db as db_mod

        rolled_back = {"called": False}

        class FakeCursor:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def executemany(self, sql, params):
                raise RuntimeError("ERROR at postgresql://admin:topsecret@localhost/db")

        class FakeConn:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def cursor(self):
                return FakeCursor()

            def commit(self):
                raise AssertionError("commit must not be called on failure")

            def rollback(self):
                rolled_back["called"] = True

        with patch.object(db_mod, "get_conn", return_value=FakeConn()):
            with self.assertRaises(RuntimeError) as ctx:
                db_mod.persist_observations(
                    [
                        {
                            "company_id": "acme",
                            "document_id": "doc1",
                            "metric_code": "revenue",
                            "metric_label": "Revenue",
                            "financial_year": "FY2025",
                            "period_type": "annual",
                            "statement_type": "consolidated",
                            "value_raw_text": "100",
                            "value_numeric": "100",
                            "currency": "INR",
                            "unit": "crore",
                            "scale_factor": "1",
                            "source_page": 1,
                            "table_id": "t1",
                            "row_index": 1,
                            "column_index": 1,
                            "row_label": "Revenue",
                            "column_header": "FY2025",
                            "evidence_text": "Revenue 100",
                            "validation_status": "VERIFIED",
                            "review_reason": None,
                        }
                    ],
                    user_id=7,
                )
        self.assertTrue(rolled_back["called"])
        self.assertNotIn("topsecret", str(ctx.exception))
        self.assertIn("postgresql://[REDACTED]", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
