"""Environment-driven configuration for MarketPulse local Python backend."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote_plus

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parents[2] / ".env")
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
except ImportError:
    pass


def _env_str(name: str, default: str = "") -> str:
    val = os.getenv(name)
    return default if val is None or not val.strip() else val.strip()


def _env_int(name: str, default: int, *, minimum: int | None = None, maximum: int | None = None) -> int:
    raw = _env_str(name, "")
    if not raw:
        val = default
    else:
        try:
            val = int(raw)
        except ValueError:
            val = default
    if minimum is not None:
        val = max(minimum, val)
    if maximum is not None:
        val = min(maximum, val)
    return val


def _env_float(name: str, default: float, *, minimum: float | None = None, maximum: float | None = None) -> float:
    raw = _env_str(name, "")
    if not raw:
        val = default
    else:
        try:
            val = float(raw)
        except ValueError:
            val = default
    if minimum is not None:
        val = max(minimum, val)
    if maximum is not None:
        val = min(maximum, val)
    return val


import logging
from urllib.parse import urlparse, parse_qs

def _parse_database_url(raw_url: str | None) -> tuple[str | None, str | None]:
    if not raw_url or not raw_url.strip():
        return None, "empty"
    trimmed = raw_url.strip()
    if any(ch.isspace() for ch in trimmed):
        return None, "contains_whitespace"
    
    try:
        parsed = urlparse(trimmed)
    except Exception:
        return None, "invalid_url"
    
    if parsed.scheme not in {"postgres", "postgresql"}:
        return None, "unsupported_scheme"
    
    hostname = parsed.hostname
    query_params = parse_qs(parsed.query)
    unix_host = query_params.get("host", [""])[0]
    has_unix_socket = unix_host.startswith("/")
    
    if not hostname and not has_unix_socket:
        return None, "missing_host"
        
    return trimmed, None


def _build_database_url() -> str:
    direct = _env_str("DATABASE_URL", "")
    if direct:
        valid_url, reason = _parse_database_url(direct)
        if valid_url:
            return valid_url
        else:
            logging.warning("Ignoring invalid DATABASE_URL (reason: %s); falling back to SQL_* fields.", reason)
            
    host = _env_str("SQL_HOST", "")
    port = str(_env_int("SQL_PORT", 5432, minimum=1, maximum=65535))
    db_name = _env_str("SQL_DB_NAME", "")
    user = _env_str("SQL_USER", "")
    password = _env_str("SQL_PASSWORD", "")
    if not (host and db_name and user and password) or any(ch.isspace() for ch in host):
        return ""
    return f"postgresql://{quote_plus(user)}:{quote_plus(password)}@{host}:{port}/{quote_plus(db_name)}"


def _parse_cors_origins() -> tuple[str, ...]:
    raw = _env_str(
        "CORS_ALLOWED_ORIGINS",
        "http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173",
    )
    # Never permit wildcard '*' when credentials are enabled
    origins = tuple(o.strip() for o in raw.split(",") if o.strip() and o.strip() != "*")
    return origins or ("http://localhost:3000", "http://127.0.0.1:3000")


def _parse_provider_order() -> tuple[str, ...]:
    raw = _env_str("AI_PROVIDER_ORDER", "groq,gemini,openrouter")
    seen: list[str] = []
    for item in raw.split(","):
        p = item.strip().lower()
        if p in {"groq", "gemini", "openrouter"} and p not in seen:
            seen.append(p)
    return tuple(seen) or ("groq", "gemini", "openrouter")


@dataclass(frozen=True)
class Settings:
    port: int = field(default_factory=lambda: _env_int("PYTHON_BACKEND_PORT", 8000, minimum=1, maximum=65535))
    host: str = field(default_factory=lambda: _env_str("PYTHON_BACKEND_HOST", "127.0.0.1"))
    database_url: str = field(default_factory=_build_database_url)
    vector_backend: str = field(default_factory=lambda: _env_str("VECTOR_BACKEND", "pgvector").lower())
    upload_dir: Path = field(default_factory=lambda: Path(_env_str("UPLOAD_DIR", "./data/uploads")).resolve())
    max_upload_bytes: int = field(
        default_factory=lambda: _env_int("MAX_UPLOAD_MB", 25, minimum=1, maximum=100) * 1024 * 1024
    )
    rate_limit_per_minute: int = field(
        default_factory=lambda: _env_int("PYTHON_RATE_LIMIT_PER_MIN", 120, minimum=10, maximum=1000)
    )
    internal_api_key: str = field(default_factory=lambda: _env_str("PYTHON_BACKEND_API_KEY", ""))
    cors_origins: tuple[str, ...] = field(default_factory=_parse_cors_origins)

    # Cloud LLM providers (server-side environment variables only — never hardcoded keys)
    ai_provider_order: tuple[str, ...] = field(default_factory=_parse_provider_order)
    groq_api_key: str = field(default_factory=lambda: _env_str("GROQ_API_KEY", ""))
    groq_model: str = field(default_factory=lambda: _env_str("GROQ_MODEL", "openai/gpt-oss-120b"))
    gemini_api_key: str = field(default_factory=lambda: _env_str("GEMINI_API_KEY", ""))
    gemini_model: str = field(default_factory=lambda: _env_str("GEMINI_MODEL", "gemini-helium"))
    openrouter_api_key: str = field(default_factory=lambda: _env_str("OPENROUTER_API_KEY", ""))
    openrouter_model: str = field(default_factory=lambda: _env_str("OPENROUTER_MODEL", "meta-llama/llama-3.3-70b-instruct"))
    openrouter_site_url: str = field(default_factory=lambda: _env_str("OPENROUTER_SITE_URL", "http://localhost:3000"))
    llm_timeout_seconds: float = field(default_factory=lambda: _env_float("AI_PROVIDER_TIMEOUT_SECONDS", 45.0, minimum=1.0, maximum=180.0))
    max_retries: int = field(default_factory=lambda: _env_int("WORKFLOW_MAX_RETRIES", 2, minimum=0, maximum=5))

    # Embeddings
    embedding_model: str = field(default_factory=lambda: _env_str("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5"))
    embedding_dim: int = field(default_factory=lambda: _env_int("EMBEDDING_DIM", 384, minimum=1, maximum=8192))
    ocr_enabled: bool = field(default_factory=lambda: _env_str("OCR_ENABLED", "true").lower() in {"1", "true", "yes"})


settings = Settings()
