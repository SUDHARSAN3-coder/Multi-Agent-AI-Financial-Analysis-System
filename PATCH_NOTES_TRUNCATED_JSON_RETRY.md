# MarketPulse patch: truncated extraction response retry

## Change

`backend/agents/extraction_agent.py` now treats `ResponseDiagnosticError` with
`safe_diagnostic == "truncated_json"` as a recoverable adaptive-splitting condition,
alongside oversized HTTP 413 requests. The existing recursive split strategy is
preserved. Other extraction errors remain failures and are not retried by this path.

A warning is logged when a truncated response triggers splitting. No raw report text
or provider response content is added to the log.

## Regression coverage

`backend/tests/test_extraction_agent.py` includes two regression tests:

- A multi-fragment batch is split after a truncated response and both smaller requests
  succeed.
- A single large fragment is split into smaller text fragments after a truncated
  response and both smaller requests succeed.

## Verification performed in this build environment

- Full backend test suite: 179 passed.
- Python bytecode compilation: passed.
- JavaScript syntax checks for frontend `.js` files: passed.
- Inline JavaScript syntax checks in frontend HTML files: passed.

Tests use a temporary Groq SDK stub because the live Groq SDK/provider is unavailable
in this build environment. The tests do not make live provider calls. Browser-level
end-to-end testing with real API credentials and real annual reports remains necessary.
