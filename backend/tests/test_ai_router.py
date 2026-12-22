from pathlib import Path
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from backend.database import connection
from backend.database.connection import init_db
from backend.services import ai_router, gemini_client, openrouter_client, usage_monitor
from backend.services.ai_request_queue import (RequestAlreadyInProgress, begin_request,
                                               list_request_states,
                                               recover_interrupted_requests, store_unvalidated_response)
from backend.models.ai_request import AIRequest


@pytest.fixture(autouse=True)
def isolated_database(tmp_path, monkeypatch):
    previous = connection.engine.url.render_as_string(hide_password=False)
    connection.configure_database(f"sqlite:///{(tmp_path / 'router.db').as_posix()}")
    init_db()
    usage_monitor.reset_usage()
    ai_router._COOLDOWNS.clear()
    monkeypatch.setattr(ai_router.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(ai_router.random, "uniform", lambda *_args: 0.0)
    yield
    connection.configure_database(previous)


def _providers(*, groq=True, gemini=True, openrouter=True):
    return [
        {"provider": "groq", "configured": groq, "model": "test-groq"},
        {"provider": "gemini", "configured": gemini, "model": "test-gemini"},
        {"provider": "openrouter", "configured": openrouter, "model": "test-openrouter"},
    ]


def _response(text='{"metrics": []}', tokens=7):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text), finish_reason="stop")],
                           usage=SimpleNamespace(prompt_tokens=tokens-2, completion_tokens=2, total_tokens=tokens))


def test_groq_success_is_normalized_and_usage_is_recorded(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    monkeypatch.setattr(ai_router, "_call", lambda provider, client, request: (calls.append(provider), _response())[1])
    result = ai_router.complete(object(), "analysis", model="groq-model", messages=[{"role": "user", "content": "x"}], max_completion_tokens=5)
    assert result.choices[0].message.content == '{"metrics": []}'
    assert calls == ["groq"]
    usage = usage_monitor.get_provider_usage()["groq"]
    assert usage["requests"] == 1 and usage["successes"] == 1
    assert usage["total_tokens"] == 7


def test_groq_429_falls_back_to_gemini(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        if provider == "groq":
            raise gemini_client.ProviderHTTPError("groq", 429, {"retry-after": "0.02"}, "rate_limit")
        return _response()
    monkeypatch.setattr(ai_router, "_call", route)
    response = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "retry safely"}])
    assert calls == ["groq", "gemini"]
    assert response.provider == "gemini"
    assert ai_router._COOLDOWNS["groq"] > 0



def test_groq_404_model_not_found_falls_back_to_gemini(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []

    def route(provider, client, request):
        calls.append(provider)
        if provider == "groq":
            raise gemini_client.ProviderHTTPError("groq", 404, {}, "model_not_found")
        return _response()

    monkeypatch.setattr(ai_router, "_call", route)
    response = ai_router.complete(object(), "extraction",
                                  messages=[{"role": "user", "content": "extract metrics"}],
                                  batch_id="404-model-fallback")
    assert calls == ["groq", "gemini"]
    assert response.provider == "gemini"
    assert ai_router._COOLDOWNS["groq"] > 0
    usage = usage_monitor.get_provider_usage()
    assert usage["groq"]["failures"] == 1
    assert usage["gemini"]["successes"] == 1
    assert usage_monitor.get_usage()["successful_requests"] == 1

def test_429_from_groq_and_gemini_falls_back_to_openrouter(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        if provider in {"groq", "gemini"}:
            raise gemini_client.ProviderHTTPError(provider, 429, {}, "rate_limit")
        return _response()
    monkeypatch.setattr(ai_router, "_call", route)
    response = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "fallback"}])
    assert calls == ["groq", "gemini", "openrouter"]
    assert response.provider == "openrouter"


