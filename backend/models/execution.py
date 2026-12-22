from datetime import datetime, timezone

from sqlalchemy import DateTime, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.database.base import Base


class ExecutionSnapshot(Base):
    """Local, durable snapshot used by comparison history and document selection."""

    __tablename__ = "analysis_executions"

    execution_id: Mapped[str] = mapped_column(String(200), primary_key=True)
    content_hash: Mapped[str | None] = mapped_column(String(64), nullable=True, unique=True, index=True)
    result_json: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False, index=True)
