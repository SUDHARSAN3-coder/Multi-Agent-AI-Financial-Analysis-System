# MarketPulse extraction stability patch

## Changes

- Reduced extraction fragment size from 8,000 to 3,000 characters and batch size from 8,000 to 4,000 characters. This lowers the input-token share of each request and leaves more of the configured token budget available for structured JSON output.
- Added a hard adaptive split-depth limit (2). A repeatedly truncated/oversized request can therefore fan out to at most seven extraction calls per original batch, rather than recursively expanding without a practical bound.
- Added a minimum fragment size (512 characters). Fragments at or below this size are marked failed instead of being split into tiny, low-context requests.
- Preserved source-evidence checks and reporting-period validation. The patch does not accept ambiguous metrics or invent missing values.
- Corrected the upload HUD wording: processing continues in the current browser tab while navigating within the SPA; it is not a durable server-side background job. The tab must remain open and must not be refreshed during processing.
- The upload HUD now displays up to the first two failure details instead of only a count.
- Replaced leaked API key values in `.env.example` with placeholders and added a `.gitignore` for local secrets, virtual environments, uploads, and databases.

## Validation

- Full backend test suite: 180 passed.
- Python compilation: passed.
- Frontend `website_audit.js` syntax check: passed.
- Supplied Infosys Integrated Annual Report 2024-25 PDF: 369 pages parsed; 81 financial candidate sections identified; 81 residual sections sent to AI extraction; 15 bounded batches created.

Tests were run with a temporary Groq SDK stub. They validate local logic and regression behavior but do not make live API calls. A real Groq/Gemini/OpenRouter end-to-end run is still required on the user's machine.

## Important limitations

- Upload processing remains a synchronous HTTP request handled in a threadpool. The frontend task survives in-app navigation, but it is not a durable background job. Refreshing/closing the tab, restarting the backend, or losing the request can interrupt the workflow.
- The split-depth limit intentionally reports a failed section when a very small chunk is still truncated. This avoids excessive calls and makes the failure visible rather than silently retrying indefinitely.
- Local databases and uploaded documents are intentionally not included in this ZIP. Keep and back up the existing local `database/` and `backend/uploads/` folders before installing the patch.
