MARKETPULSE - AI ROUTING UPDATE
================================

WHAT CHANGED
------------
1. The global lock that serialized every AI provider request was removed.
2. Each provider now has its own concurrency limit and requests are routed in
   priority order: Groq -> Gemini -> OpenRouter.
3. If a provider is already busy, new work can use the next available provider.
4. If a provider returns HTTP 429, it enters cooldown; pending work is routed
   to the next provider. Requests already in progress are not cancelled.
5. Extraction batches now run concurrently. Results are merged in original
   batch order, and each batch keeps its own review-metric collection.
6. If all providers are unavailable, the request remains recorded as pending
   by the existing SQLite-backed request queue.
7. The default Gemini model was updated from gemini-2.5-flash to
   gemini-3.5-flash-lite. gemini-2.5-flash was shut down on December 1, 2026.

CONFIGURATION
-------------
The following settings can be placed in your existing project-root .env file.
Do not replace or delete your existing API keys or other settings.

GEMINI_MODEL=gemini-3.5-flash-lite
MARKETPULSE_EXTRACTION_WORKERS=5
GROQ_MAX_CONCURRENT_REQUESTS=1
GEMINI_MAX_CONCURRENT_REQUESTS=2
OPENROUTER_MAX_CONCURRENT_REQUESTS=2

Concurrency values are capped at 8 by the application. The extraction worker
count is capped at 6. Adjust only if your provider quotas support it.

IMPORTANT .ENV STEP
-------------------
If your existing .env explicitly contains GEMINI_MODEL=gemini-2.5-flash,
change only that value to gemini-3.5-flash-lite. The new code default does not
override an explicit value in .env.

INSTALLATION
------------
1. Stop the running backend with Ctrl+C in its PowerShell window.
2. Back up the current backend folder before replacing it.
3. Extract MarketPulse_backend_dynamic_routing_update.zip into the project
   root folder (the folder that contains backend, frontend and database).
   The archive contains a backend/ folder and will update backend source files.
4. Keep your existing project-root .env file. Do not overwrite it.
5. Update GEMINI_MODEL in .env as described above, if it is explicitly set.
6. Restart the backend using your normal Uvicorn command.
7. Check /api/health and then test with a small PDF before a large annual report.

VALIDATION
----------
Python compilation succeeded.
156 backend tests passed. Four frontend-dependent test modules were not run
because the uploaded ZIP contained backend source only, not the frontend.
77 focused router/extraction/Groq tests passed.

The live API credentials were not used during testing. Please verify the
Gemini and OpenRouter connections with a small test request after installation.
