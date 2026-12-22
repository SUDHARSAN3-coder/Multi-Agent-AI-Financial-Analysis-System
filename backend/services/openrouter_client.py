"""OpenRouter adapter for its OpenAI-compatible chat completions endpoint."""

from __future__ import annotations

import os
from types import SimpleNamespace
from typing import Any

import httpx

from backend.services.gemini_client import ProviderHTTPError


def complete(api_key: str, model: str, request: dict[str, Any], timeout: float = 45.0):
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json", "X-Title": "MarketPulse"}
    referer = os.getenv("OPENROUTER_SITE_URL")
    if referer:
        headers["HTTP-Referer"] = referer
    body = {key: value for key, value in request.items()
            if key in {"messages", "temperature", "top_p", "response_format"}}
    body["model"] = model
    body["max_tokens"] = request.get("max_completion_tokens", request.get("max_tokens", 1024))
    try:
        response = httpx.post("https://openrouter.ai/api/v1/chat/completions", headers=headers,
                              json=body, timeout=timeout)
    except httpx.TimeoutException:
        raise TimeoutError("OpenRouter request timed out") from None
    except httpx.HTTPError:
        raise ConnectionError("OpenRouter network request failed") from None
    if response.status_code >= 400:
        category = "rate_limit" if response.status_code == 429 else "authentication" if response.status_code in {401, 403} else "request_rejected" if response.status_code < 500 else "provider_unavailable"
        raise ProviderHTTPError("openrouter", response.status_code, response.headers, category)
    try:
        data = response.json()
    except ValueError:
        raise ValueError("OpenRouter returned an invalid response body") from None
    usage_data = data.get("usage") or {}
    prompt = usage_data.get("prompt_tokens")
    completion = usage_data.get("completion_tokens")
    total = usage_data.get("total_tokens")
    usage = SimpleNamespace(prompt_tokens=prompt, completion_tokens=completion, total_tokens=total) if any(x is not None for x in (prompt, completion, total)) else None
    choices = []
    for item in data.get("choices") or []:
        message = item.get("message") or {}
        choices.append(SimpleNamespace(message=SimpleNamespace(content=message.get("content")),
                                       finish_reason=item.get("finish_reason")))
    return SimpleNamespace(choices=choices, usage=usage, provider="openrouter",
                           response_headers=dict(response.headers))
