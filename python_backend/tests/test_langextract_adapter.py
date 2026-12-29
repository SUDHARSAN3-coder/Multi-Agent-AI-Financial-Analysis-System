"""Unit tests for optional Google LangExtract adapter and embedding compatibility reporting."""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from app.db import check_vector_readiness
from app.langextract_adapter import (
    extract_financial_observations_with_langextract,
    get_langextract_status,
)


class TestLangExtractAdapter(unittest.TestCase):
    def test_reports_disabled_when_flag_false(self) -> None:
        with patch.dict(os.environ, {"LANGEXTRACT_ENABLED": "false"}, clear=False):
            status = get_langextract_status()
            self.assertEqual(status["status"], "disabled")
            self.assertFalse(status["enabled"])
            out = extract_financial_observations_with_langextract("Revenue 100", document_id="doc-1")
            self.assertEqual(out["status"], "disabled")
            self.assertEqual(out["observations"], [])

    def test_reports_not_installed_when_package_missing(self) -> None:
        with patch.dict(os.environ, {"LANGEXTRACT_ENABLED": "true"}, clear=False):
            with patch("app.langextract_adapter._langextract_installed", return_value=False):
                status = get_langextract_status()
                self.assertEqual(status["status"], "not_installed")
                out = extract_financial_observations_with_langextract("Revenue 100", document_id="doc-2")
                self.assertEqual(out["status"], "not_installed")
                self.assertEqual(out["observations"], [])

    def test_reports_embedding_compatibility_status(self) -> None:
        readiness = check_vector_readiness()
        self.assertIn("embedding_compatibility_status", readiness)
        self.assertIn(
            readiness["embedding_compatibility_status"],
            {"unverified_python_default", "aligned_with_node_model", "mismatch_risk"},
        )


if __name__ == "__main__":
    unittest.main()
