import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app.db import check_vector_readiness
from app.llm_provider import classify_error


class TestStage10Defects(unittest.TestCase):
    def test_classify_error_status_codes(self):
        self.assertEqual(classify_error(SimpleNamespace(status_code=401)), ("permanent_auth", False, 401))
        self.assertEqual(classify_error(SimpleNamespace(status_code=403)), ("permanent_auth", False, 403))
        self.assertEqual(classify_error(SimpleNamespace(status_code=404)), ("model_not_found", False, 404))
        self.assertEqual(classify_error(SimpleNamespace(status_code=408)), ("timeout", True, 408))
        self.assertEqual(classify_error(SimpleNamespace(status_code=400)), ("invalid_request", False, 400))
        self.assertEqual(classify_error(SimpleNamespace(status_code=422)), ("invalid_request", False, 422))
        self.assertEqual(classify_error(SimpleNamespace(status_code=429)), ("rate_limit", True, 429))
        self.assertEqual(classify_error(SimpleNamespace(status_code=503)), ("server_error", True, 503))

    def test_classify_error_messages(self):
        self.assertEqual(classify_error(RuntimeError("HTTP 403 forbidden access")), ("permanent_auth", False, 403))
        self.assertEqual(classify_error(RuntimeError("401 unauthorized")), ("permanent_auth", False, 401))
        self.assertEqual(classify_error(RuntimeError("model gemini-old not found")), ("model_not_found", False, 404))
        self.assertEqual(classify_error(TimeoutError("request timed out")), ("timeout", True, 504))
        self.assertEqual(classify_error(RuntimeError("rate limit exceeded 429")), ("rate_limit", True, 429))

    def test_check_vector_readiness_shared_contract(self):
        with patch("app.db.settings") as mock_settings:
            mock_settings.database_url = ""
            mock_settings.vector_backend = "pgvector"
            mock_settings.embedding_model = "BAAI/bge-small-en-v1.5"
            mock_settings.embedding_dim = 384
            default_status = check_vector_readiness()
            self.assertEqual(default_status["expected_shared_model"], "gemini-embedding-2")
            self.assertFalse(default_status["embedding_config_valid"])
            self.assertTrue(default_status["migration_required_on_change"])
            self.assertEqual(default_status["embedding_compatibility_status"], "unverified_python_default")

            mock_settings.embedding_model = "gemini-embedding-2"
            mock_settings.embedding_dim = 768
            aligned = check_vector_readiness()
            self.assertTrue(aligned["embedding_config_valid"])
            self.assertEqual(aligned["embedding_compatibility_status"], "aligned_with_node_model")

            mock_settings.embedding_dim = 0
            invalid = check_vector_readiness()
            self.assertFalse(invalid["embedding_config_valid"])
            self.assertEqual(invalid["embedding_compatibility_status"], "invalid_embedding_dim")


if __name__ == "__main__":
    unittest.main()
