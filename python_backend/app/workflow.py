"""LangGraph workflows for MarketPulse local Python backend.

1. Multi-node document-upload StateGraph covering all six MarketPulse stages:
   validate_upload -> classify_and_parse -> reconstruct_tables ->
   validate_observations -> table_aware_chunking -> red_flag_analysis ->
   mark_document_complete (with conditional abort on missing/invalid file).
2. Intent-routed research-query StateGraph that invokes specialist agents only when required.

Pure-Python stage functions are decoupled from LangGraph so unit tests run standalone.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, TypedDict

from .chunking import (
    build_narrative_chunks,
    build_observation_and_evidence_chunks,
    build_table_chunks,
)
from .document_parser import parse_document
from .retrieval_rrf import hybrid_search


class UploadWorkflowState(TypedDict, total=False):
    workflow_run_id: str
    document_id: str
    company_id: str
    company_name: str
    file_path: str
    filename: str
    ocr_enabled: bool
    classification: dict[str, Any]
    pages: list[dict[str, Any]]
    tables: list[Any]
    chunks: list[dict[str, Any]]
    observations: list[dict[str, Any]]
    validated_observations: list[dict[str, Any]]
    review_queue: list[dict[str, Any]]
    risk_findings: list[dict[str, Any]]
    parsing_warnings: list[str]
    retry_count: int
    max_retries: int
    current_node: str
    orchestration_engine: str
    status: str  # completed | completed_with_review | failed | cancelled
    events: list[dict[str, Any]]


class ResearchWorkflowState(TypedDict, total=False):
    query: str
    document_id: str
    intent: str
    required_agents: list[str]
    structured_records: list[dict[str, Any]]
    retrieved_evidence: list[dict[str, Any]]
    specialist_outputs: dict[str, Any]
    evidence_verified: bool
    answer: str
    route_log: list[dict[str, Any]]


def classify_research_intent(query: str) -> dict[str, Any]:
    q = str(query or "").lower()
    required: list[str] = ["research"]
    intent = "metric_lookup"
    if re.search(r"\b(pdf|export|generate report|download report|research report)\b", q):
        intent = "report_request"
        required.append("report")
    elif re.search(r"\b(compare|versus|\bvs\.?\b|benchmark|peer)\b", q):
        intent = "comparison"
        required.append("comparison")
    elif re.search(r"\b(risk|red flag|auditor|material weakness|going concern|distress|anomaly)\b", q):
        intent = "risk_analysis"
        required.append("red_flag")
    elif re.search(r"\b(extract|missing|capex|capital expenditure|footnote|quick ratio)\b", q):
        intent = "targeted_extraction"
        required.append("extraction")
    elif re.search(r"\b(summarize|summary|overview|explain)\b", q):
        intent = "comprehensive_summary"
    return {"intent": intent, "required_agents": required}


def stage_validate_upload(state: UploadWorkflowState) -> dict[str, Any]:
    fp = Path(str(state.get("file_path") or ""))
    events = list(state.get("events") or [])
    warnings = list(state.get("parsing_warnings") or [])
    if not fp.exists() or not fp.is_file():
        warnings.append(f"File not found: {fp.name}")
        events.append({"node": "validate_upload", "status": "failed"})
        return {
            "status": "failed",
            "current_node": "validate_upload",
            "parsing_warnings": warnings,
            "events": events,
        }
    events.append({"node": "validate_upload", "status": "completed"})
    return {"filename": fp.name, "current_node": "validate_upload", "events": events}


def stage_classify_and_parse(state: UploadWorkflowState) -> dict[str, Any]:
    fp = Path(str(state.get("file_path") or ""))
    doc_id = str(state.get("document_id") or "")
    ocr_enabled = bool(state.get("ocr_enabled", True))
    events = list(state.get("events") or [])
    warnings = list(state.get("parsing_warnings") or [])
    try:
        parsed = parse_document(fp, doc_id, ocr_enabled=ocr_enabled)
    except Exception as exc:
        warnings.append(f"Document parsing failed: {exc}")
        events.append({"node": "classify_and_parse", "status": "failed"})
        return {
            "status": "failed",
            "current_node": "classify_and_parse",
            "parsing_warnings": warnings,
            "events": events,
        }
    events.append({
        "node": "classify_and_parse",
        "status": "completed",
        "parser": parsed["classification"].get("parser"),
    })
    return {
        "classification": parsed["classification"],
        "pages": parsed["pages"],
        "tables": parsed["tables"],
        "current_node": "classify_and_parse",
        "events": events,
    }


def stage_reconstruct_tables(state: UploadWorkflowState) -> dict[str, Any]:
    tables = list(state.get("tables") or [])
    company_id = str(state.get("company_id") or "")
    warnings = list(state.get("parsing_warnings") or [])
    events = list(state.get("events") or [])
    observations: list[dict[str, Any]] = []
    for tbl in tables:
        if tbl.quality_warnings:
            warnings.extend([f"{tbl.table_id}: {w}" for w in tbl.quality_warnings])
        observations.extend(tbl.to_observations(company_id))
    events.append({"node": "reconstruct_tables", "status": "completed", "table_count": len(tables)})
    return {
        "observations": observations,
        "parsing_warnings": warnings,
        "current_node": "reconstruct_tables",
        "events": events,
    }


def stage_validate_observations(state: UploadWorkflowState) -> dict[str, Any]:
    observations = list(state.get("observations") or [])
    events = list(state.get("events") or [])
    # Separate VERIFIED from NEEDS_REVIEW (never silently accept ambiguous cells)
    validated = [o for o in observations if o.get("validation_status") == "VERIFIED"]
    review_queue = [o for o in observations if o.get("validation_status") != "VERIFIED"]
    events.append({
        "node": "validate_observations",
        "status": "completed_with_review" if review_queue else "completed",
        "verified": len(validated),
        "needs_review": len(review_queue),
    })
    return {
        "validated_observations": validated,
        "review_queue": review_queue,
        "current_node": "validate_observations",
        "events": events,
    }


def stage_table_aware_chunking(state: UploadWorkflowState) -> dict[str, Any]:
    doc_id = str(state.get("document_id") or "")
    filename = str(state.get("filename") or Path(str(state.get("file_path") or "")).name)
    company_name = str(state.get("company_name") or "")
    pages = list(state.get("pages") or [])
    tables = list(state.get("tables") or [])
    observations = list(state.get("observations") or [])
    events = list(state.get("events") or [])

    chunks: list[dict[str, Any]] = []
    for pg in pages:
        for ch in build_narrative_chunks(
            doc_id,
            filename,
            company_name,
            int(pg["page"]),
            str(pg.get("sheet") or f"Page {pg['page']}"),
            str(pg.get("statement_type") or "unknown"),
            str(pg.get("text") or ""),
        ):
            chunks.append(ch.to_dict())
    for tbl in tables:
        for ch in build_table_chunks(filename, company_name, tbl):
            chunks.append(ch.to_dict())
    for ch in build_observation_and_evidence_chunks(filename, company_name, observations):
        chunks.append(ch.to_dict())
    events.append({"node": "table_aware_chunking", "status": "completed", "chunk_count": len(chunks)})
    return {"chunks": chunks, "current_node": "table_aware_chunking", "events": events}


def stage_red_flag_analysis(state: UploadWorkflowState) -> dict[str, Any]:
    validated = list(state.get("validated_observations") or [])
    events = list(state.get("events") or [])
    risks: list[dict[str, Any]] = []
    for obs in validated:
        val_str = obs.get("value_numeric")
        if val_str and str(val_str).startswith("-") and any(
            k in str(obs.get("metric_code")) for k in ("operating_cash_flow", "net_profit", "profit_after_tax")
        ):
            risks.append({
                "title": f"Negative {obs.get('metric_label')}",
                "category": "negative_performance",
                "severity": "medium",
                "financial_year": obs.get("financial_year"),
                "page": obs.get("source_page"),
                "evidence_text": obs.get("evidence_text"),
                "validation_status": "VERIFIED",
            })
    events.append({"node": "red_flag_analysis", "status": "completed", "risk_count": len(risks)})
    return {"risk_findings": risks, "current_node": "red_flag_analysis", "events": events}


def stage_mark_complete(state: UploadWorkflowState) -> dict[str, Any]:
    review_queue = list(state.get("review_queue") or [])
    warnings = list(state.get("parsing_warnings") or [])
    terminal_status = "completed_with_review" if (review_queue or warnings) else "completed"
    return {"status": terminal_status, "current_node": "mark_document_complete"}


def run_upload_pipeline_core(
    file_path: Path,
    document_id: str,
    company_id: str,
    company_name: str,
    *,
    ocr_enabled: bool = True,
    max_retries: int = 2,
) -> UploadWorkflowState:
    """Deterministic sequential upload pipeline shared by LangGraph nodes and standalone tests."""
    state: UploadWorkflowState = {
        "document_id": document_id,
        "company_id": company_id,
        "company_name": company_name,
        "file_path": str(file_path),
        "filename": file_path.name,
        "ocr_enabled": ocr_enabled,
        "retry_count": 0,
        "max_retries": max_retries,
        "parsing_warnings": [],
        "events": [],
        "orchestration_engine": "python_sequential_fallback",
    }
    state.update(stage_validate_upload(state))
    if state.get("status") == "failed":
        return state
    state.update(stage_classify_and_parse(state))
    if state.get("status") == "failed":
        return state
    state.update(stage_reconstruct_tables(state))
    state.update(stage_validate_observations(state))
    state.update(stage_table_aware_chunking(state))
    state.update(stage_red_flag_analysis(state))
    state.update(stage_mark_complete(state))
    return state


def build_langgraph_upload_graph():
    """Compile the multi-node sequential LangGraph StateGraph (requires langgraph installed)."""
    from langgraph.checkpoint.memory import MemorySaver
    from langgraph.graph import END, START, StateGraph

    graph = StateGraph(UploadWorkflowState)

    def route_continue_or_end(next_node: str):
        def _router(state: UploadWorkflowState) -> str:
            return END if state.get("status") == "failed" else next_node
        return _router

    graph.add_node("validate_upload", stage_validate_upload)
    graph.add_node("classify_and_parse", stage_classify_and_parse)
    graph.add_node("reconstruct_tables", stage_reconstruct_tables)
    graph.add_node("validate_observations", stage_validate_observations)
    graph.add_node("table_aware_chunking", stage_table_aware_chunking)
    graph.add_node("red_flag_analysis", stage_red_flag_analysis)
    graph.add_node("mark_document_complete", stage_mark_complete)

    graph.add_edge(START, "validate_upload")
    graph.add_conditional_edges(
        "validate_upload",
        route_continue_or_end("classify_and_parse"),
        {"classify_and_parse": "classify_and_parse", END: END},
    )
    graph.add_conditional_edges(
        "classify_and_parse",
        route_continue_or_end("reconstruct_tables"),
        {"reconstruct_tables": "reconstruct_tables", END: END},
    )
    graph.add_edge("reconstruct_tables", "validate_observations")
    graph.add_edge("validate_observations", "table_aware_chunking")
    graph.add_edge("table_aware_chunking", "red_flag_analysis")
    graph.add_edge("red_flag_analysis", "mark_document_complete")
    graph.add_edge("mark_document_complete", END)
    return graph.compile(checkpointer=MemorySaver())


def execute_upload_workflow(
    file_path: Path,
    document_id: str,
    company_id: str,
    company_name: str,
    *,
    ocr_enabled: bool = True,
    max_retries: int = 2,
) -> UploadWorkflowState:
    """Invoke the compiled LangGraph workflow when available, else run deterministic core stages."""
    try:
        graph = build_langgraph_upload_graph()
        initial: UploadWorkflowState = {
            "workflow_run_id": f"upload-{document_id}",
            "document_id": document_id,
            "company_id": company_id,
            "company_name": company_name,
            "file_path": str(file_path),
            "filename": file_path.name,
            "ocr_enabled": ocr_enabled,
            "retry_count": 0,
            "max_retries": max_retries,
            "parsing_warnings": [],
            "events": [],
            "orchestration_engine": "langgraph",
        }
        result = graph.invoke(initial, config={"configurable": {"thread_id": f"upload-{document_id}"}})
        return result
    except ImportError:
        return run_upload_pipeline_core(
            file_path,
            document_id,
            company_id,
            company_name,
            ocr_enabled=ocr_enabled,
            max_retries=max_retries,
        )


def build_langgraph_research_graph(chunks: list[dict[str, Any]]):
    """Compile the conditional intent-routed LangGraph research workflow."""
    from langgraph.checkpoint.memory import MemorySaver
    from langgraph.graph import END, START, StateGraph

    graph = StateGraph(ResearchWorkflowState)

    def understand_query(state: ResearchWorkflowState) -> dict[str, Any]:
        res = classify_research_intent(state.get("query", ""))
        return {
            **res,
            "route_log": [*(state.get("route_log") or []), {"node": "understand_query", **res}],
        }

    def retrieve_evidence(state: ResearchWorkflowState) -> dict[str, Any]:
        hits = hybrid_search(
            state.get("query", ""),
            chunks,
            filters={"document_id": state["document_id"]} if state.get("document_id") else None,
            top_k=6,
        )
        return {
            "retrieved_evidence": hits,
            "evidence_verified": len(hits) > 0,
            "route_log": [*(state.get("route_log") or []), {"node": "retrieve_evidence", "hits": len(hits)}],
        }

    def route_specialists(state: ResearchWorkflowState) -> str:
        if any(a != "research" for a in (state.get("required_agents") or [])):
            return "specialist_agent"
        return "compose_answer"

    def specialist_agent(state: ResearchWorkflowState) -> dict[str, Any]:
        return {
            "specialist_outputs": {"routed_to": [a for a in (state.get("required_agents") or []) if a != "research"]},
            "route_log": [*(state.get("route_log") or []), {"node": "specialist_agent"}],
        }

    def compose_answer(state: ResearchWorkflowState) -> dict[str, Any]:
        if not state.get("evidence_verified"):
            ans = "Insufficient verified evidence found to answer this question."
        else:
            top = (state.get("retrieved_evidence") or [])[:3]
            lines = ["Source-grounded findings:"]
            for idx, hit in enumerate(top, start=1):
                lines.append(f"[S{idx}] (p.{hit.get('page_start')}, {hit.get('chunk_type')}): {str(hit.get('text') or '')[:220]}")
            ans = "\n".join(lines)
        return {"answer": ans, "route_log": [*(state.get("route_log") or []), {"node": "compose_answer"}]}

    graph.add_node("understand_query", understand_query)
    graph.add_node("retrieve_evidence", retrieve_evidence)
    graph.add_node("specialist_agent", specialist_agent)
    graph.add_node("compose_answer", compose_answer)
    graph.add_edge(START, "understand_query")
    graph.add_edge("understand_query", "retrieve_evidence")
    graph.add_conditional_edges(
        "retrieve_evidence",
        route_specialists,
        {"specialist_agent": "specialist_agent", "compose_answer": "compose_answer"},
    )
    graph.add_edge("specialist_agent", "compose_answer")
    graph.add_edge("compose_answer", END)
    return graph.compile(checkpointer=MemorySaver())