def test_invalid_groq_key_is_marked_and_skipped_in_favor_of_gemini(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        if provider == "groq":
            raise gemini_client.ProviderHTTPError("groq", 401, {}, "authentication")
        return _response()
    monkeypatch.setattr(ai_router, "_call", route)
    result = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "prompt"}])
    assert calls == ["groq", "gemini"]
    assert result.provider == "gemini"
    assert usage_monitor.get_provider_usage()["groq"]["status"] == "authentication_error"


def test_timeout_retries_once_then_falls_back(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        if provider == "groq":
            raise TimeoutError("timeout")
        return _response()
    monkeypatch.setattr(ai_router, "_call", route)
    ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "retry"}])
    assert calls == ["groq", "groq", "gemini"]
    assert usage_monitor.get_usage()["retry_count"] == 2
    provider_usage = usage_monitor.get_provider_usage()
    assert provider_usage["groq"]["retries"] == 1
    assert provider_usage["gemini"]["retries"] == 1


def test_all_unavailable_is_bounded_and_keeps_pending_queue_item(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        raise TimeoutError("private source must not be logged")
    monkeypatch.setattr(ai_router, "_call", route)
    with pytest.raises(ai_router.AIRoutingError, match="No configured provider"):
        ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "sensitive source text"}])
    assert calls == ["groq", "groq", "gemini", "gemini", "openrouter", "openrouter"]
    assert list_request_states()[0]["status"] == "pending"


def test_missing_api_keys_skips_every_provider_without_network(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", lambda: _providers(groq=False, gemini=False, openrouter=False))
    monkeypatch.setattr(ai_router, "_call", lambda *_args: pytest.fail("provider must be skipped"))
    with pytest.raises(ai_router.AIRoutingError, match="No AI provider API keys"):
        ai_router.complete(None, "extraction", messages=[{"role": "user", "content": "request"}], batch_id="batch")


@pytest.mark.parametrize("status", [400, 413])
def test_bad_request_and_oversize_are_not_sent_to_fallback(monkeypatch, status):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    def route(provider, client, request):
        calls.append(provider)
        raise gemini_client.ProviderHTTPError(provider, status, {}, "request_rejected")
    monkeypatch.setattr(ai_router, "_call", route)
    with pytest.raises(ai_router.AIRoutingError) as caught:
        ai_router.complete(object(), "extraction", messages=[{"role": "user", "content": "bad"}], batch_id=f"batch-{status}")
    assert calls == ["groq"]
    if status == 413:
        assert caught.value.status_code == 413
        from backend.agents.extraction_agent import _is_request_too_large
        assert _is_request_too_large(caught.value)


def test_completed_batch_response_is_reused_and_interrupted_response_recovers(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    monkeypatch.setattr(ai_router, "_call", lambda provider, client, request: (calls.append(provider), _response())[1])
    kwargs = {"messages": [{"role": "user", "content": "batch content"}], "batch_id": "doc:page-1"}
    response = ai_router.complete(object(), "extraction", **kwargs)
    ai_router.mark_request_result(response, success=True)
    replay = ai_router.complete(object(), "extraction", **kwargs)
    assert replay.choices[0].message.content == response.choices[0].message.content
    assert calls == ["groq"]

    request_id = "ab" * 32
    request = {"messages": [{"role": "user", "content": "resume me"}]}
    begin_request(request_id, "extraction", request, document_id="doc", batch_id="page-2")
    store_unvalidated_response(request_id, {"choices": [{"content": "resume", "finish_reason": "stop"}], "usage": None})
    with connection.SessionLocal() as db:
        row = db.get(AIRequest, request_id)
        row.updated_at = datetime.now(timezone.utc) - timedelta(hours=1)
        db.commit()
    assert recover_interrupted_requests() == 1
    cached, payload = begin_request(request_id, "extraction", request, document_id="doc", batch_id="page-2")
    assert cached and payload["choices"][0]["content"] == "resume"


def test_concurrent_duplicate_request_is_rejected_by_durable_queue():
    request_id = "cd" * 32
    begin_request(request_id, "extraction", {"messages": []}, batch_id="same")
    with pytest.raises(RequestAlreadyInProgress):
        begin_request(request_id, "extraction", {"messages": []}, batch_id="same")


def test_gemini_client_normalizes_json_mode_usage_and_rate_headers(monkeypatch):
    class FakeResponse:
        status_code = 200
        headers = {"x-ratelimit-remaining-requests": "9"}
        def json(self):
            return {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": '{"ok":true}'}]}}],
                    "usageMetadata": {"promptTokenCount": 4, "candidatesTokenCount": 2, "totalTokenCount": 6}}
    captured = {}
    monkeypatch.setattr(gemini_client.httpx, "post", lambda url, **kwargs: (captured.update(url=url, **kwargs), FakeResponse())[1])
    response = gemini_client.complete("dummy", "model", {"messages": [{"role": "system", "content": "json"},
                                                                        {"role": "user", "content": "prompt"}],
                                                           "response_format": {"type": "json_object"},
                                                           "max_completion_tokens": 20})
    assert response.choices[0].message.content == '{"ok":true}'
    assert response.usage.total_tokens == 6
    assert captured["json"]["generationConfig"]["responseMimeType"] == "application/json"
    assert captured["headers"]["x-goog-api-key"] == "dummy"


def test_unknown_provider_usage_is_not_reported_as_actual_zero_tokens(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    monkeypatch.setattr(ai_router, "_call", lambda *_args: SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="ok"), finish_reason="stop")],
        usage=None, response_headers={"x-ratelimit-remaining-requests": "4"}))
    ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "prompt"}])
    usage = usage_monitor.get_provider_usage()["groq"]
    assert usage["total_tokens"] == 0
    assert usage["usage_reports"] == 0
    assert usage["remaining_requests"] == "4"
    assert usage["remaining_tokens"] is None


