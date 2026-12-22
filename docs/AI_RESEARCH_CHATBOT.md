# MarketPulse AI Research Chatbot

## What it does
- Lists analysed document executions from `GET /api/documents/history`.
- Lets the user select one analysed document.
- Retrieves up to six matching passages from the versioned ChromaDB collection using the configured `all-MiniLM-L6-v2` embedding function.
- Supplies retrieved passages plus saved validated metrics, calculations, red flags and validation results to the Research agent.
- Calls the existing `backend.services.ai_router.complete()` provider router. It therefore uses the backend API keys configured for Groq, Gemini and OpenRouter, in the router's configured fallback order.
- Stores up to 40 messages per execution in `data/chat_history.json`.
- Keeps each document's chat history separate and supports clearing it.

## API
- `POST /api/research/chat` — `{ "execution_id": "...", "question": "..." }`
- `GET /api/research/chat/history/{execution_id}`
- `DELETE /api/research/chat/history/{execution_id}`
- `POST /api/research/ask` remains available for backward compatibility.

## API keys
Set provider keys only in the backend `.env` file. The chatbot does not accept or expose API keys in browser requests. Configure `GROQ_API_KEY`, `GEMINI_API_KEY`, and/or `OPENROUTER_API_KEY` as described in `API_KEY_CONFIGURATION.md`.

## Start
1. Install backend requirements in the virtual environment.
2. Configure at least one supported provider API key in `backend/.env` (or the location expected by your existing backend configuration).
3. Start FastAPI using the project's normal run instructions.
4. Open `frontend/index.html` through the project's existing local frontend server.
5. Upload and analyse a report in Research Workspace, then open **AI Research Chat** and select that report.

## Notes and limitations
- Chat history is stored locally on the backend filesystem. For multi-user production hosting, replace this JSON store with user-authenticated database records.
- The RAG service must have indexed the selected execution ID. If retrieval fails or returns no matches, the assistant can still use saved validated analysis, but the response metadata reports that retrieved passages were unavailable or empty.
- Citation metadata returned by the API lists retrieved source passages. The model is instructed to cite passage IDs; always verify the cited passages before relying on a material financial claim.
- Provider latency and availability depend on the selected provider, network and request size. Fallback may increase response time.
- No frontend API key fields are added; secrets remain backend-only.
