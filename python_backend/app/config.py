"""Environment-driven configuration for MarketPulse local Python backend."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parents[2] / ".env")
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
except ImportError:
    pass


def _build_database_url() -> str:
    direct = os.getenv("DATABASE_URL", "").strip()
    if direct:
        return direct
    host = os.getenv("SQL_HOST", "").strip()
    port = os.getenv("SQL_PORT", "5432").strip()
    db_name = os.getenv("SQL_DB_NAME", "").strip()
    user = os.getenv("SQL_USER", "").strip()
    password = os.getenv("SQL_PASSWORD", "").strip()
    if not (host and db_name and user and password):
        return ""
    return f"postgresql://{user}:{password}@{host}:{port}/{db_name}"


@dataclass(frozen=True)
class Settings:
    port: int = int(os.getenv("PYTHON_BACKEND_PORT", "8000"))
    host: str = os.getenv("PYTHON_BACKEND_HOST", "127.0.0.1")
    database_url: str = field(default_factory=_build_database_url)
    vector_backend: str = os.getenv("VECTOR_BACKEND", "pgvector").strip().lower()
    upload_dir: Path = Path(os.getenv("UPLOAD_DIR", "./data/uploads")).resolve()
    cors_origins: tuple[str, ...] = tuple(
        o.strip()
        for o in os.getenv("CORS_ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173").split(",")
        if o.strip()
    )

    # Cloud LLM providers (server-side environment variables only — never hardcoded keys)
    ai_provider_order: tuple[str, ...] = tuple(
        p.strip().lower()
        for p in os.getenv("AI_PROVIDER_ORDER", "groq,gemini,openrouter").split(",")
        if p.strip().lower() in {"groq", "gemini", "openrouter"}
    )
    groq_api_key: str = os.getenv("GROQ_API_KEY", "").strip()
    groq_model: str = os.getenv("GROQ_MODEL", "openai/gpt-oss-120b").strip()
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "").strip()
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-helium").strip()
    openrouter_api_key: str = os.getenv("OPENROUTER_API_KEY", "").strip()
    openrouter_model: str = os.getenv("OPENROUTER_MODEL", "meta-llama/llama-3.3-70b-instruct").strip()
    llm_timeout_seconds: float = float(os.getenv("AI_PROVIDER_TIMEOUT_SECONDS", "45"))
    max_retries: int = int(os.getenv("WORKFLOW_MAX_RETRIES", "2"))

    # Embeddings
    embedding_model: str = os.getenv("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5").strip()
    embedding_dim: int = int(os.getenv("EMBEDDING_DIM", "384"))
    ocr_enabled: bool = os.getenv("OCR_ENABLED", "true").strip().lower() in {"1", "true", "yes"}


settings = Settings()
