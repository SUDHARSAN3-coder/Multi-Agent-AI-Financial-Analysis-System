import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from backend.services import groq_client, usage_monitor


class RateLimitError(Exception):
    status_code = 429

    def __init__(self, retry_after="0"):
        super().__init__("rate limited")
        self.response = SimpleNamespace(headers={"retry-after": retry_after})


class FakeCompletions:
    def __init__(self, outcomes):
        self.outcomes = iter(outcomes)
        self.calls = 0
        self.requests = []

    def create(self, **kwargs):
        self.calls += 1
        self.requests.append(kwargs)
        outcome = next(self.outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def client(*outcomes):
    completions = FakeCompletions(outcomes)
    return SimpleNamespace(chat=SimpleNamespace(completions=completions)), completions


@pytest.fixture(autouse=True)
def reset_counters(monkeypatch):
    usage_monitor.reset_usage()
    groq_client._LIMITER.reset()
    monkeypatch.setenv("GROQ_TPM_LIMIT", "100000")
    monkeypatch.setenv("GROQ_SAFE_TOKEN_BUDGET", "80000")
    monkeypatch.setenv("GROQ_MAX_COMPLETION_TOKENS", "4000")
    monkeypatch.setenv("GROQ_REQUESTS_PER_MINUTE", "10000")
    monkeypatch.setattr(groq_client.time, "sleep", lambda _: None)
    yield
    usage_monitor.reset_usage()
    groq_client._LIMITER.reset()


def test_429_retry_obeys_retry_after_and_records_usage(monkeypatch):
    success = SimpleNamespace(
        choices=[object()],
        usage=SimpleNamespace(prompt_tokens=10, completion_tokens=4, total_tokens=14),
    )
    api, calls = client(RateLimitError("0"), success)
    with usage_monitor.document_usage_scope("doc-1"):
        response = groq_client.groq_completion(api, "extraction", model="test")
    assert response is success
    assert calls.calls == 2
    usage = usage_monitor.get_usage("doc-1")
    assert usage["total_requests"] == 2
    assert usage["successful_requests"] == 1
    assert usage["failed_requests"] == 1
    assert usage["retry_count"] == 1
    assert usage["total_tokens"] == 14


def test_429_retries_are_bounded_to_three_total_attempts():
    api, calls = client(RateLimitError(), RateLimitError(), RateLimitError())
    with usage_monitor.document_usage_scope("doc-2"):
        with pytest.raises(RateLimitError):
            groq_client.groq_completion(api, "analysis")
    assert calls.calls == groq_client.MAX_ATTEMPTS == 3
    usage = usage_monitor.get_usage("doc-2")
    assert usage["failed_requests"] == 3
    assert usage["retry_count"] == 2


def test_retry_after_uses_header_plus_positive_jitter(monkeypatch):
    success = SimpleNamespace(choices=[object()], usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1, total_tokens=2))
    api, _ = client(RateLimitError("2"), success)
    delays = []
    monkeypatch.setattr(groq_client.random, "uniform", lambda _low, _high: 0.25)
    monkeypatch.setattr(groq_client.time, "sleep", delays.append)
    monkeypatch.setattr(groq_client._LIMITER, "cooldown", lambda _seconds: None)
    groq_client.groq_completion(api, "extraction", messages=[], max_completion_tokens=10)
    assert delays == [2.25]


def test_large_retry_after_is_not_violated_by_an_early_retry():
    api, calls = client(RateLimitError("120"), object())
    with pytest.raises(RateLimitError):
        groq_client.groq_completion(api, "evaluation")
    assert calls.calls == 1
    assert usage_monitor.get_usage()["total_requests"] == 1


def test_success_without_choices_is_counted_as_failed_response():
    api, _ = client(SimpleNamespace(choices=[], usage=None))
    groq_client.groq_completion(api, "analysis")
    usage = usage_monitor.get_usage()
    assert usage["successful_requests"] == 0
    assert usage["failed_requests"] == 1


