from datetime import datetime
from pydantic import Field

from backend.schemas.common import APIModel

class DocumentCreate(APIModel):
    title: str = Field(default="", max_length=200)
    company: str = Field(default="", max_length=160)
    document_type: str = Field(default="other", max_length=60)
    fiscal_year: str = Field(default="", max_length=20)
    fiscal_period: str = Field(default="FY", max_length=20)
    file_name: str = Field(min_length=1, max_length=255)
    file_size: int = Field(default=0, ge=0)
    file_mime_type: str = Field(default="", max_length=120)
    source: str = Field(default="", max_length=500)
    status: str = Field(default="pending", max_length=30)
    notes: str | None = Field(default=None, max_length=4000)

class DocumentRead(APIModel):
    id: str
    session_id: str
    title: str
    company: str
    document_type: str
    fiscal_year: str
    fiscal_period: str
    file_name: str
    file_size: int
    file_mime_type: str
    source: str
    status: str
    notes: str | None
    created_at: datetime
