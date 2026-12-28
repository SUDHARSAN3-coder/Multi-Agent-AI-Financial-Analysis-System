# MarketPulse handoff notes

This archive contains the existing MarketPulse project source with targeted fixes.

## Changes made in this pass
- AI router: when a provider response explicitly reports zero remaining requests or tokens and supplies a parseable reset interval, that provider is temporarily skipped until the reported reset. Missing quota values remain unknown; no quota is fabricated.
- Comparison identity: a reviewer-confirmed correction to a company name detected from document metadata is now accepted as a user attestation, instead of being rejected because it differs from the metadata value.
- Added regression tests for both behaviors.

## Verification performed
- Full backend test suite: 172 passed.
- Tests ran offline with provider calls mocked; a local import stub was used because the verification runtime does not have the Groq SDK installed. No live Groq, Gemini, or OpenRouter calls were made.
- Python compilation: passed.
- Frontend JavaScript syntax: 8 JavaScript files and 3 inline script blocks passed Node syntax checks.
- Browser end-to-end testing and real annual-report provider extraction were not performed.

## Local setup
- This archive intentionally excludes `backend/venv`, Python caches, and the populated `.env`.
- Preserve your existing local `.env` file. Do not replace it with `.env.example`.
- `.env.example` lists the provider configuration variables without secrets.
- The existing SQLite database and uploaded source report from the supplied archive are included unchanged.

## Follow-up fixes from live logs (10 Dec 2026)
- Updated the default Groq model from retired `llama-3.3-70b-versatile` to `openai/gpt-oss-120b` in settings, legacy Groq service, extraction defaults, and `.env.example`.
- Router now treats HTTP 404 as provider/model/endpoint unavailable, applies a five-minute process-local cooldown, and proceeds to Gemini then OpenRouter. HTTP 400 and 413 still stop without fallback (Python backend note).
- In the active Node router (`server/aiRouter.js`), HTTP 404 (`model_not_found`) and HTTP 401/403 (`permanent_auth`) apply a five-minute minimum process-local cooldown and fall back to the next configured provider; HTTP 429 (`rate_limited`) applies `AI_ROUTER_429_COOLDOWN_SECONDS` (default 30s) and falls back; HTTP 400/422 (`invalid_request`) stop retries on that provider and fall back if another provider is available; HTTP 408 (`timeout`), HTTP 500–599 (`transient_server`), network, and empty-response errors retry up to `AI_PROVIDER_MAX_RETRIES` with bounded exponential backoff before falling back. Default Node order is `gemini,groq,openrouter` (overridable via `AI_PROVIDER_ORDER` or `PREFERRED_AI_PROVIDER`); default models are `gemini-helium`, `openai/gpt-oss-120b`, `meta-llama/llama-3.3-70b-instruct`, and embedding model `gemini-embedding-2`. Default Python order remains `groq,gemini,openrouter`.
- Year-over-year exclusions now retain their reporting scope, and the dashboard renders missing/incomparable metric details instead of losing scope context.
- Added a regression test for Groq 404 → Gemini fallback.
- Validation: 173 backend tests passed using a minimal Groq SDK import stub because the execution environment did not have the Groq package and network installation was unavailable; Python compilation passed; all 8 frontend JS files and 3 inline scripts passed Node syntax checks. No live provider API requests were made.


## Annual Comparison page update
- The active entry page is `frontend/index.html`.
- Navigation now labels the comparison page **Annual Comparison**.
- Annual Comparison reads the latest persisted backend execution and calls the deterministic `/api/comparison/year-over-year/{execution_id}` endpoint.
- It renders paired bar charts, a result table, comparison summary, and excluded/incomparable metric explanations from validated extraction results only.
- Each chart is scaled independently per metric; the page does not combine unlike currencies or units.
- The AI Agents page continues to show the same Comparison Agent year-over-year result from the same execution.
- No sample annual financial values were added.
- The older `frontend/marketpulse-dashboard.html` is retained as a legacy visual prototype; use `frontend/index.html` for the working backend-connected application.

## Run locally
Backend (from project root, in a Python environment with `backend/requirements.txt` installed):
```powershell
python -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000
```
Frontend (second terminal, from `frontend`):
```powershell
python -m http.server 5500 --bind 127.0.0.1
```
Open `http://127.0.0.1:5500/index.html`.


## MarketPulse functional audit and follow-up fixes (13 Dec 2026)

### Findings addressed
- The active page had two upload handlers: an inline file-input listener and a second document-level integration listener. The integration listener now runs in capture phase and stops propagation, so a single file selection is handled once rather than starting competing uploads.
- Upload work is owned by the long-lived page integration, not by the page/modal DOM. A persistent upload status HUD remains visible while navigating within the single-page application. A before-unload warning helps prevent accidental tab refresh/close while a request is running. The browser tab must remain open; this is not a resumable server-side background job.
- The Reports page now embeds the generated complete PDF using an inline preview response and retains the PDF/JSON/CSV download actions for the selected saved execution.
- Added MarketPulse ChartBot. Before upload it answers website/how-to questions only. After upload it sends questions to `/api/ai/chat` with the selected execution ID; the backend loads that exact persisted execution and supplies validated metrics, calculations, agent statuses, findings and report metadata to the configured Groq → Gemini → OpenRouter route. The endpoint refuses unknown execution IDs and does not substitute a different document.
- Replaced placeholder Research Agent and Report Agent cards with actual Validation Agent, Sequential Orchestrator and deterministic Evaluation Agent views. The Comparison Agent remains separate and is backed by the existing year-over-year comparison result. No unsupported agent is labelled as completed.

### Verification
- Backend suite: 177 passed.
- Python compilation passed.
- Node syntax checks passed for the updated frontend integration and inline application script.
- Tests include ChartBot website-help mode, execution-scoped answer mode, unknown execution rejection, and inline PDF preview headers.
- Live provider API calls and full browser end-to-end testing were not run in this environment. Provider credentials are not included or changed.


## AI Research Chatbot
See `docs/AI_RESEARCH_CHATBOT.md`. The chatbot uses ChromaDB retrieval plus stored validated financial analysis and the existing Groq → Gemini → OpenRouter API router. Chat history is stored per execution on the backend.
