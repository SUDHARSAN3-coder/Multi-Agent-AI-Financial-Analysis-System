"""Quota-aware, ordered provider routing with durable idempotency and safe diagnostics."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import random
import re
import threading
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from types import SimpleNamespace
from typing import Any

from dotenv import load_dotenv
from groq import Groq

from backend.services import gemini_client, openrouter_client
from backend.core.config import get_settings
from backend.services.ai_request_queue import (RequestAlreadyInProgress, begin_request, finish_request,
                                               set_provider, store_unvalidated_response)
from backend.services.groq_client import GroqRequestTooLarge, estimate_input_tokens, groq_completion
from backend.services.usage_monitor import current_document_id, record_cache, record_provider_attempt, record_retry

load_dotenv()
logger = logging.getLogger("marketpulse.ai_router")
_COOLDOWN_LOCK = threading.Lock()
_COOLDOWNS: dict[str, float] = {}
_MAX_ATTEMPTS_PER_PROVIDER = 2
# Independent provider capacity: preserve Groq -> Gemini -> OpenRouter priority,
# while allowing other providers to take work when a provider is already busy.
def _provider_slots() -> dict[str, threading.BoundedSemaphore]:
    def limit(name: str, default: int) -> int:
        try:
            return max(1, min(8, int(os.getenv(name, str(default)))))
        except (TypeError, ValueError):
            return default
    return {
        "groq": threading.BoundedSemaphore(limit("GROQ_MAX_CONCURRENT_REQUESTS", 1)),
        "gemini": threading.BoundedSemaphore(limit("GEMINI_MAX_CONCURRENT_REQUESTS", 2)),
        "openrouter": threading.BoundedSemaphore(limit("OPENROUTER_MAX_CONCURRENT_REQUESTS", 2)),
    }

_PROVIDER_SLOTS = _provider_slots()


class AIRoutingError(RuntimeError):
    """Safe summary of failed routing attempts; does not contain provider payloads."""

    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


def _int_env(name: str, default: int) -> int:
    try:
        return max(1, int(os.getenv(name, str(default))))
    except (TypeError, ValueError):
        return default


def provider_configuration() -> list[dict[str, Any]]:
    """Return provider availability without returning keys or key fragments."""
    settings = get_settings()
    return [
        {"provider": "groq", "configured": bool(os.getenv("GROQ_API_KEY")),
         "model": settings.groq_model},
        {"provider": "gemini", "configured": bool(os.getenv("GEMINI_API_KEY")),
         "model": settings.gemini_model},
        {"provider": "openrouter", "configured": bool(os.getenv("OPENROUTER_API_KEY")),
         "model": settings.openrouter_model},
    ]


def _usage(value: Any) -> dict[str, int] | None:
    if value is None:
        return None
    return {key: int(getattr(value, key)) for key in ("prompt_tokens", "completion_tokens", "total_tokens")
            if getattr(value, key, None) is not None}


def _response_to_json(response: Any) -> dict[str, Any]:
    choice_list = []
    for choice in getattr(response, "choices", []) or []:
        message = getattr(choice, "message", None)
        choice_list.append({
            "content": getattr(message, "content", None),
            "finish_reason": getattr(choice, "finish_reason", None),
        })
    return {"choices": choice_list, "usage": _usage(getattr(response, "usage", None))}


def _response_from_json(data: dict[str, Any], provider: str = "cache") -> Any:
    choices = [SimpleNamespace(message=SimpleNamespace(content=item.get("content")),
                               finish_reason=item.get("finish_reason")) for item in data.get("choices", [])]
    usage_data = data.get("usage")
    usage = SimpleNamespace(**usage_data) if usage_data else None
    return SimpleNamespace(choices=choices, usage=usage, provider=provider)


def _attach_request_id(response: Any, request_id: str, provider: str) -> Any:
    try:
        object.__setattr__(response, "request_id", request_id)
        object.__setattr__(response, "provider", provider)
        return response
    except (AttributeError, TypeError):
        return SimpleNamespace(choices=getattr(response, "choices", []),
                               usage=getattr(response, "usage", None),
                               response_headers=getattr(response, "response_headers", {}),
                               request_id=request_id, provider=provider)


def mark_request_result(response: Any, *, success: bool, diagnostic: str | None = None) -> None:
    """Finalize extraction batch state after the caller validates returned JSON."""
    request_id = getattr(response, "request_id", None)
    if not request_id:
        return
    finish_request(request_id, response=_response_to_json(response) if success else None,
                   error=None if success else (diagnostic or "extraction_output_invalid"))


def _retry_after(headers: Any) -> float | None:
    names = {str(key).lower(): value for key, value in (headers or {}).items()}
    raw = names.get("retry-after") or names.get("x-ratelimit-reset-requests") or names.get("x-ratelimit-reset-tokens")
    if raw is None:
        return None
    try:
        return max(0.0, float(raw))
    except (ValueError, TypeError):
        text = str(raw).strip().lower()
        parts = re.findall(r"(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)", text)
        if parts and "".join(number + unit for number, unit in parts) == re.sub(r"\s+", "", text):
            scale = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400}
            return sum(float(number) * scale[unit] for number, unit in parts)
        try:
            target = parsedate_to_datetime(str(raw))
            if target.tzinfo is None:
                target = target.replace(tzinfo=timezone.utc)
            return max(0.0, (target - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            try:
                target = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
                if target.tzinfo is None:
                    target = target.replace(tzinfo=timezone.utc)
                return max(0.0, (target - datetime.now(timezone.utc)).total_seconds())
            except (ValueError, TypeError):
                return None


def _quota_headers(headers: Any) -> dict[str, Any]:
    if not headers:
        return {}
    names = {str(key).lower(): value for key, value in headers.items()}
    quota: dict[str, Any] = {}
    for target, candidates in {
        "remaining_requests": ("x-ratelimit-remaining-requests", "x-ratelimit-remaining"),
        "remaining_tokens": ("x-ratelimit-remaining-tokens",),
        "reset_at": ("x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "retry-after"),
    }.items():
        for name in candidates:
            if name in names:
                quota[target] = str(names[name])
                break
    return quota


def _numeric_quota(value: Any) -> float | None:
    """Parse provider-reported remaining quota without inventing missing values."""
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return None


def _apply_reported_quota_cooldown(provider: str, quota: dict[str, Any]) -> None:
    """Temporarily avoid a provider only when it explicitly reports exhausted quota."""
    exhausted = any(
        remaining is not None and remaining <= 0
        for remaining in (
            _numeric_quota(quota.get("remaining_requests")),
            _numeric_quota(quota.get("remaining_tokens")),
        )
    )
    if not exhausted:
        return
    reset = _retry_after({"retry-after": quota.get("reset_at")}) if quota.get("reset_at") else None
    # If the provider reports exhaustion but no reset interval, don't invent a reset
    # or permanently disable it. The next request can probe it again.
    if reset is None:
        return
    with _COOLDOWN_LOCK:
        _COOLDOWNS[provider] = max(
            _COOLDOWNS.get(provider, 0.0),
            time.monotonic() + min(max(0.0, reset), 3600.0),
        )


def _request_identity(operation: str, request: dict[str, Any], batch_id: str | None) -> str:
    route_models = {entry["provider"]: entry["model"] for entry in provider_configuration()}
    identity = {"version": "marketpulse-router-v1", "operation": operation,
                "models": route_models, "batch_id": batch_id,
                "request": request}
    encoded = json.dumps(identity, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _provider_key(provider: str) -> str | None:
    return os.getenv({"groq": "GROQ_API_KEY", "gemini": "GEMINI_API_KEY", "openrouter": "OPENROUTER_API_KEY"}[provider])


def _groq_call(client: Any | None, model: str, request: dict[str, Any]):
    api = client
    if api is None:
        key = _provider_key("groq")
        if not key:
            raise LookupError("not_configured")
        api = Groq(api_key=key, max_retries=0, timeout=float(get_settings().ai_provider_timeout_seconds))
    payload = dict(request)
    operation = payload.pop("operation", "analysis")
    payload["model"] = model
    payload["stop_on_rate_limit"] = True
    payload["stop_on_bad_request"] = True
    return groq_completion(api, operation, **payload)


def _call(provider: str, client: Any | None, request: dict[str, Any]):
    configured_model = {entry["provider"]: entry["model"] for entry in provider_configuration()}[provider]
    timeout = float(get_settings().ai_provider_timeout_seconds)
    payload = dict(request)
    payload.pop("operation", None)
    model = configured_model
    if provider == "groq":
        # A supplied model is the existing Groq model choice; fallback models are provider-specific.
        model = request.get("model") or configured_model
        return _groq_call(client, model, {**payload, "operation": request.get("operation", "analysis")})
    key = _provider_key(provider)
    if not key:
        raise LookupError("not_configured")
    if provider == "gemini":
        return gemini_client.complete(key, model, payload, timeout)
    return openrouter_client.complete(key, model, payload, timeout)


def complete(client: Any | None, operation: str, **kwargs: Any):
    """Route one task to the first configured provider with available capacity."""
    return _complete_serialized(client, operation, **kwargs)


def _complete_serialized(client: Any | None, operation: str, **kwargs: Any):
    """Try providers in priority order; concurrent tasks can use independent providers."""
    batch_id = kwargs.pop("batch_id", None)
    document_id = kwargs.pop("document_id", None)
    document_id = document_id or current_document_id()
    request = dict(kwargs)
    request["operation"] = operation
    input_tokens = estimate_input_tokens(request.get("messages") or [])
    reserved = int(request.get("max_completion_tokens", request.get("max_tokens", 0)) or 0)
    request_id = _request_identity(operation, request, batch_id)

    try:
        cached, cached_response = begin_request(
            request_id, operation, request, document_id=document_id, batch_id=batch_id,
        )
    except RequestAlreadyInProgress:
        raise AIRoutingError("This identical request is already in progress; retry after it completes.", status_code=409) from None
    if cached:
        record_cache(True)
        return _attach_request_id(_response_from_json(cached_response), request_id, "cache")
    record_cache(False)

    failures: list[str] = []
    route_attempts = 0
    configured = {entry["provider"]: entry["configured"] for entry in provider_configuration()}
    try:
        for provider in ("groq", "gemini", "openrouter"):
            with _COOLDOWN_LOCK:
                cooling = _COOLDOWNS.get(provider, 0) > time.monotonic()
            has_injected_client = provider == "groq" and client is not None
            if not has_injected_client and not configured[provider]:
                failures.append(f"{provider}:not_configured")
                continue
            if cooling:
                failures.append(f"{provider}:cooldown")
                continue

            slot = _PROVIDER_SLOTS[provider]
            if not slot.acquire(blocking=False):
                failures.append(f"{provider}:busy")
                continue
            try:
                set_provider(request_id, provider)
                for attempt in range(1, _MAX_ATTEMPTS_PER_PROVIDER + 1):
                    started = time.perf_counter()
                    is_retry = route_attempts > 0
                    route_attempts += 1
                    if is_retry and provider == "groq":
                        record_retry(operation)
                    logger.info("AI request started provider=%s operation=%s attempt=%s estimated_input_tokens=%s reserved_output_tokens=%s",
                                provider, operation, attempt, input_tokens, reserved)
                    status = None
                    response = None
                    quota = {}
                    try:
                        response = _call(provider, client if provider == "groq" else None, request)
                        elapsed = time.perf_counter() - started
                        headers = getattr(response, "response_headers", {})
                        quota = _quota_headers(headers)
                        _apply_reported_quota_cooldown(provider, quota)
                        record_provider_attempt(provider, success=True,
                                                estimated_input_tokens=getattr(response, "marketpulse_estimated_input_tokens", input_tokens),
                                                reserved_output_tokens=getattr(response, "marketpulse_reserved_output_tokens", reserved),
                                                usage=getattr(response, "usage", None),
                                                elapsed=elapsed, retry=is_retry, quota=quota,
                                                operation=operation, update_global=provider != "groq")
                        if operation == "extraction":
                            store_unvalidated_response(request_id, _response_to_json(response))
                        else:
                            finish_request(request_id, response=_response_to_json(response))
                        actual_usage = getattr(response, "usage", None)
                        logger.info("AI request finished provider=%s operation=%s success=true prompt_tokens=%s completion_tokens=%s elapsed_seconds=%.3f",
                                    provider, operation,
                                    getattr(actual_usage, "prompt_tokens", "unknown") if actual_usage else "unknown",
                                    getattr(actual_usage, "completion_tokens", "unknown") if actual_usage else "unknown",
                                    elapsed)
                        return _attach_request_id(response, request_id, provider)
                    except GroqRequestTooLarge as exc:
                        finish_request(request_id, error="request_too_large")
                        record_provider_attempt(provider, success=False, estimated_input_tokens=input_tokens,
                                                reserved_output_tokens=reserved, elapsed=time.perf_counter() - started,
                                                status_code=413, retry=attempt > 1)
                        raise
                    except Exception as exc:
                        status = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
                        try:
                            status = int(status) if status is not None else None
                        except (ValueError, TypeError):
                            status = None
                        headers = getattr(exc, "headers", None) or getattr(getattr(exc, "response", None), "headers", None)
                        quota = _quota_headers(headers)
                        elapsed = time.perf_counter() - started
                        record_provider_attempt(provider, success=False, estimated_input_tokens=input_tokens,
                                                reserved_output_tokens=reserved, elapsed=elapsed, status_code=status,
                                                retry=is_retry, quota=quota, operation=operation,
                                                update_global=provider != "groq")
                        logger.warning("AI request failed provider=%s operation=%s status=%s error_type=%s",
                                       provider, operation, status or "network", type(exc).__name__)
                        if status == 429:
                            retry_after = _retry_after(headers)
                            cooldown = retry_after if retry_after is not None else float(get_settings().ai_router_429_cooldown_seconds)
                            with _COOLDOWN_LOCK:
                                _COOLDOWNS[provider] = time.monotonic() + min(max(0.0, cooldown), 3600)
                            failures.append(f"{provider}:rate_limited")
                            break
                        if status in {400, 413}:
                            finish_request(request_id, error=f"http_{status}")
                            if status == 413:
                                raise AIRoutingError("HTTP 413: request too large; split or reduce the extraction batch.", status_code=413) from None
                            raise AIRoutingError(f"{provider} rejected the request with HTTP {status}; no retry was made.") from None
                        if status == 404:
                            with _COOLDOWN_LOCK:
                                _COOLDOWNS[provider] = max(_COOLDOWNS.get(provider, 0.0), time.monotonic() + 300.0)
                            failures.append(f"{provider}:model_or_endpoint_not_found")
                            break
                        if status in {401, 403}:
                            failures.append(f"{provider}:authentication_configuration")
                            break
                        if status is not None and status < 500:
                            finish_request(request_id, error=f"http_{status}")
                            raise AIRoutingError(f"{provider} rejected the request with HTTP {status}; check request parameters.") from None
                        transient = (status is None and isinstance(exc, (TimeoutError, ConnectionError))) or type(exc).__name__ in {
                            "APIConnectionError", "APITimeoutError", "TimeoutException",
                        } or (status is not None and status >= 500)
                        if transient and attempt < _MAX_ATTEMPTS_PER_PROVIDER:
                            delay = min(2 ** (attempt - 1), 4) + random.uniform(0.05, 0.25)
                            logger.info("AI provider retry provider=%s operation=%s attempt=%s delay_seconds=%.2f",
                                        provider, operation, attempt + 1, delay)
                            time.sleep(delay)
                            continue
                        failures.append(f"{provider}:temporarily_unavailable" if transient else f"{provider}:request_failed")
                        break
            finally:
                slot.release()
    except Exception:
        raise

    failure_summary = ",".join(failures) or "all_providers_unavailable"
    finish_request(request_id, error=failure_summary, pending=True)
    status_code = 429 if any("rate_limited" in item for item in failures) else None
    logger.warning("AI route exhausted operation=%s providers=%s request_id=%s", operation,
                   ",".join(failures), request_id[:12])
    if failures and all(item.endswith("not_configured") for item in failures):
        message = "No AI provider API keys are configured. The request remains recorded for retry."
    elif failures and all("rate_limited" in item or "cooldown" in item for item in failures):
        message = "All configured providers are rate limited or cooling down. The request remains recorded for retry."
    elif any("authentication_configuration" in item for item in failures):
        message = "A provider rejected its credentials. Verify API key configuration; the request remains recorded for retry."
    else:
        message = "No configured provider completed this request. Check provider availability and quota; the request remains recorded for retry."
    raise AIRoutingError(message, status_code=status_code)
