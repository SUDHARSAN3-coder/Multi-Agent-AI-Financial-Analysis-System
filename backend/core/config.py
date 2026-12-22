import os
from functools import lru_cache
from dotenv import load_dotenv

load_dotenv()

class Settings:
    app_name = os.getenv("APP_NAME", "MarketPulse")
    app_version = os.getenv("APP_VERSION", "1.0.0")
    app_env = os.getenv("APP_ENV", "development")
    database_url = os.getenv(
        "DATABASE_URL",
        "sqlite:///./database/marketpulse.db"
    )
    upload_dir = os.getenv("UPLOAD_DIR", "backend/uploads")

    @property
    def groq_model(self):
        return os.getenv("GROQ_MODEL", "openai/gpt-oss-120b")

    @property
    def gemini_model(self):
        return os.getenv("GEMINI_MODEL", "gemini-2.5-flash")

    @property
    def openrouter_model(self):
        return os.getenv("OPENROUTER_MODEL", "meta-llama/llama-3.3-70b-instruct")

    @property
    def ai_provider_timeout_seconds(self):
        try:
            return max(1, int(os.getenv("AI_PROVIDER_TIMEOUT_SECONDS", "45")))
        except (TypeError, ValueError):
            return 45

    @property
    def ai_router_429_cooldown_seconds(self):
        try:
            return max(1, int(os.getenv("AI_ROUTER_429_COOLDOWN_SECONDS", "30")))
        except (TypeError, ValueError):
            return 30

    @property
    def cors_origins_list(self):
        origins = os.getenv(
            "CORS_ORIGINS",
            "http://localhost:5500,http://127.0.0.1:5500,http://localhost:8080,http://127.0.0.1:8080"
        )
        return [item.strip() for item in origins.split(",") if item.strip()]

@lru_cache()
def get_settings():
    return Settings()
