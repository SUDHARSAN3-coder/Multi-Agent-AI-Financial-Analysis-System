"""Keep the automated suite offline and isolated from the user's project data."""

import pytest

from backend.database import connection
from backend.database.connection import init_db
from backend.services import ai_router, comparison_store, execution_store, usage_monitor


@pytest.fixture(autouse=True)
def isolate_provider_keys_and_database(tmp_path, monkeypatch):
    # Tests may only call mock providers; never load live credentials from .env.
    for name in ("GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"):
        monkeypatch.setenv(name, "")
    # Keep extraction tests deterministic; dedicated router tests cover concurrency.
    monkeypatch.setenv("MARKETPULSE_EXTRACTION_WORKERS", "1")
    previous_url = connection.engine.url.render_as_string(hide_password=False)
    connection.configure_database(f"sqlite:///{(tmp_path / 'marketpulse_tests.db').as_posix()}")
    init_db()
    execution_store.clear_memory_cache()
    comparison_store.clear_memory_cache()
    usage_monitor.reset_usage()
    ai_router._COOLDOWNS.clear()
    yield
    execution_store.clear_memory_cache()
    comparison_store.clear_memory_cache()
    ai_router._COOLDOWNS.clear()
    connection.configure_database(previous_url)
