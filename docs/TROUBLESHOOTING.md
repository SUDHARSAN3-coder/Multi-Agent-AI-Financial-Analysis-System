# Troubleshooting Guide — MarketPulse Local Execution

| Symptom | Cause | Fix |
|---|---|---|
| `psql command not found` | PostgreSQL `bin/` not in Windows `PATH` | Add `C:\Program Files\PostgreSQL\16\bin` to System `PATH` or use `docker compose up -d`. |
| `extension "vector" is not available` | Local PostgreSQL lacks `pgvector` | Use `docker compose up -d` (uses `pgvector/pgvector:pg16` pre-installed) or install `pgvector` for Windows. |
| `Python virtualenv missing` | `python_backend\.venv` not created yet | Run `cd python_backend && python -m venv .venv && .venv\Scripts\pip install -r requirements.txt`. |
| `No LLM provider configured` | No cloud AI key set in `.env` | Set `GROQ_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY` in `.env` (Ollama is not required). |
| Scanned PDF returns empty text | Tesseract binary missing or `OCR_ENABLED=false` | Install Tesseract OCR for Windows, install `pytesseract Pillow`, and set `OCR_ENABLED=true`. |
| `Unexpected token '<', "<!doctype "...` | Server restart / proxy returned HTML instead of JSON | Wait for server startup to complete and refresh; all `/api/*` errors now return JSON. |
| Ambiguous comma numbers flagged `NEEDS_REVIEW` | Single comma like `125,75` could be European decimal or typo | Expected safety behavior — review raw value text against the cited source PDF page before approving. |
