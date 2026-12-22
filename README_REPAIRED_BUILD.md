# MarketPulse — repaired project build

This project was assembled from the supplied `MarketPulse_recovered_source` archive,
then overlaid with the supplied `MarketPulse_Extraction_Fix` archive.

## Included
- Complete backend and frontend source from the supplied archives.
- `backend/main.py` (FastAPI application entry point).
- Existing SQLite database files from the recovered-source archive.
- Existing uploaded PDF files from the recovered-source archive.
- Existing tests, requirements, environment example, and recovery notes.
- Extraction stability patch and its regression test.

## Repairs included
- Smaller extraction fragments and batches to reduce oversized/truncated responses.
- Adaptive extraction split-depth limit (2) and minimum fragment size (512 characters),
  preventing unbounded recursive splitting.
- Explicitly report failed leaves rather than continuing to split indefinitely.
- More accurate upload-status messaging and clearer failure details in the frontend.
- `.env.example` contains placeholders only; `.env` secrets are not included.
- `.gitignore` protects local secrets, virtual environments, uploads, and database files
  from accidental Git commits.

## Validation performed for this build
- Backend tests: **180 passed**.
- Python bytecode compilation: passed.
- Frontend JavaScript syntax checks: 8 files passed.
- The backend tests were run offline with a temporary Groq SDK import stub; they did not
  make live Groq, Gemini, or OpenRouter API calls.
- Live provider extraction and browser-level end-to-end testing still need to be run
  on the target Windows machine with the user's own API credentials.

## Windows setup

Open PowerShell in the extracted `MarketPulse` folder:

```powershell
python --version
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r .\backend\requirements.txt
```

Create `.env` from `.env.example` only if you do not already have a working `.env`:

```powershell
Copy-Item .env.example .env
notepad .env
```

Enter your own provider API keys in `.env`. Never share that file.

Start the backend in PowerShell window 1, from the project root:

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000
```

Start the frontend in PowerShell window 2:

```powershell
Set-Location .\frontend
python -m http.server 5500 --bind 127.0.0.1
```

Open:
- Frontend: http://127.0.0.1:5500/index.html
- Backend health: http://127.0.0.1:8000/api/health
- API documentation: http://127.0.0.1:8000/docs

## Important data-preservation notes
- This ZIP includes the recovered database and upload files. Before extracting over any
  existing MarketPulse folder, back up that folder first; extracting may overwrite files.
- If you already have a populated `.env`, keep it and do not replace it with `.env.example`.
- Do not delete the database or upload folders when troubleshooting.

## Known limitations / interpretation of earlier 404 logs
- `/api/documents/latest/results` is a valid route, but it intentionally returns HTTP 404
  when there is no saved document execution yet. That response is not a missing route.
- The active `frontend/index.html` uses the non-PDF year-over-year JSON route. The older
  `/api/comparison/year-over-year/{id}.pdf` URL seen in an earlier log is not a route in
  this build; the active page should not call that legacy URL.
- Upload analysis is still tied to the active browser request. Keep the browser tab open
  and do not refresh it until processing finishes. This is not a durable background job.
