from collections.abc import Generator
from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker

from backend.core.config import get_settings
from backend.database.base import Base

def _build_engine(database_url: str):
    url = make_url(database_url)
    if url.get_backend_name() == "sqlite":
        database = url.database
        if database and database != ":memory:":
            Path(database).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
        return create_engine(
            database_url,
            connect_args={"check_same_thread": False},
        )
    return create_engine(database_url, pool_pre_ping=True)

engine = _build_engine(get_settings().database_url)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)

def configure_database(database_url: str) -> None:
    """Reconfigure the database; useful for isolated tests and deployments."""
    global engine, SessionLocal
    engine.dispose()
    engine = _build_engine(database_url)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)

def init_db() -> None:
    # Import models so SQLAlchemy registers their tables before create_all.
    from backend.models import ai_request, comparison, document, execution, research_session  # noqa: F401
    Base.metadata.create_all(bind=engine)
    # A process may stop after a request was written but before its state was
    # finalized. Leave its payload available for a safe retry on the next run.
    from backend.services.ai_request_queue import recover_interrupted_requests
    recover_interrupted_requests()

def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
