"""Configurable cloud LLM provider router supporting Groq, Gemini, and OpenRouter.

Features:
- Cloud-only (no Ollama or local LLM dependencies).
- API keys strictly from server-side environment variables (never hardcoded or logged).
- Gemini key passed via x-goog-api-key header (never in URL query string).
- Error classification: never retries permanent 400/401/403/404 errors.
- Bounded exponential backoff with Retry-After handling for HTTP 429.
- Truthful fallback telemetry: attempted_providers and fallback_occurred.
"""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, Awaitable, Callable

from .config import settings

logger = logging.getLogger("marketpulse.llm_provider")

_SECRET_SCRUB_RE = re.compile(r"(AIza[0-9A-Za-z\-_]{16,}|gsk_[0-9A-Za-z\-_]{16,}|sk-(?:or-)?[0-9A-Za-z\-_]{16,})")

PERMANENT_STATUS_CODES = {400, 401, 403, 404, 422}
TRANSIENT_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}


def _scrub_secrets(text: str) -> str:
    return _SECRET_SCRUB_RE.sub("[REDACTED]", str(text or ""))


def classify_error(exc: Exception) -> tuple[str, bool, int | None]:
    """Classify provider failure into (error_type, retryable, status_code)."""
    status_code = getattr(exc, "status_code", None)
    resp = getattr(exc, "response", None)
    if status_code is None and resp is not None:
        status_code = getattr(resp, "status_code", None)

    if isinstance(status_code, int):
        if status_code == 401 or status_code == 403:
            return ("permanent_auth", False, status_code)
        if status_code == 404:
            return ("model_not_found", False, status_code)
        if status_code == 408:
            return ("timeout", True, status_code)
        if status_code in {400, 422}:
            return ("invalid_request", False, status_code)
        if status_code == 429:
            return ("rate_limit", True, status_code)
        if status_code >= 500:
            return ("server_error", True, status_code)

    msg = str(exc).lower()
    if "timeout" in msg or isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return ("timeout", True, status_code or 504)
    if "401" in msg or "403" in msg or "unauthorized" in msg or "forbidden" in msg or "invalid api key" in msg:
        inferred = 403 if ("403" in msg or "forbidden" in msg) else 401
        return ("permanent_auth", False, status_code or inferred)
    if "404" in msg or ("model" in msg and "not found" in msg):
        return ("model_not_found", False, status_code or 404)
    if "429" in msg or "rate limit" in msg:
        return ("rate_limit", True, status_code or 429)
    return ("network_or_provider_error", True, status_code)


def _retry_after_seconds(exc: Exception, default_delay: float) -> float:
    resp = getattr(exc, "response", None)
    headers = getattr(resp, "headers", None) if resp is not None else None
    if headers:
        raw = headers.get("retry-after") or headers.get("Retry-After")
        if raw:
            try:
                return max(0.1, min(float(raw), 10.0))
            except ValueError:
                pass
    return min(default_delay, 10.0)


def provider_status() -> list[dict[str, Any]]:
    mapping = {
        "groq": {
            "provider": "groq",
            "configured": bool(settings.groq_api_key),
            "model": settings.groq_model,
            "supported_in_python": True,
        },
        "gemini": {
            "provider": "gemini",
            "configured": bool(settings.gemini_api_key),
            "model": settings.gemini_model,
            "supported_in_python": True,
        },
        "openrouter": {
            "provider": "openrouter",
            "configured": bool(settings.openrouter_api_key),
            "model": settings.openrouter_model,
            "supported_in_python": True,
        },
    }
    ordered = list(settings.ai_provider_order) + [
        p for p in ("groq", "gemini", "openrouter") if p not in settings.ai_provider_order
    ]
    return [mapping[p] for p in ordered]


def has_configured_provider() -> bool:
    return bool(settings.groq_api_key or settings.gemini_api_key or settings.openrouter_api_key)


