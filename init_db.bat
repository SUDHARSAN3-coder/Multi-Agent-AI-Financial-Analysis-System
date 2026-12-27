@echo off
setlocal enabledelayedexpansion

echo ========================================================
echo  MarketPulse - PostgreSQL Database Initialization
echo ========================================================

if not exist ".env" (
  echo [ERROR] .env file not found. Copy .env.example to .env and configure SQL_* values.
  exit /b 1
)

for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if not "%%A"=="" if not "%%A:~0,1%"=="#" set "%%A=%%B"
)

if "%SQL_HOST%"=="" set SQL_HOST=localhost
if "%SQL_PORT%"=="" set SQL_PORT=5432
if "%SQL_DB_NAME%"=="" set SQL_DB_NAME=marketpulse
if "%SQL_USER%"=="" set SQL_USER=postgres

where psql >nul 2>nul
if errorlevel 1 (
  echo [ERROR] psql command not found. Install PostgreSQL or add its bin folder to PATH.
  exit /b 1
)

echo Checking PostgreSQL connection on %SQL_HOST%:%SQL_PORT%...
set "PGPASSWORD=%SQL_PASSWORD%"
psql -h "%SQL_HOST%" -p "%SQL_PORT%" -U "%SQL_USER%" -d "%SQL_DB_NAME%" -c "SELECT 1;" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Could not connect to PostgreSQL database "%SQL_DB_NAME%" as "%SQL_USER%".
  echo Ensure PostgreSQL is running and credentials in .env are correct.
  exit /b 1
)

echo Applying migrations\001_canonical_financial_schema.sql ...
psql -v ON_ERROR_STOP=1 -h "%SQL_HOST%" -p "%SQL_PORT%" -U "%SQL_USER%" -d "%SQL_DB_NAME%" -f "migrations\001_canonical_financial_schema.sql"
if errorlevel 1 (
  echo [ERROR] Migration failed. Check the error output above.
  exit /b 1
)

echo [OK] Database schema initialized successfully.
endlocal
