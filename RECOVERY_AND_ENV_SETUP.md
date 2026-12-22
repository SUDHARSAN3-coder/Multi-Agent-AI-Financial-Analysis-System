# MarketPulse recovery package

This package is based on the uploaded previous snapshot `MarketPulse1(1).zip`.
It is a source/reference package, not a byte-for-byte merge with the newer local
working folder because that newer folder was not uploaded.

## Restore the missing database package into the current project

From the current project root (`C:\Users\ELCOT\MarketPulse\MarketPulse`),
copy this package's `backend\database\` folder into the current `backend\`
folder. Do not replace the rest of the current backend or frontend with this
older snapshot.

The restored package contains:
- `backend/database/__init__.py`
- `backend/database/base.py`
- `backend/database/connection.py`

These implement the SQLAlchemy declarative Base, engine/session factory,
`configure_database`, `init_db`, and FastAPI `get_db` dependency expected by
the imports found in the current project listing.

## Environment setup

- The populated `.env` and `.env.backup` files were deliberately excluded.
- `.env.example` is sanitized: API key values are placeholders, not credentials.
- Keep the current local `.env` in place. Do not overwrite it with this example.
- If creating a new environment, copy `.env.example` to `.env`, then fill in
  `GROQ_API_KEY`, `GEMINI_API_KEY`, and `OPENROUTER_API_KEY` locally.
- The template also includes model names, provider timeout/cooldown settings.
- Do not commit or share a populated `.env`.

## Dependencies and launch

From the project root, activate the existing virtual environment and install:
`pip install -r backend/requirements.txt`

Start the backend:
`python -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000`

Run tests:
`pytest backend/tests -v`

Frontend serving instructions are in `PHASE2_INSTALL_AND_RUN.txt` and
`README_COMPLETED_CHANGES.md`.

## Features documented in this snapshot

The previous snapshot's handoff notes document:
- Groq -> Gemini -> OpenRouter provider routing and provider cooldown/fallback.
- Adaptive retry/splitting for truncated extraction JSON and oversized requests.
- Five-agent extraction/validation/red-flag/comparison/evaluation workflow with
  sequential orchestration.
- Persisted execution/session/document metadata using SQLite.
- Annual Comparison page backed by validated persisted extraction results.
- ChartBot website-help and execution-scoped answer modes.
- Persistent upload status UI, inline PDF preview, and report exports.
- Regression tests and verification notes in the included handoff documents.

These are claims recorded in the previous snapshot's own handoff documents;
run the tests in the current working tree to verify compatibility after restore.

## Important credential warning

The uploaded archive contained populated API credentials inside `.env`,
`.env.backup`, and even `.env.example`. Those values are not included here.
Treat credentials previously present in that archive as exposed and rotate
them with their respective providers before using the project again.
