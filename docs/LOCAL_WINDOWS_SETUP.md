# Local Windows Setup Guide — MarketPulse

## Prerequisites
- **Node.js 20+** and `npm`
- **Python 3.11+**
- **PostgreSQL 16+ with `pgvector`** *(optional — leave `SQL_*` blank in `.env` to run in in-memory mode until installed)*
- Optional: **Tesseract OCR** (for scanned PDFs)

## 1. Configure Environment
```bat
copy .env.example .env
```
Edit `.env` and add your server-side cloud AI provider key(s): `GEMINI_API_KEY`, `GROQ_API_KEY`, and/or `OPENROUTER_API_KEY`. You can set `AI_PROVIDER_ORDER` (e.g., `groq,gemini,openrouter`) to pick the preferred order. No Ollama installation is required. When PostgreSQL is installed later, fill in `SQL_HOST`, `SQL_PORT`, `SQL_DB_NAME`, `SQL_USER`, and `SQL_PASSWORD`.

## 2. Start Local PostgreSQL + pgvector
Option A — Docker Compose (recommended):
```bat
docker compose up -d
```
Option B — Local PostgreSQL installation:
Create database `marketpulse`, enable `pgvector`, then run:
```bat
init_db.bat
```

## 3. Install Python Backend Dependencies
```bat
cd python_backend
python -m venv .venv
.venv\Scripts\activate
pip install --upgrade pip
pip install -r requirements.txt
pytest tests\test_core.py
cd ..
```

Optional heavy packages (install only if needed for your laptop hardware):
```bat
pip install pytesseract Pillow sentence-transformers
```

## 4. Install Frontend / Node Dependencies
```bat
npm install
```

## 5. Run MarketPulse Locally
Double-click `start_marketpulse.bat` or run:
```bat
start_marketpulse.bat
```
Endpoints:
- Web Dashboard: `http://localhost:3000`
- Python FastAPI Backend Docs: `http://127.0.0.1:8000/docs`
- Health Check: `http://127.0.0.1:8000/api/health`

## Backup & Rollback Before Schema Changes
```bat
pg_dump -h localhost -U postgres -d marketpulse -F c -f marketpulse_backup.dump
psql -h localhost -U postgres -d marketpulse -f migrations\001_rollback.sql
```
