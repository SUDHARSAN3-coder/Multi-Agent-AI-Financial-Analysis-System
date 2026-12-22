"""Shared TPM-safe Groq request path, limiter, retries, and safe diagnostics."""

from __future__ import annotations

import json
import logging
import math
import os
import random
import re
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

from backend.services.usage_monitor import (
    record_http_error,
    record_request_finished,
    record_request_started,
    record_retry,
)

logger = logging.getLogger(__name__)
MAX_ATTEMPTS = 3
MAX_RETRY_WAIT_SECONDS = 60
DEFAULT_TPM_LIMIT = 8_000
DEFAULT_SAFE_BUDGET = 6_000
DEFAULT_MAX_COMPLETION = 1_200
DEFAULT_REQUESTS_PER_MINUTE = 30
WINDOW_SECONDS = 60.0


class GroqRequestTooLarge(ValueError):
    """Raised before sending a request whose conservative estimate exceeds budget."""

    status_code = 413


def _positive_int_env(name: str, default: int) -> int:
    try:
        return max(1, int(os.getenv(name, str(default))))
    except (TypeError, ValueError):
        return default


def _budgets() -> tuple[int, int, int, int]:
    tpm_limit = _positive_int_env("GROQ_TPM_LIMIT", DEFAULT_TPM_LIMIT)
    safe_budget = min(
        tpm_limit,
        _positive_int_env("GROQ_SAFE_TOKEN_BUDGET", min(DEFAULT_SAFE_BUDGET, tpm_limit)),
    )
    output_cap = min(safe_budget, _positive_int_env("GROQ_MAX_COMPLETION_TOKENS", DEFAULT_MAX_COMPLETION))
    request_limit = _positive_int_env("GROQ_REQUESTS_PER_MINUTE", DEFAULT_REQUESTS_PER_MINUTE)
    return tpm_limit, safe_budget, output_cap, request_limit


