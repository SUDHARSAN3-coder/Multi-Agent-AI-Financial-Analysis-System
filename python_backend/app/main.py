"""MarketPulse Local Windows FastAPI Server.

Run locally:
    uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
"""
from __future__ import annotations

import hashlib
import shutil
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from .config import settings
from .db import check_health, is_db_configured, persist_observations
from .llm_provider import provider_status
from .retrieval_rrf import hybrid_search
from .workflow import classify_research_intent, run_upload_pipeline_core

app = FastAPI(title="MarketPulse Local Financial Research API", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Local in-memory index mirrors PostgreSQL when DB isn't yet provisioned
_LOCAL_CHUNKS: list[dict[str, Any]] = []
_LOCAL_DOCUMENTS: dict[str, dict[str, Any]] = {}
_LOCAL_HASHES: dict[str, str] = {}

ALLOWED_EXTENSIONS = {".pdf", ".xlsx", ".xlsm", ".csv", ".docx"}


class SearchRequest(BaseModel):
    query: str
    document_id: str | None = None
    filters: dict[str, Any] | None = None
    top_k: int = 8


class ChatRequest(BaseModel):
    execution_id: str
    question: str


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "backend": "python-fastapi",
        "database": check_health(),
        "vector_backend": settings.vector_backend,
        "llm_providers": provider_status(),
    }


@app.post("/api/documents/upload")
async def upload_document(
    file: UploadFile = File(...),
    company_name: str = Form(default=""),
) -> dict[str, Any]:
    filename = Path(file.filename or "document.pdf").name
    ext = Path(filename).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"Unsupported file type: {ext}. Allowed: PDF, XLSX, CSV, DOCX.")

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    content_hash = hashlib.sha256(content).hexdigest()
    if content_hash in _LOCAL_HASHES:
        existing_id = _LOCAL_HASHES[content_hash]
        return {"duplicate_upload": True, "document_id": existing_id, **_LOCAL_DOCUMENTS[existing_id]}

    settings.upload_dir.mkdir(parents=True, exist_ok=True)
    doc_id = f"{uuid.uuid4().hex}{ext}"
    saved_path = settings.upload_dir / doc_id
    saved_path.write_bytes(content)

    resolved_company = company_name.strip() or Path(filename).stem
    result = run_upload_pipeline_core(
        saved_path,
        document_id=doc_id,
        company_id=resolved_company.lower().replace(" ", "_"),
        company_name=resolved_company,
        ocr_enabled=settings.ocr_enabled,
        max_retries=settings.max_retries,
    )

    persisted_rows = 0
    if is_db_configured() and result.get("observations"):
        try:
            persisted_rows = persist_observations(result["observations"])
        except Exception as exc:
            result.setdefault("parsing_warnings", []).append(f"PostgreSQL persistence skipped: {exc}")

    _LOCAL_CHUNKS.extend(result.get("chunks") or [])
    summary = {
        "execution_id": doc_id,
        "document_id": doc_id,
        "filename": filename,
        "company_name": resolved_company,
        "status": result.get("status"),
        "classification": result.get("classification"),
        "table_count": len(result.get("tables") or []),
        "chunk_count": len(result.get("chunks") or []),
        "verified_observations": len(result.get("validated_observations") or []),
        "review_queue_count": len(result.get("review_queue") or []),
        "risk_findings": result.get("risk_findings") or [],
        "warnings": result.get("parsing_warnings") or [],
        "persisted_rows": persisted_rows,
        "events": result.get("events") or [],
        "observations": result.get("observations") or [],
    }
    _LOCAL_DOCUMENTS[doc_id] = summary
    _LOCAL_HASHES[content_hash] = doc_id
    return summary


@app.post("/api/research/search")
def research_search(payload: SearchRequest) -> dict[str, Any]:
    filters = dict(payload.filters or {})
    if payload.document_id and "document_id" not in filters:
        filters["document_id"] = payload.document_id
    hits = hybrid_search(payload.query, _LOCAL_CHUNKS, filters=filters, top_k=max(1, min(payload.top_k, 30)))
    return {"query": payload.query, "count": len(hits), "results": hits}


@app.post("/api/research/chat")
def research_chat(payload: ChatRequest) -> dict[str, Any]:
    intent = classify_research_intent(payload.question)
    hits = hybrid_search(
        payload.question,
        _LOCAL_CHUNKS,
        filters={"document_id": payload.execution_id},
        top_k=6,
    )
    if not hits:
        return {
            "execution_id": payload.execution_id,
            "intent": intent["intent"],
            "required_agents": intent["required_agents"],
            "answer": "Insufficient verified evidence found in the uploaded document for this question.",
            "citations": [],
            "provider": "deterministic_evidence",
        }
    lines = ["Source-grounded response:"]
    citations = []
    for idx, hit in enumerate(hits[:4], start=1):
        lines.append(f"[S{idx}] (p.{hit.get('page_start')}, {hit.get('chunk_type')}): {str(hit.get('text') or '')[:260]}")
        citations.append({
            "id": f"S{idx}",
            "chunk_id": hit.get("chunk_id"),
            "page": hit.get("page_start"),
            "table_id": hit.get("table_id"),
            "chunk_type": hit.get("chunk_type"),
            "scores": hit.get("retrieval_scores"),
        })
    return {
        "execution_id": payload.execution_id,
        "intent": intent["intent"],
        "required_agents": intent["required_agents"],
        "answer": "\n".join(lines),
        "citations": citations,
        "provider": "deterministic_evidence",
    }