async def _invoke_provider_http(
    provider: str,
    model: str,
    messages: list[dict[str, str]],
    *,
    temperature: float,
    max_tokens: int,
) -> str:
    import httpx

    async with httpx.AsyncClient(timeout=settings.llm_timeout_seconds) as client:
        if provider == "gemini":
            system_parts = [m["content"] for m in messages if m.get("role") == "system" and m.get("content")]
            contents = [
                {
                    "role": "model" if m.get("role") == "assistant" else "user",
                    "parts": [{"text": str(m.get("content") or "")}],
                }
                for m in messages
                if m.get("role") != "system"
            ]
            payload: dict[str, Any] = {
                "contents": contents or [{"role": "user", "parts": [{"text": ""}]}],
                "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens},
            }
            if system_parts:
                payload["systemInstruction"] = {"parts": [{"text": "\n".join(system_parts)}]}
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            resp = await client.post(
                url,
                headers={"x-goog-api-key": settings.gemini_api_key, "Content-Type": "application/json"},
                json=payload,
            )
            resp.raise_for_status()
            data = resp.json()
            candidates = data.get("candidates") or []
            if not candidates:
                raise RuntimeError("Gemini returned no candidates.")
            parts = candidates[0].get("content", {}).get("parts") or []
            return "".join(str(p.get("text") or "") for p in parts).strip()

        if provider == "groq":
            url = "https://api.groq.com/openai/v1/chat/completions"
            headers = {"Authorization": f"Bearer {settings.groq_api_key}", "Content-Type": "application/json"}
        elif provider == "openrouter":
            url = "https://openrouter.ai/api/v1/chat/completions"
            headers = {
                "Authorization": f"Bearer {settings.openrouter_api_key}",
                "Content-Type": "application/json",
                "HTTP-Referer": settings.openrouter_site_url,
                "X-Title": "MarketPulse",
            }
        else:
            raise ValueError(f"Unsupported provider: {provider}")

        resp = await client.post(
            url,
            headers=headers,
            json={
                "model": model,
                "messages": messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
            },
        )
        resp.raise_for_status()
        data = resp.json()
        return str(data["choices"][0]["message"]["content"]).strip()


async def call_llm(
    messages: list[dict[str, str]],
    *,
    temperature: float = 0.0,
    max_tokens: int = 1200,
    provider_order: list[str] | tuple[str, ...] | None = None,
    max_retries: int | None = None,
    transport_invoker: Callable[[str, str, list[dict[str, str]]], Awaitable[str]] | None = None,
) -> dict[str, Any]:
    """Call configured cloud providers (Groq, Gemini, OpenRouter) in order with smart retries and fallback."""
    key_and_model = {
        "groq": (settings.groq_api_key, settings.groq_model),
        "gemini": (settings.gemini_api_key, settings.gemini_model),
        "openrouter": (settings.openrouter_api_key, settings.openrouter_model),
    }
    ordered = list(provider_order or settings.ai_provider_order)
    for p in ("groq", "gemini", "openrouter"):
        if p not in ordered:
            ordered.append(p)

    targets = [
        (p, key_and_model[p][1])
        for p in ordered
        if p in key_and_model and (transport_invoker is not None or bool(key_and_model[p][0]))
    ]
    if not targets:
        raise RuntimeError(
            "No cloud LLM provider configured. Set GROQ_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY in .env."
        )

    retries = settings.max_retries if max_retries is None else max(0, int(max_retries))
    attempted: list[dict[str, Any]] = []
    last_err: str = "unknown error"

    for idx, (provider, model) in enumerate(targets):
        for attempt in range(retries + 1):
            try:
                if transport_invoker is not None:
                    text = await transport_invoker(provider, model, messages)
                else:
                    text = await _invoke_provider_http(
                        provider, model, messages, temperature=temperature, max_tokens=max_tokens
                    )
                attempted.append({"provider": provider, "model": model, "attempt": attempt + 1, "ok": True})
                fallback_occurred = idx > 0 or any(not a["ok"] for a in attempted)
                logger.info("LLM success provider=%s model=%s fallback=%s", provider, model, fallback_occurred)
                return {
                    "provider": provider,
                    "model": model,
                    "text": text,
                    "fallback_occurred": fallback_occurred,
                    "attempted_providers": attempted,
                }
            except Exception as exc:
                err_type, retryable, status_code = classify_error(exc)
                safe_msg = _scrub_secrets(str(exc))
                last_err = f"{provider} ({err_type}): {safe_msg}"
                attempted.append({
                    "provider": provider,
                    "model": model,
                    "attempt": attempt + 1,
                    "ok": False,
                    "error_type": err_type,
                    "status_code": status_code,
                    "retryable": retryable,
                })
                logger.warning("LLM failure provider=%s attempt=%d type=%s retryable=%s", provider, attempt + 1, err_type, retryable)
                if not retryable or attempt >= retries:
                    break
                delay = _retry_after_seconds(exc, 0.5 * (2 ** attempt))
                await asyncio.sleep(delay)

    raise RuntimeError(f"All configured cloud LLM providers failed: {last_err}")
