
import json
import os
from dotenv import load_dotenv
from backend.services.ai_router import complete as ai_completion

load_dotenv()


def compact_agent_context(extraction_result: dict | None, red_flag_result: dict | None) -> tuple[dict, dict]:
    """Keep validated facts and citations intact without sending oversized JSON blobs."""
    extraction = extraction_result or {}
    priority = {
        name: index for index, name in enumerate((
            "revenue", "operating_revenue", "net_profit", "operating_profit",
            "total_debt", "operating_cash_flow", "total_assets", "total_liabilities",
        ))
    }
    metrics = sorted(
        extraction.get("metrics") or [],
        key=lambda item: (priority.get(item.get("name"), 99), str(item.get("period") or "")),
    )[:8]
    compact_metrics = [{
        key: (str(item[key])[:180] if key == "evidence" and item.get(key) is not None else item.get(key))
        for key in ("name", "value", "period", "currency", "unit", "source", "page", "sheet", "evidence")
        if key in item
    } for item in metrics]
    calculations = [{key: item.get(key) for key in ("name", "value", "period", "formula", "sources") if key in item}
                    for item in (extraction.get("calculations") or [])[:8]]
    compact_extraction = {
        "status": extraction.get("status"), "source": extraction.get("source"),
        "metrics": compact_metrics, "calculations": calculations,
        "missing_metrics": (extraction.get("missing_metrics") or [])[:16],
        "review_metrics": [{key: item.get(key) for key in ("name", "period", "review_reason", "candidate_sources") if key in item}
                           for item in (extraction.get("review_metrics") or [])[:4]],
        "omitted_validated_metric_count": max(0, len(extraction.get("metrics") or []) - len(compact_metrics)),
    }
    flags = red_flag_result or {}
    compact_flags = {
        "status": flags.get("status"),
        "findings": [{key: item.get(key) for key in ("code", "severity", "title", "explanation", "reason", "supporting_metrics", "sources") if key in item}
                     for item in (flags.get("findings") or [])[:4]],
        "data_gaps": (flags.get("data_gaps") or [])[:16],
        "screening_note": flags.get("screening_note"),
        "omitted_finding_count": max(0, len(flags.get("findings") or []) - 4),
    }
    return compact_extraction, compact_flags


def analyze_with_groq(
    document_text: str,
    extraction_result: dict | None = None,
    red_flag_result: dict | None = None,
    client=None,
) -> str:
    if not document_text or not document_text.strip():
        raise ValueError("No document text was provided for analysis.")
    if client is None and not any(os.getenv(name) for name in
            ("GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY")):
        raise ValueError("No AI provider API key is configured (Groq, Gemini, or OpenRouter).")

    system_prompt = """
You are MarketPulse, an expert financial research analyst.

Your task is to automatically analyze the uploaded financial document.
Do not ask the user what they want you to do.
Start the analysis immediately.

STRICT RULES:
1. Use only information available in the supplied document.
2. Never invent financial figures, ratios, dates or facts.
3. Use SOURCE-VALIDATED EXTRACTION as the only source for financial metrics and calculated ratios.
4. Use the supplied source excerpts only to explain or cite those validated facts; do not promote unvalidated values into conclusions.
5. Clearly state when values, periods, currency or units are missing or require review.
6. If information is unavailable, write "Not available in the supplied extract".
7. Distinguish reported facts from your interpretation.
8. Use Indian Rupees (₹) when the document reports INR.
9. Explain findings in clear, professional language.

GENERATE THE REPORT USING THIS STRUCTURE:

# MarketPulse Financial Analysis

## 1. Executive Summary
Summarize the company's financial performance.

## 2. Company Overview
Explain the company's business and reporting period.

## 3. Revenue Analysis
Identify revenue figures, growth and trends.

## 4. Profitability Analysis
Analyze net profit, operating margin and profitability trends.

## 5. Earnings Analysis
Analyze EPS and other available earnings indicators.

## 6. Cash Flow Analysis
Discuss operating cash flow, investing cash flow,
financing cash flow and free cash flow where available.

## 7. Financial Strengths
Identify positive financial indicators supported by the document.

## 8. Risks and Concerns
Identify risks and negative financial indicators.
Do not invent risks.

## 9. Overall Financial Assessment
Give a balanced conclusion based only on the available evidence.

## 10. Data Limitations
Mention important financial information that was not present
in the supplied document extract.

Be specific. Include actual figures whenever available.
Do not produce a generic greeting or ask follow-up questions.
"""

    compact_extraction, compact_flags = compact_agent_context(extraction_result, red_flag_result)
    response = ai_completion(
        client,
        "analysis",
        model=os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
        messages=[
            {
                "role": "system",
                "content": system_prompt
            },
            {
                "role": "user",
                "content": (
                    "Analyze this uploaded financial document:\n\n"
                    + document_text[:3500]
                    + "\n\nSOURCE-VALIDATED EXTRACTION:\n"
                    + json.dumps(compact_extraction, ensure_ascii=False)
                    + "\n\nDETERMINISTIC RED-FLAG SCREEN:\n"
                    + json.dumps(compact_flags, ensure_ascii=False)
                )
            }
        ],
        temperature=0.2,
        max_completion_tokens=1200
    )

    result = response.choices[0].message.content

    if not result:
        raise ValueError("Groq returned an empty analysis.")

    return result
