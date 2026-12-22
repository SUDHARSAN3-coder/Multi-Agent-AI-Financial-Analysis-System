from datetime import datetime, timezone

from sqlalchemy import DateTime, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.database.base import Base


class ComparisonRecord(Base):
    """Persisted comparison outputs, including their source execution IDs."""

    __tablename__ = "comparison_results"

    comparison_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    comparison_kind: Mapped[str] = mapped_column(String(20), nullable=False, default="peer")
    mode: Mapped[str] = mapped_column(String(20), nullable=False)
    document_ids_json: Mapped[str] = mapped_column(Text, nullable=False)
    result_json: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)