def test_openrouter_client_normalizes_response_without_logging_key(monkeypatch):
    class FakeResponse:
        status_code = 200
        headers = {"x-ratelimit-remaining": "3"}
        def json(self):
            return {"choices": [{"message": {"content": "done"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5}}
    captured = {}
    monkeypatch.setattr(openrouter_client.httpx, "post", lambda url, **kwargs: (captured.update(url=url, **kwargs), FakeResponse())[1])
    response = openrouter_client.complete("dummy", "model", {"messages": [{"role": "user", "content": "x"}],
                                                               "max_completion_tokens": 10})
    assert response.choices[0].message.content == "done"
    assert response.usage.total_tokens == 5
    assert captured["headers"]["Authorization"] == "Bearer dummy"


def test_provider_reported_zero_quota_with_reset_is_skipped_on_next_request(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []

    def route(provider, client, request):
        calls.append(provider)
        if len(calls) == 1:
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="ok"), finish_reason="stop")],
                usage=None,
                response_headers={
                    "x-ratelimit-remaining-requests": "0",
                    "x-ratelimit-reset-requests": "30s",
                },
            )
        return _response()

    monkeypatch.setattr(ai_router, "_call", route)
    first = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "first"}])
    assert first.provider == "groq"
    # A distinct request is used so idempotent caching does not mask routing.
    second = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "second"}])
    assert second.provider == "gemini"
    assert calls == ["groq", "gemini"]


def test_busy_primary_provider_sends_new_task_to_next_provider(monkeypatch):
    monkeypatch.setattr(ai_router, "provider_configuration", _providers)
    calls = []
    acquired = ai_router._PROVIDER_SLOTS["groq"].acquire(blocking=False)
    assert acquired
    try:
        monkeypatch.setattr(ai_router, "_call", lambda provider, client, request: (calls.append(provider), _response())[1])
        response = ai_router.complete(object(), "analysis", messages=[{"role": "user", "content": "parallel task"}])
        assert response.provider == "gemini"
        assert calls == ["gemini"]
    finally:
        ai_router._PROVIDER_SLOTS["groq"].release()