def estimate_input_tokens(messages: list[dict[str, Any]]) -> int:
    """Conservative preflight estimate; UTF-8 bytes / 2 plus chat framing overhead."""
    encoded = json.dumps(messages, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return math.ceil(len(encoded) / 2) + 48 + 12 * len(messages)


@dataclass
class _Reservation:
    started: float
    tokens: int
    active: bool = True


class GroqTPMLimiter:
    """Serialize calls and enforce shared rolling token and request budgets."""

    def __init__(self) -> None:
        self._condition = threading.Condition()
        self._window: deque[_Reservation] = deque()
        self._active = False
        self._cooldown_until = 0.0

    def cooldown(self, seconds: float) -> None:
        with self._condition:
            self._cooldown_until = max(self._cooldown_until, time.monotonic() + max(0.0, seconds))
            self._condition.notify_all()

    def reserve(self, tokens: int, tpm_limit: int, requests_per_minute: int = DEFAULT_REQUESTS_PER_MINUTE) -> _Reservation:
        if tokens > tpm_limit:
            raise GroqRequestTooLarge(
                f"Estimated request is {tokens} tokens, above the configured TPM limit."
            )
        with self._condition:
            while True:
                now = time.monotonic()
                while self._window and not self._window[0].active and now - self._window[0].started >= WINDOW_SECONDS:
                    self._window.popleft()
                used = sum(item.tokens for item in self._window)
                cooling_down = now < self._cooldown_until
                request_budget_available = len(self._window) < requests_per_minute
                if not self._active and not cooling_down and used + tokens <= tpm_limit and request_budget_available:
                    item = _Reservation(now, tokens)
                    self._window.append(item)
                    self._active = True
                    return item
                if self._active:
                    self._condition.wait()
                    continue
                if cooling_down:
                    self._condition.wait(timeout=self._cooldown_until - now)
                    continue
                oldest = next((entry for entry in self._window if not entry.active), None)
                wait = max(0.05, WINDOW_SECONDS - (now - oldest.started)) if oldest else 0.05
                self._condition.wait(timeout=wait)

    def finish(self, reservation: _Reservation, actual_tokens: int | None) -> None:
        with self._condition:
            if actual_tokens is not None:
                reservation.tokens = max(0, int(actual_tokens)) if actual_tokens is not None else reservation.tokens
            reservation.active = False
            self._active = False
            self._condition.notify_all()

    def reset(self) -> None:
        """Reset only for isolated tests; do not expose as an API operation."""
        with self._condition:
            self._window.clear()
            self._active = False
            self._cooldown_until = 0.0
            self._condition.notify_all()


_LIMITER = GroqTPMLimiter()


def _status_code(error: Exception) -> int | None:
    status = getattr(error, "status_code", None)
    if status is None:
        status = getattr(getattr(error, "response", None), "status_code", None)
    try:
        return int(status) if status is not None else None
    except (TypeError, ValueError):
        return None


def _safe_provider_fields(error: Exception) -> tuple[str, str, str]:
    response = getattr(error, "response", None)
    payload: dict[str, Any] = {}
    try:
        data = response.json() if response is not None else {}
        candidate = data.get("error", data) if isinstance(data, dict) else {}
        if isinstance(candidate, dict):
            payload = candidate
    except Exception:
        pass
    code = str(payload.get("code") or "unknown")
    kind = str(payload.get("type") or "unknown")
    # Only report a coarse category. Provider messages can echo request fragments.
    raw = str(payload.get("message") or "").casefold()
    code_lower = code.casefold()
    if "json_validate_failed" in code_lower or "json_validate_failed" in raw or "response_format" in raw:
        category = "response_format"
    elif "schema" in code_lower or "schema" in raw or "json schema" in raw:
        category = "schema"
    elif any(word in code_lower or word in raw for word in ("model", "temperature", "token", "max_completion", "top_p")):
        category = "model_parameters_or_token_budget"
    elif any(word in code_lower or word in raw for word in ("invalid", "malformed")):
        category = "malformed_request"
    else:
        category = "provider_rejected_request"
    safe = lambda value: re.sub(r"[^A-Za-z0-9_.-]", "_", value)[:80] or "unknown"
    return safe(code), safe(kind), category


def safe_error_summary(error: Exception) -> str:
    provider = str(getattr(error, "provider", "Groq")).title()
    diagnostic = getattr(error, "safe_diagnostic", None)
    if diagnostic in {
        "malformed_json", "truncated_json", "empty_content", "schema_validation_failure",
        "missing_metrics_array", "missing_response_choices", "invalid_response_schema",
        "eps_impact_or_change_not_actual_reported_eps", "conflicting_metric_values",
        "currency_not_supported_by_source", "unit_not_supported_by_source",
        "validation_failure",
    }:
        chars = min(max(int(getattr(error, "content_chars", 0) or 0), 0), 100_000)
        finish_reason = getattr(error, "finish_reason", None)
        suffix = f" (content_chars={chars}, finish_reason={finish_reason})" if hasattr(error, "content_chars") else ""
        return f"HTTP 200: extraction response {diagnostic.replace('_', ' ')}{suffix}."
    status = _status_code(error)
    if status == 413:
        return f"HTTP 413: {provider} request exceeded the provider token limit."
    if status in (401, 403):
        return f"HTTP {status}: {provider} authentication or authorization failed."
    if status == 402:
        return f"HTTP 402: {provider} billing or quota is unavailable."
    if status == 429:
        return f"HTTP 429: {provider} rate limit reached."
    if status == 404:
        return f"HTTP 404: {provider} model or endpoint was not found."
    if status == 400:
        code, kind, category = _safe_provider_fields(error)
        return f"HTTP 400: provider rejected {category} (type={kind}, code={code})."
    if status == 408:
        return f"HTTP 408: {provider} request timed out."
    if status is not None and status >= 500:
        return f"HTTP {status}: {provider} service or network failure."
    if status is None:
        error_name = type(error).__name__.casefold()
        if any(token in error_name for token in ("timeout", "connect", "network", "dns")):
            return f"{type(error).__name__}: {provider} network or timeout failure."
    return f"{type(error).__name__}: request failed; provider details omitted."


def _retry_after(error: Exception) -> float | None:
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None) or getattr(error, "headers", None)
    if not headers:
        return None
    value = headers.get("retry-after") or headers.get("Retry-After")
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        try:
            retry_at = parsedate_to_datetime(str(value))
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=timezone.utc)
            return max(0.0, (retry_at - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def _prepare_request(kwargs: dict[str, Any]) -> tuple[dict[str, Any], int, int, int, int]:
    tpm_limit, safe_budget, output_cap, request_limit = _budgets()
    prepared = dict(kwargs)
    messages = prepared.get("messages") or []
    input_tokens = estimate_input_tokens(messages)
    output_key = "max_completion_tokens" if "max_completion_tokens" in prepared else "max_tokens"
    requested_output = prepared.get(output_key, output_cap)
    try:
        requested_output = max(1, int(requested_output))
    except (TypeError, ValueError):
        requested_output = output_cap
    completion_tokens = min(requested_output, output_cap, safe_budget - input_tokens)
    if completion_tokens < 1:
        raise GroqRequestTooLarge(
            f"Estimated input is {input_tokens} tokens and exceeds the safe request budget; split or shorten the prompt."
        )
    prepared[output_key] = completion_tokens
    total_estimate = input_tokens + completion_tokens
    if total_estimate > safe_budget:
        raise GroqRequestTooLarge("Estimated Groq request exceeds the configured safe token budget.")
    return prepared, input_tokens, completion_tokens, tpm_limit, request_limit


def groq_completion(client: Any, operation: str, **kwargs: Any) -> Any:
    """Preflight every request, serialize shared TPM use, and retry only safe cases."""
    request_kwargs = dict(kwargs)
    stop_on_rate_limit = bool(request_kwargs.pop("stop_on_rate_limit", False))
    stop_on_bad_request = bool(request_kwargs.pop("stop_on_bad_request", False))
    attempt = 0

    while attempt < MAX_ATTEMPTS:
        prepared, input_tokens, output_tokens, tpm_limit, request_limit = _prepare_request(request_kwargs)
        reservation = _LIMITER.reserve(input_tokens + output_tokens, tpm_limit, request_limit)
        attempt += 1
        started = time.perf_counter()
        record_request_started(operation, input_tokens=input_tokens, output_tokens=output_tokens)
        logger.info(
            "Groq request started operation=%s attempt=%s input_tokens_estimated=%s output_tokens_reserved=%s",
            operation, attempt, input_tokens, output_tokens,
        )
        try:
            completion_api = client.chat.completions
            raw_api = getattr(completion_api, "with_raw_response", None)
            if raw_api is not None:
                raw_response = raw_api.create(**prepared)
                response = raw_response.parse()
                headers = getattr(raw_response, "headers", None)
                if headers:
                    try:
                        object.__setattr__(response, "response_headers", dict(headers))
                    except (AttributeError, TypeError):
                        pass
            else:
                response = completion_api.create(**prepared)
        except Exception as exc:
            elapsed = time.perf_counter() - started
            status = _status_code(exc)
            record_request_finished(operation, elapsed=elapsed, success=False)
            record_http_error(status)
            _LIMITER.finish(reservation, None)

            code, kind, category = _safe_provider_fields(exc) if status == 400 else ("unknown", "unknown", "unknown")
            logger.warning(
                "Groq request failed operation=%s status=%s type=%s code=%s category=%s",
                operation, status or "network", kind, code, category,
            )
            if status == 400 and stop_on_bad_request:
                logger.warning("Groq HTTP 400 operation=%s; stopping extraction without retry.", operation)
                raise
            if status == 429 and stop_on_rate_limit:
                retry_after = _retry_after(exc)
                if retry_after is not None:
                    _LIMITER.cooldown(min(retry_after, MAX_RETRY_WAIT_SECONDS))
                logger.warning("Groq 429 operation=%s; stopping this extraction run without retry.", operation)
                raise
            if status != 429 or attempt >= MAX_ATTEMPTS:
                raise

            retry_after = _retry_after(exc)
            backoff = min(2 ** (attempt - 1), 8)
            delay = (retry_after + random.uniform(0.1, 0.6)) if retry_after is not None else backoff + random.uniform(0.1, 0.6)
            _LIMITER.cooldown(delay)
            if delay > MAX_RETRY_WAIT_SECONDS:
                logger.warning("Stopping Groq retry operation=%s: Retry-After exceeds bounded wait.", operation)
                raise
            record_retry(operation)
            logger.warning("Groq 429 operation=%s; retry %s/%s after %.2fs", operation, attempt, MAX_ATTEMPTS - 1, delay)
            time.sleep(delay)
            continue

        elapsed = time.perf_counter() - started
        choices = getattr(response, "choices", None)
        usage = getattr(response, "usage", None)
        actual_tokens = getattr(usage, "total_tokens", None) if usage else None
        _LIMITER.finish(reservation, actual_tokens)
        record_request_finished(operation, elapsed=elapsed, success=bool(choices), usage=usage)
        try:
            object.__setattr__(response, "marketpulse_estimated_input_tokens", input_tokens)
            object.__setattr__(response, "marketpulse_reserved_output_tokens", output_tokens)
        except (AttributeError, TypeError):
            pass
        logger.info(
            "Groq request finished operation=%s success=%s prompt_tokens=%s completion_tokens=%s total_tokens=%s elapsed_seconds=%.3f",
            operation, bool(choices),
            getattr(usage, "prompt_tokens", 0) if usage else 0,
            getattr(usage, "completion_tokens", 0) if usage else 0,
            getattr(usage, "total_tokens", 0) if usage else 0,
            elapsed,
        )
        return response

    raise RuntimeError("Groq request failed after bounded retries")