def test_preflight_rejects_oversized_prompt_before_network_call(monkeypatch):
    monkeypatch.setenv("GROQ_TPM_LIMIT", "8000")
    monkeypatch.setenv("GROQ_SAFE_TOKEN_BUDGET", "5000")
    monkeypatch.setenv("GROQ_MAX_COMPLETION_TOKENS", "1000")
    api, calls = client(SimpleNamespace(choices=[object()]))
    with pytest.raises(groq_client.GroqRequestTooLarge):
        groq_client.groq_completion(
            api, "extraction", messages=[{"role": "user", "content": "x" * 12_000}],
            max_completion_tokens=1500,
        )
    assert calls.calls == 0
    assert usage_monitor.get_usage()["total_requests"] == 0


def test_request_output_budget_is_clamped_and_counted(monkeypatch):
    response = SimpleNamespace(choices=[object()], usage=SimpleNamespace(prompt_tokens=40, completion_tokens=12, total_tokens=52))
    api, calls = client(response)
    monkeypatch.setenv("GROQ_MAX_COMPLETION_TOKENS", "1200")
    groq_client.groq_completion(
        api, "analysis", messages=[{"role": "user", "content": "small prompt"}],
        max_completion_tokens=20_000,
    )
    assert calls.requests[0]["max_completion_tokens"] == 1200
    usage = usage_monitor.get_usage()
    assert usage["estimated_input_tokens"] > 0
    assert usage["reserved_output_tokens"] <= 1200


def test_json_mode_400_is_logged_safely_and_not_retried(caplog):
    class JsonModeError(Exception):
        status_code = 400
        response = SimpleNamespace(json=lambda: {"error": {
            "code": "json_validate_failed", "type": "invalid_request_error",
            "message": "json_validate_failed: unsupported response_format",
        }})

    api, calls = client(JsonModeError("json_validate_failed"))
    with pytest.raises(JsonModeError):
        groq_client.groq_completion(
            api, "evaluation", messages=[{"role": "user", "content": "sensitive financial text"}],
            response_format={"type": "json_object"}, max_completion_tokens=300,
        )
    assert calls.calls == 1
    assert calls.requests[0]["response_format"] == {"type": "json_object"}
    assert "response_format" in caplog.text
    assert "sensitive financial text" not in caplog.text


def test_other_http_400_is_logged_safely_without_retry(caplog):
    class ParameterError(Exception):
        status_code = 400
        response = SimpleNamespace(json=lambda: {"error": {
            "code": "invalid_parameter", "type": "invalid_request_error",
            "message": "temperature unsupported; document text was sensitive",
        }})

    api, calls = client(ParameterError("400 invalid parameter"), SimpleNamespace(choices=[object()]))
    with pytest.raises(ParameterError):
        groq_client.groq_completion(api, "analysis", messages=[{"role": "user", "content": "private source passage"}])
    assert calls.calls == 1
    assert "model_parameters_or_token_budget" in caplog.text
    assert "sensitive" not in caplog.text
    assert "private source passage" not in caplog.text


@pytest.mark.parametrize(("status", "category"), [
    (401, "authentication"),
    (402, "billing or quota"),
    (404, "model or endpoint"),
    (429, "rate limit"),
    (500, "service or network"),
])
def test_safe_error_summary_distinguishes_provider_failure_categories(status, category):
    error = Exception("raw provider message")
    error.status_code = status
    summary = groq_client.safe_error_summary(error)
    assert category in summary.lower()


def test_safe_error_summary_distinguishes_network_exception():
    class TimeoutError(Exception):
        pass

    summary = groq_client.safe_error_summary(TimeoutError("timeout"))
    assert "network or timeout failure" in summary.lower()


def test_shared_limiter_serializes_requests_across_agents():
    guard = threading.Lock()
    current = 0
    peak = 0

    class ConcurrentCompletions:
        def create(self, **kwargs):
            nonlocal current, peak
            with guard:
                current += 1
                peak = max(peak, current)
            time.sleep(0.04)
            with guard:
                current -= 1
            return SimpleNamespace(choices=[object()], usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1, total_tokens=2))

    api = SimpleNamespace(chat=SimpleNamespace(completions=ConcurrentCompletions()))
    def run(operation):
        groq_client.groq_completion(api, operation, messages=[{"role": "user", "content": "small"}], max_completion_tokens=20)

    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(run, ("extraction", "analysis", "evaluation")))
    assert peak == 1
