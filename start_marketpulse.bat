@echo off
setlocal enabledelayedexpansion

echo ========================================================
echo  MarketPulse - Local Windows Startup
echo ========================================================

if not exist ".env" (
  echo [ERROR] .env file is missing. Copy .env.example to .env and fill in your settings.
  exit /b 1
)

for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if not "%%A"=="" if not "%%A:~0,1%"=="#" set "%%A=%%B"
)

if "%SQL_HOST%"=="" set SQL_HOST=localhost
if "%SQL_PORT%"=="" set SQL_PORT=5432
if "%SQL_DB_NAME%"=="" set SQL_DB_NAME=marketpulse
if "%SQL_USER%"=="" set SQL_USER=postgres
if "%PYTHON_BACKEND_PORT%"=="" set PYTHON_BACKEND_PORT=8000

echo [1/4] Checking PostgreSQL availability (optional)...
if "%SQL_PASSWORD%"=="" (
  echo [INFO] SQL_PASSWORD not set in .env — running in in-memory fallback mode until PostgreSQL is configured.
) else (
  where psql >nul 2>nul
  if errorlevel 1 (
    echo [WARN] psql not found in PATH — running in in-memory fallback mode until PostgreSQL is installed.
  ) else (
    set "PGPASSWORD=%SQL_PASSWORD%"
    psql -h "%SQL_HOST%" -p "%SQL_PORT%" -U "%SQL_USER%" -d "%SQL_DB_NAME%" -c "SELECT 1;" >nul 2>nul
    if errorlevel 1 (
      echo [WARN] PostgreSQL unreachable on %SQL_HOST%:%SQL_PORT%/%SQL_DB_NAME% — running in in-memory fallback mode.
    ) else (
      echo [OK] PostgreSQL reachable.
    )
  )
)

echo [2/4] Checking Python virtual environment...
if not exist "python_backend\.venv\Scripts\python.exe" (
  echo [ERROR] Python virtualenv missing at python_backend\.venv.
  echo Create it with: cd python_backend ^&^& python -m venv .venv ^&^& .venv\Scripts\pip install -r requirements.txt
  exit /b 1
)

echo [3/4] Checking Node.js dependencies...
if not exist "node_modules" (
  echo [ERROR] node_modules not found. Run: npm install
  exit /b 1
)

if not exist "data\uploads" mkdir "data\uploads"

echo [4/4] Starting FastAPI backend (port %PYTHON_BACKEND_PORT%) and React/Express app (port 3000)...
start "MarketPulse FastAPI Backend" cmd /k "cd python_backend && .venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port %PYTHON_BACKEND_PORT% --reload"
start "MarketPulse Web App" cmd /k "npm run dev"

echo [OK] Both servers launching in separate windows.
echo   - FastAPI docs: http://127.0.0.1:%PYTHON_BACKEND_PORT%/docs
echo   - MarketPulse UI: http://localhost:3000
endlocal
