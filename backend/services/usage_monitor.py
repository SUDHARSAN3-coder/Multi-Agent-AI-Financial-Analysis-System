"""In-memory Groq and processing usage counters; no database/schema writes."""

from __future__ import annotations

from collections import defaultdict
from collections import deque
from contextlib import contextmanager
from contextvars import ContextVar
from contextvars import Token
import logging
from threading import RLock
from time import perf_counter
from time import time as wall_time
from typing import Iterator


_CURRENT_DOCUMENT: ContextVar[str | None] = ContextVar(
    "marketpulse_document_id", default=None
)
logger = logging.getLogger("marketpulse.usage")
_LOCK = RLock()
_FIELDS = (
    "total_requests", "successful_requests", "failed_requests", "retry_count",
    "prompt_tokens", "completion_tokens", "total_tokens", "cache_hits",
    "cache_misses", "processing_duration_seconds", "groq_duration_seconds",
    "estimated_input_tokens", "reserved_output_tokens", "tpm_errors", "rate_limit_429_errors", "preflight_splits",
    "successful_extraction_batches", "failed_extraction_batches", "cached_extraction_batches",
)
_GLOBAL = {field: 0 for field in _FIELDS}
_BY_DOCUMENT: dict[str, dict[str, int | float]] = defaultdict(
    lambda: {field: 0 for field in _FIELDS}
)
_BY_OPERATION: dict[str, dict[str, int]] = defaultdict(
    lambda: {"requests": 0, "successes": 0, "failures": 0, "retries": 0,
             "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
             "estimated_input_tokens": 0, "reserved_output_tokens": 0,
             "tpm_errors": 0, "rate_limit_429_errors": 0, "preflight_splits": 0,
             "successful_extraction_batches": 0, "failed_extraction_batches": 0,
             "cached_extraction_batches": 0}
)
_PROVIDER_FIELDS = (
    "requests", "successes", "failures", "retries", "rate_limit_429", "http_413",
    "estimated_input_tokens", "reserved_output_tokens", "prompt_tokens",
    "completion_tokens", "total_tokens", "response_seconds", "usage_reports",
)
_BY_PROVIDER: dict[str, dict] = defaultdict(lambda: {
    **{field: 0 for field in _PROVIDER_FIELDS}, "status": "not_configured",
    "remaining_requests": None, "remaining_tokens": None, "reset_at": None,
    "requests_last_minute": 0, "requests_last_24h": 0, "reported_tokens_last_minute": 0,
})
_PROVIDER_WINDOWS: dict[str, deque] = defaultdict(deque)


def _targets() -> tuple[dict, dict | None]:
    document_id = _CURRENT_DOCUMENT.get()
    if document_id is None:
        return _GLOBAL, None
    with _LOCK:
        return _GLOBAL, _BY_DOCUMENT[document_id]


@contextmanager
def document_usage_scope(document_id: str) -> Iterator[None]:
    token = _CURRENT_DOCUMENT.set(str(document_id))
    started = perf_counter()
    with _LOCK:
        _BY_DOCUMENT[str(document_id)]
    try:
        yield
    finally:
        elapsed = perf_counter() - started
        with _LOCK:
            _GLOBAL["processing_duration_seconds"] += elapsed
            _BY_DOCUMENT[str(document_id)]["processing_duration_seconds"] += elapsed
        _CURRENT_DOCUMENT.reset(token)


def set_document_context(document_id: str) -> Token:
    with _LOCK:
        _BY_DOCUMENT[str(document_id)]
    return _CURRENT_DOCUMENT.set(str(document_id))


def current_document_id() -> str | None:
    return _CURRENT_DOCUMENT.get()


def reset_document_context(token: Token) -> None:
    _CURRENT_DOCUMENT.reset(token)


