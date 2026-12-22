"""Minimal Google Gemini REST adapter using the supported generateContent API."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import httpx


class ProviderHTTPError(RuntimeError):
    def __init__(self, provider: str, status_code: int, headers: Any = None, category: str = "provider_error"):
        super().__init__(f"{provider} returned HTTP {status_code} ({category}).")
        self.provider = provider
        self.status_code = status_code
        self.headers = headers or {}
        self.response = SimpleNamespace(status_code=status_code, headers=self.headers)


def complete(api_key: str, model: str, request: dict[str, Any], timeout: float = 45.0):
    messages = request.get("messages") or []
    system_parts = [str(item.get("content") or "") for item in messages if item.get("role") == "system"]
    contents = []
    for item in messages:
        role = item.get("role")
        if role not in {"user", "assistant"}:
            continue
        contents.append({"role": "model" if role == "assistant" else "user",
                         "parts": [{"text": str(item.get("content") or "")}]})
    generation = {
        "temperature": request.get("temperature", 0.2),
        "maxOutputTokens": request.get("max_completion_tokens", request.get("max_tokens", 1024)),
    }
    if (request.get("response_format") or {}).get("type") == "json_object":
        generation["responseMimeType"] = "application/json"
    body: dict[str, Any] = {"contents": contents, "generationConfig": generation}
    if system_parts:
        body["systemInstruction"] = {"parts": [{"text": "\n\n".join(system_parts)}]}
    try:
        response = httpx.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            headers={"x-goog-api-key": api_key}, json=body, timeout=timeout,
        )
    except httpx.TimeoutException:
        raise TimeoutError("Gemini request timed out") from None
    except httpx.HTTPError:
        raise ConnectionError("Gemini network request failed") from None
    if response.status_code >= 400:
        category = "rate_limit" if response.status_code == 429 else "authentication" if response.status_code in {401, 403} else "request_rejected" if response.status_code < 500 else "provider_unavailable"
        raise ProviderHTTPError("gemini", response.status_code, response.headers, category)
    try:
        data = response.json()
    except ValueError:
        raise ValueError("Gemini returned an invalid response body") from None
    candidates = data.get("candidates") or []
    candidate = candidates[0] if candidates else {}
    parts = (candidate.get("content") or {}).get("parts") or []
    content = "\n".join(str(part.get("text") or "") for part in parts if isinstance(part, dict))
    meta = data.get("usageMetadata") or {}
    prompt = meta.get("promptTokenCount")
    completion = meta.get("candidatesTokenCount")
    total = meta.get("totalTokenCount")
    usage = SimpleNamespace(prompt_tokens=prompt, completion_tokens=completion, total_tokens=total) if any(x is not None for x in (prompt, completion, total)) else None
    reason = (candidate.get("finishReason") or "stop").lower()
    if reason in {"max_tokens", "max_output_tokens"}:
        reason = "length"
    choice = SimpleNamespace(message=SimpleNamespace(content=content), finish_reason=reason)
    return SimpleNamespace(choices=[choice] if candidates else [], usage=usage, provider="gemini",
                           response_headers=dict(response.headers))
