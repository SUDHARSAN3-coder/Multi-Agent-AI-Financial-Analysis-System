"""Configurable cloud LLM provider router supporting Groq, Gemini, and OpenRouter.

Includes bounded retries with exponential backoff and never hardcodes API keys.
"""
from __future__ import annotations

import asyncio
from typing import Any

from .config import settings


def provider_status() -> list[dict[str, Any]]:
    mapping = {
        "groq": {"provider": "groq", "configured": bool(settings.groq_api_key), "model": settings.groq_model},
        "gemini": {"provider": "gemini", "configured": bool(settings.gemini_api_key), "model": settings.gemini_model},
        "openrouter": {"provider": "openrouter", "configured": bool(settings.openrouter_api_key), "model": settings.openrouter_model},
    }
    ordered = list(settings.ai_provider_order) + [p for p in ("groq", "gemini", "openrouter") if p not in settings.ai_provider_order]
    return [mapping[p] for p in ordered]


async def call_llm(messages: list[dict[str, str]], *, temperature: float = 0.0, max_tokens: int = 1200) -> dict[str, Any]:
    """Call the first configured cloud OpenAI-compatible provider with bounded exponential backoff."""
    import httpx

    candidates: dict[str, tuple[str, str, dict[str, str], str]] = {}
    if settings.groq_api_key:
        candidates["groq"] = ("groq", "https://api.groq.com/openai/v1/chat/completions", {"Authorization": f"Bearer {settings.groq_api_key}"}, settings.groq_model)
    if settings.openrouter_api_key:
        candidates["openrouter"] = ("openrouter", "https://openrouter.ai/api/v1/chat/completions", {"Authorization": f"Bearer {settings.openrouter_api_key}"}, settings.openrouter_model)

    ordered = list(settings.ai_provider_order) + [p for p in ("groq", "openrouter") if p not in settings.ai_provider_order]
    targets = [candidates[p] for p in ordered if p in candidates]

    if not targets:
        raise RuntimeError("No cloud OpenAI-compatible LLM provider configured. Set GROQ_API_KEY or OPENROUTER_API_KEY in .env (Gemini runs via the Node @google/genai router).")

    last_err: Exception | None = None
    for provider, url, headers, model in targets:
        for attempt in range(settings.max_retries + 1):
            try:
                async with httpx.AsyncClient(timeout=settings.llm_timeout_seconds) as client:
                    resp = await client.post(
                        url,
                        headers={**headers, "Content-Type": "application/json"},
                        json={
                            "model": model,
                            "messages": messages,
                            "temperature": temperature,
                            "max_tokens": max_tokens,
                        },
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    content = data["choices"][0]["message"]["content"]
                    return {"provider": provider, "model": model, "text": content}
            except Exception as exc:
                last_err = exc
                if attempt < settings.max_retries:
                    await asyncio.sleep(0.5 * (2 ** attempt))
    raise RuntimeError(f"All configured cloud LLM providers failed: {last_err}")