def record_processing_duration(document_id: str, elapsed: float) -> None:
    with _LOCK:
        _GLOBAL["processing_duration_seconds"] += elapsed
        _BY_DOCUMENT[str(document_id)]["processing_duration_seconds"] += elapsed
        stats = dict(_BY_DOCUMENT[str(document_id)])
    logger.info(
        "Document processing summary document_id=%s duration_seconds=%.3f requests=%s prompt_tokens=%s completion_tokens=%s total_tokens=%s retries=%s cache_hits=%s cache_misses=%s",
        str(document_id), elapsed, stats["total_requests"], stats["prompt_tokens"],
        stats["completion_tokens"], stats["total_tokens"], stats["retry_count"],
        stats["cache_hits"], stats["cache_misses"],
    )


def record_request_started(operation: str, *, input_tokens: int = 0, output_tokens: int = 0) -> None:
    global_stats, document_stats = _targets()
    with _LOCK:
        global_stats["total_requests"] += 1
        if document_stats is not None:
            document_stats["total_requests"] += 1
        for stats in (global_stats, document_stats):
            if stats is not None:
                stats["estimated_input_tokens"] += input_tokens
                stats["reserved_output_tokens"] += output_tokens
        op = _BY_OPERATION[operation]
        op["requests"] += 1
        op["estimated_input_tokens"] += input_tokens
        op["reserved_output_tokens"] += output_tokens


def record_http_error(status_code: int | None) -> None:
    field = "rate_limit_429_errors" if status_code == 429 else "tpm_errors" if status_code == 413 else None
    if field is None:
        return
    global_stats, document_stats = _targets()
    with _LOCK:
        global_stats[field] += 1
        if document_stats is not None:
            document_stats[field] += 1


def record_preflight_split(operation: str = "extraction") -> None:
    global_stats, document_stats = _targets()
    with _LOCK:
        global_stats["preflight_splits"] += 1
        if document_stats is not None:
            document_stats["preflight_splits"] += 1
        _BY_OPERATION[operation]["preflight_splits"] += 1


def record_extraction_batch(status: str) -> None:
    field = {
        "success": "successful_extraction_batches",
        "failed": "failed_extraction_batches",
        "cached": "cached_extraction_batches",
    }.get(status)
    if field is None:
        return
    global_stats, document_stats = _targets()
    with _LOCK:
        global_stats[field] += 1
        if document_stats is not None:
            document_stats[field] += 1
        _BY_OPERATION["extraction"][field] += 1


def record_request_finished(
    operation: str,
    *,
    elapsed: float,
    success: bool,
    usage: object | None = None,
) -> None:
    global_stats, document_stats = _targets()
    prompt = int(getattr(usage, "prompt_tokens", 0) or 0) if usage else 0
    completion = int(getattr(usage, "completion_tokens", 0) or 0) if usage else 0
    total = int(getattr(usage, "total_tokens", prompt + completion) or 0) if usage else 0
    with _LOCK:
        status_field = "successful_requests" if success else "failed_requests"
        operation_field = "successes" if success else "failures"
        for stats in (global_stats, document_stats):
            if stats is None:
                continue
            stats[status_field] += 1
            stats["groq_duration_seconds"] += elapsed
            stats["prompt_tokens"] += prompt
            stats["completion_tokens"] += completion
            stats["total_tokens"] += total
        op = _BY_OPERATION[operation]
        op[operation_field] += 1
        op["prompt_tokens"] += prompt
        op["completion_tokens"] += completion
        op["total_tokens"] += total


def record_retry(operation: str) -> None:
    global_stats, document_stats = _targets()
    with _LOCK:
        global_stats["retry_count"] += 1
        if document_stats is not None:
            document_stats["retry_count"] += 1
        _BY_OPERATION[operation]["retries"] += 1


def record_cache(hit: bool) -> None:
    global_stats, document_stats = _targets()
    field = "cache_hits" if hit else "cache_misses"
    with _LOCK:
        global_stats[field] += 1
        if document_stats is not None:
            document_stats[field] += 1


