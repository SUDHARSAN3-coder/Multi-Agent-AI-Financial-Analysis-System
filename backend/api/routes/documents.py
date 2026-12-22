import logging
import hashlib
import json
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile, status
from fastapi.encoders import jsonable_encoder
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from backend.agents.document_intelligence import document_agent
from backend.agents.orchestrator import orchestrate_document
from backend.core.config import get_settings
from backend.database.connection import get_db
from backend.models import Document, ResearchSession
from backend.schemas.document import DocumentCreate, DocumentRead
from backend.services.execution_store import (
    get_execution,
    get_execution_by_content_hash,
    get_latest_execution,
    list_executions,
    save_execution,
)
from backend.services.report_export import AGENTS, agent_payload, build_csv, render_pdf, safe_filename
from backend.services.usage_monitor import (
    get_usage,
    record_cache,
    record_processing_duration,
    reset_document_context,
    set_document_context,
)

router = APIRouter(tags=["Document Metadata"])
logger = logging.getLogger(__name__)


def _stored_report_execution(execution_id: str, agent: str) -> dict:
    if agent not in AGENTS:
        raise HTTPException(status_code=404, detail="Report section not found")
    result = get_execution(execution_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Execution is not available in this backend process")
    return result


@router.get("/documents/{execution_id}/reports/{agent}")
def download_agent_report(execution_id: str, agent: str, inline: bool = Query(default=False)):
    result = _stored_report_execution(execution_id, agent)
    try:
        content = render_pdf(result, agent)
    except Exception as exc:
        logger.error("Could not render %s PDF for execution %s (%s)", agent, execution_id, type(exc).__name__)
        raise HTTPException(status_code=500, detail="Could not generate this report from the stored execution.") from exc
    filename = safe_filename(result, agent, "pdf")
    return Response(content=content, media_type="application/pdf",
                    headers={"Content-Disposition": f'{"inline" if inline else "attachment"}; filename="{filename}"', "Cache-Control": "no-store"})


@router.get("/documents/{execution_id}/exports/{agent}.json")
def download_agent_json(execution_id: str, agent: str):
    result = _stored_report_execution(execution_id, agent)
    content = json.dumps(jsonable_encoder(agent_payload(result, agent)), ensure_ascii=False, indent=2)
    filename = safe_filename(result, agent, "json")
    return Response(content=content, media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"})


@router.get("/documents/{execution_id}/exports/extraction.csv")
def download_extraction_csv(execution_id: str):
    result = _stored_report_execution(execution_id, "extraction")
    filename = safe_filename(result, "extraction", "csv")
    return Response(content=build_csv(result), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"})


@router.get("/documents/latest/results")
def latest_document_execution():
    result = get_latest_execution()
    if result is None:
        raise HTTPException(status_code=404, detail="No document execution is available")
    return result


@router.get("/documents/history")
def document_execution_history():
    """List saved execution summaries without returning document contents."""
    return {
        "executions": [
            {
                "execution_id": item.get("execution_id"),
                "filename": item.get("filename") or "Uploaded document",
                "upload_timestamp": item.get("upload_timestamp"),
                "status": item.get("status") or "unknown",
                "orchestration_status": item.get("orchestration_status") or "unknown",
                "evaluation_status": item.get("evaluation_status") or "unknown",
            }
            for item in list_executions()
            if item.get("execution_id")
        ],
        "persistence": "sqlite",
    }


@router.get("/documents/{document_id}/results")
def document_execution(document_id: str):
    result = get_execution(document_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Document execution not found")
    return result


@router.post("/sessions/{session_id}/documents", response_model=DocumentRead, status_code=status.HTTP_201_CREATED)
def create_document(session_id: str, payload: DocumentCreate, db: Session = Depends(get_db)):
    if db.get(ResearchSession, session_id) is None:
        raise HTTPException(status_code=404, detail="Research session not found")
    item = Document(session_id=session_id, **payload.model_dump())
    db.add(item)
    db.commit()
    db.refresh(item)
    return item


@router.get("/sessions/{session_id}/documents", response_model=list[DocumentRead])
def list_documents(session_id: str, db: Session = Depends(get_db)):
    if db.get(ResearchSession, session_id) is None:
        raise HTTPException(status_code=404, detail="Research session not found")
    return db.query(Document).filter_by(session_id=session_id).order_by(Document.created_at.desc()).all()


@router.delete("/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_document(document_id: str, db: Session = Depends(get_db)):
    item = db.get(Document, document_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Document metadata not found")
    db.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/documents/upload")
async def upload_document(file: UploadFile = File(...)):
    allowed_extensions = {".pdf", ".xlsx", ".csv"}
    max_size = 25 * 1024 * 1024
    original_name = Path(file.filename or "").name
    extension = Path(original_name).suffix.lower()
    if extension not in allowed_extensions:
        raise HTTPException(status_code=400, detail="Only PDF, XLSX and CSV files are supported.")

    settings = get_settings()
    upload_dir = Path(settings.upload_dir)
    upload_dir.mkdir(parents=True, exist_ok=True)
    saved_name = f"{uuid.uuid4().hex}{extension}"
    temporary_path = upload_dir / f".{saved_name}.part"
    destination = upload_dir / saved_name
    uploaded_at = datetime.now(timezone.utc).isoformat()
    size = 0
    content_hasher = hashlib.sha256()
    usage_token = set_document_context(saved_name)
    processing_started = time.perf_counter()
    duration_recorded = False

    try:
        with temporary_path.open("wb") as output:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_size:
                    raise HTTPException(status_code=413, detail="File exceeds the 25 MB limit.")
                content_hasher.update(chunk)
                output.write(chunk)
        if size == 0:
            raise HTTPException(status_code=400, detail="Uploaded file is empty.")

        content_hash = content_hasher.hexdigest()
        cached_result = get_execution_by_content_hash(content_hash)
        if cached_result is not None:
            temporary_path.unlink(missing_ok=True)
            record_cache(True)
            original_cached_name = cached_result.get("filename")

            def relabel(value):
                if isinstance(value, list):
                    return [relabel(item) for item in value]
                if isinstance(value, dict):
                    return {
                        key: (original_name if key in {"filename", "source"} and item == original_cached_name
                              else relabel(item))
                        for key, item in value.items()
                    }
                return value

            result = relabel(cached_result)
            result.update({
                "filename": original_name,
                "upload_timestamp": uploaded_at,
                "duplicate_upload": True,
                "duplicate_of": cached_result.get("execution_id"),
                "message": "Identical document content was already processed; cached agent outputs were reused.",
            })
            record_processing_duration(saved_name, time.perf_counter() - processing_started)
            duration_recorded = True
            result["usage_stats"] = get_usage(saved_name)
            result["api_usage"] = result["usage_stats"]
            save_execution(
                str(cached_result.get("execution_id") or saved_name),
                result,
                content_hash=content_hash,
            )
            return result

        temporary_path.replace(destination)
        extracted = await run_in_threadpool(document_agent.extract_document, str(destination))
        extracted["filename"] = original_name
        try:
            pipeline = await run_in_threadpool(orchestrate_document, extracted, saved_name)
        except Exception as exc:
            # Keep the uploaded document and expose a truthful structured failure if an
            # unexpected orchestration exception escapes its stage-level guards.
            frames = "".join(traceback.format_tb(exc.__traceback__))[-4000:]
            logger.error("Orchestration failed for %s (%s); traceback frames:\n%s", saved_name, type(exc).__name__, frames)
            pipeline = {
                "document_agent": {"status": "success"},
                "extraction_status": "failed", "extraction": None,
                "extraction_error": "Orchestration did not return extraction results.",
                "validation_status": "skipped", "validation": None,
                "red_flag_status": "skipped", "red_flags": None,
                "rag_status": "skipped", "rag_error": None,
                "indexed_chunks": 0, "retrieved_chunks": 0,
                "analysis_status": "failed", "analysis": None,
                "analysis_error": f"{type(exc).__name__}: orchestration failed before returning results.",
                "evaluation_status": "skipped", "evaluation": None,
                "evaluation_error": None,
                "orchestration_status": "failed",
                "stage_errors": [{"stage": "orchestration", "error": f"{type(exc).__name__}: orchestration failed."}],
            }

        pipeline_status = str(pipeline.get("orchestration_status") or "partial")
        result = {
            "status": "success" if pipeline_status == "success" else ("partial" if pipeline_status == "partial" else "failed"),
            "message": "Document uploaded; processing completed." if pipeline_status == "success" else "Document uploaded; processing returned partial results.",
            "execution_id": saved_name,
            "filename": original_name,
            "report_status": "available" if pipeline_status in {"success", "partial"} else "unavailable",
            "report": {"status": "available" if pipeline_status in {"success", "partial"} else "unavailable",
                       "formats": ["pdf", "json", "csv"] if pipeline_status in {"success", "partial"} else []},
            "upload_timestamp": uploaded_at,
            "file_type": extracted["file_type"],
            "character_count": extracted["character_count"],
            "document_processing_status": "success",
            "saved_file": saved_name,
            "content_preview": extracted["content"][:3000],
            "semantic_content_preview": extracted.get("semantic_content", "")[:3000],
            "pages": extracted.get("pages", []),
            "sheets": extracted.get("sheets", []),
            "tables": extracted.get("tables", []),
            "table_count": extracted.get("table_count", 0),
            "document_metadata": extracted.get("document_metadata", {}),
            "document_warnings": extracted.get("warnings", []),
            **pipeline,
            "analysis_note": "Analysis is consolidated from source-backed extraction, red-flag findings, and retrieved context when RAG succeeds.",
            "vector_database": "financial_documents",
            "source_info": [{
                "filename": original_name,
                "pages": [page.get("page") for page in extracted.get("pages", [])],
                "sheets": [sheet.get("sheet_name") for sheet in extracted.get("sheets", [])],
            }],
        }
        record_processing_duration(saved_name, time.perf_counter() - processing_started)
        duration_recorded = True
        result["usage_stats"] = get_usage(saved_name)
        result["api_usage"] = get_usage(saved_name)
        cacheable = all(
            result.get(key) == "success"
            for key in (
                "extraction_status", "validation_status", "red_flag_status",
                "rag_status", "analysis_status", "evaluation_status",
            )
        )
        save_execution(saved_name, result, content_hash=content_hash if cacheable else None)
        return result
    except Exception as exc:
        frames = "".join(traceback.format_tb(exc.__traceback__))[-4000:]
        logger.error("Document processing failed (%s); traceback frames:\n%s", type(exc).__name__, frames)
        if isinstance(exc, HTTPException):
            raise
        raise HTTPException(status_code=422, detail="Could not process this document. Check backend logs.") from exc
    finally:
        temporary_path.unlink(missing_ok=True)
        if not duration_recorded:
            record_processing_duration(saved_name, time.perf_counter() - processing_started)
        reset_document_context(usage_token)
        await file.close()
