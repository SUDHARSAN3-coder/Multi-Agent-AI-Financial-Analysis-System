import unittest
from python_backend.app.config import _parse_database_url, _build_database_url


class TestConfigDatabaseValidation(unittest.TestCase):
    def test_parse_database_url_valid(self):
        url, reason = _parse_database_url("postgresql://user:pass@localhost:5432/db")
        self.assertEqual(url, "postgresql://user:pass@localhost:5432/db")
        self.assertIsNone(reason)

        url2, reason2 = _parse_database_url("postgres://user@/db?host=/cloudsql/proj:reg:inst")
        self.assertEqual(url2, "postgres://user@/db?host=/cloudsql/proj:reg:inst")
        self.assertIsNone(reason2)

    def test_parse_database_url_invalid(self):
        # Empty
        self.assertEqual(_parse_database_url("")[1], "empty")
        self.assertEqual(_parse_database_url("   ")[1], "empty")
        # Whitespace
        self.assertEqual(_parse_database_url("postgresql://user:pass@bad host/db")[1], "contains_whitespace")
        # Unsupported scheme / no scheme
        self.assertEqual(_parse_database_url("http://localhost:5432/db")[1], "unsupported_scheme")
        # Missing host
        self.assertEqual(_parse_database_url("postgresql:///db")[1], "missing_host")
        # Base (no scheme / unsupported scheme)
        self.assertEqual(_parse_database_url("base")[1], "unsupported_scheme")


if __name__ == "__main__":
    unittest.main()
