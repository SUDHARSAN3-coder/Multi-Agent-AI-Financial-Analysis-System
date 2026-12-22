# MarketPulse Master Project — Source Audit and Integration Notes

## Source selection

This master tree uses `MarketPulse.zip` as the primary backend source because it contains the broadest coherent backend implementation among the uploaded project archives. The newer `MarketPulse_Frontend_Updated.zip` frontend was overlaid as the approved UI baseline. The other archives were treated as historical patches/reference implementations, not merged wholesale.

The archive intentionally excludes `.env` files, virtual environments, Python bytecode, caches, local databases, uploaded documents and generated vector-store data. Copy your own API credentials into `.env` locally; never share that file.

## Current backend architecture found

- `backend/agents/document_intelligence.py`: PDF/XLSX/CSV document reading and page/sheet source sections.
- `backend/agents/extraction_agent.py`: structured financial metric extraction, period/unit handling and deterministic calculations.
- `backend/agents/validation_agent.py`: deterministic checks of metric values, periods, currency, units and source evidence.
- `backend/agents/evaluation_agent.py`: quality/evidence evaluation of analysis output.
- `backend/agents/red_flag_agent.py`: evidence-linked risk and auditor-related findings.
- `backend/agents/comparison_agent.py`: metric normalization, scope matching, annual/company comparison and trend insights.
- `backend/agents/orchestrator.py`: sequential extraction, validation, evaluation and risk workflow.
- `backend/services/ai_router.py`: provider routing, retry/quota handling and safe diagnostics.
- `backend/services/rag_service.py`: document indexing and retrieval.
- `backend/api/routes/`: health, sessions, documents, AI and comparison APIs.
- `backend/tests/`: existing backend regression tests.

## Frontend integration changes in this master

- Uses the latest supplied updated frontend files and retains the existing HTML/CSS/JavaScript approach.
- Navigation contains Overview, Research Workspace, Financial Analysis, Financial Health, Risk Intelligence, Company Comparison, Reports and Settings.
- Removed the AI Agents page renderer and its page-specific handlers; agents remain backend services, not a user-facing navigation page.
- Overview's extracted-metric count now sums metrics from saved validated/extracted executions rather than displaying a placeholder.
- Company Comparison retains the two-company annual-report upload design and now accepts multiple PDF reports per company, matching the visible “multiple years supported” instruction.
- Company Comparison uploads each selected report to `/api/documents/upload`, then uses the backend comparison document/result endpoints for selection and comparison.

## Important findings / follow-up work

1. The project contains several historical generations with different package layouts (`backend/agents` versus `backend/app/agents`). Do not copy files between these layouts without adapting imports and API contracts.
2. The compact milestone agents are simplified implementations. The fuller `backend/agents` implementations were retained as the main agent code.
3. The frontend and backend use a fixed local API origin (`http://127.0.0.1:8000`) in several calls. Before deployment, centralize this as a configurable API base URL.
4. The Company Comparison upload flow requires the backend to finish processing each report and return validated metrics. A file that fails extraction/validation must be reviewed rather than silently included.
5. OCR for image-only/scanned PDFs, provider credentials, model availability, CORS, ChromaDB storage path and report export should be tested on the target Windows machine.
6. Existing local databases and vector stores were excluded from this source ZIP. The backend will initialize fresh storage; prior user data is not included.
7. No claim is made that all end-to-end tests pass. The test suite could not be collected in this environment because the `groq` Python package is not installed. Python source compilation and frontend inline JavaScript syntax checks passed.

## Validation performed for this package

- Python `compileall` over the backend source: passed.
- Node.js syntax check of the updated frontend's inline JavaScript: passed.
- API route inventory checked against frontend API calls for document upload, comparison documents/results, latest document results and usage.
- Full pytest run: blocked during collection by missing dependency `groq`; install `backend/requirements.txt` in the project's virtual environment and rerun before treating the application as verified.