def get_usage(document_id: str | None = None) -> dict:
    with _LOCK:
        if document_id is None:
            return {
                **_GLOBAL,
                "by_document": {key: dict(value) for key, value in _BY_DOCUMENT.items()},
                "by_operation": {key: dict(value) for key, value in _BY_OPERATION.items()},
            }
        return dict(_BY_DOCUMENT.get(str(document_id), {field: 0 for field in _FIELDS}))


def reset_usage() -> None:
    """Reset counters for isolated tests or explicit developer diagnostics."""
    with _LOCK:
        for field in _FIELDS:
            _GLOBAL[field] = 0
        _BY_DOCUMENT.clear()
        _BY_OPERATION.clear()
        _BY_PROVIDER.clear()
        _PROVIDER_WINDOWS.clear()


def record_provider_attempt(provider: str, *, success: bool, estimated_input_tokens: int = 0,
                            reserved_output_tokens: int = 0, usage: object | None = None,
                            elapsed: float = 0.0, status_code: int | None = None,
                            retry: bool = False, quota: dict | None = None,
                            operation: str = "analysis", update_global: bool = False) -> None:
    """Track provider attempts and only count provider-reported tokens as actual usage."""
    prompt = int(getattr(usage, "prompt_tokens", 0) or 0) if usage else 0
    completion = int(getattr(usage, "completion_tokens", 0) or 0) if usage else 0
    total = int(getattr(usage, "total_tokens", prompt + completion) or 0) if usage else 0
    with _LOCK:
        stats = _BY_PROVIDER[provider]
        now = wall_time()
        window = _PROVIDER_WINDOWS[provider]
        window.append((now, total if usage else None))
        while window and now - window[0][0] > 24 * 60 * 60:
            window.popleft()
        minute_items = [entry for entry in window if now - entry[0] <= 60]
        stats["requests_last_minute"] = len(minute_items)
        stats["requests_last_24h"] = len(window)
        stats["reported_tokens_last_minute"] = sum(item[1] or 0 for item in minute_items)
        stats["requests"] += 1
        stats["successes" if success else "failures"] += 1
        stats["retries"] += int(retry)
        stats["estimated_input_tokens"] += estimated_input_tokens
        stats["reserved_output_tokens"] += reserved_output_tokens
        stats["prompt_tokens"] += prompt
        stats["completion_tokens"] += completion
        stats["total_tokens"] += total
        stats["usage_reports"] += int(usage is not None)
        stats["response_seconds"] += elapsed
        stats["status"] = ("available" if success else "rate_limited" if status_code == 429 else
                            "authentication_error" if status_code in {401, 403} else "unavailable")
        stats["rate_limit_429"] += int(status_code == 429)
        stats["http_413"] += int(status_code == 413)
        if quota:
            for key in ("remaining_requests", "remaining_tokens", "reset_at"):
                if key in quota:
                    stats[key] = quota[key]
        if update_global:
            global_stats, document_stats = _targets()
            for target in (global_stats, document_stats):
                if target is None:
                    continue
                target["total_requests"] += 1
                target["successful_requests" if success else "failed_requests"] += 1
                target["retry_count"] += int(retry)
                target["estimated_input_tokens"] += estimated_input_tokens
                target["reserved_output_tokens"] += reserved_output_tokens
                target["prompt_tokens"] += prompt
                target["completion_tokens"] += completion
                target["total_tokens"] += total
                if status_code == 429:
                    target["rate_limit_429_errors"] += 1
                elif status_code == 413:
                    target["tpm_errors"] += 1
            op = _BY_OPERATION[operation]
            op["requests"] += 1
            op["successes" if success else "failures"] += 1
            op["retries"] += int(retry)
            op["estimated_input_tokens"] += estimated_input_tokens
            op["reserved_output_tokens"] += reserved_output_tokens
            op["prompt_tokens"] += prompt
            op["completion_tokens"] += completion
            op["total_tokens"] += total


def get_provider_usage() -> dict[str, dict]:
    with _LOCK:
        return {name: dict(value) for name, value in _BY_PROVIDER.items()}
