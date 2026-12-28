-- ============================================================================
-- MarketPulse Canonical Database Reconciliation Migration (002)
-- Additive, non-destructive, idempotent PostgreSQL + pgvector migration.
--
-- Purpose:
--   1. Reconciles the Node.js/Drizzle core schema (16 tables) with the Python
--      canonical schema introduced in 001_canonical_financial_schema.sql.
--   2. Adds versioned migration tracking (schema_migrations).
--   3. Adds nullable integer user_id ownership references to legacy 001 tables
--      so existing un-scoped rows remain intact while new writes are strictly
--      tenant-scoped to users(id).
--   4. Persists Stage 6 provenance columns and a generated tsvector GIN index
--      on document_chunks so evidence metadata survives process restarts.
--   5. Adds normalized disagreement_reviews table for analyst review audit trails.
--
-- Safety notes:
--   - Does NOT drop tables, drop columns, truncate data, or rewrite 001 history.
--   - Does NOT silently change vector dimensions or create fixed-dim vector
--     indexes that could break mixed-model deployments.
--   - Run inside a transaction on staging with a verified pg_dump backup first.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 0. Versioned migration registry
CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Core Identity & Multi-Tenant Ownership
CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    display_name TEXT,
    photo_url TEXT,
    role TEXT NOT NULL DEFAULT 'analyst',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS companies (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    sector TEXT,
    default_currency TEXT,
    metadata_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS companies_user_normalized_name_idx
    ON companies(user_id, normalized_name);

-- 2. Workspaces, Executions & Uploaded Documents
CREATE TABLE IF NOT EXISTS research_sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS research_sessions_user_updated_idx
    ON research_sessions(user_id, updated_at);

CREATE TABLE IF NOT EXISTS analysis_executions (
    execution_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
    session_id TEXT REFERENCES research_sessions(id) ON DELETE SET NULL,
    filename TEXT NOT NULL,
    content_hash TEXT,
    file_type TEXT,
    character_count INTEGER,
    status TEXT NOT NULL DEFAULT 'partial',
    orchestration_status TEXT NOT NULL DEFAULT 'partial',
    extraction_status TEXT,
    validation_status TEXT,
    financial_analysis_status TEXT,
    red_flag_status TEXT,
    evaluation_status TEXT,
    rag_status TEXT,
    report_status TEXT DEFAULT 'available',
    analysis_text TEXT,
    document_metadata_json JSONB,
    result_json JSONB NOT NULL,
    upload_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS executions_user_upload_idx
    ON analysis_executions(user_id, upload_timestamp);
CREATE UNIQUE INDEX IF NOT EXISTS executions_user_content_hash_idx
    ON analysis_executions(user_id, content_hash);

CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES research_sessions(id) ON DELETE CASCADE,
    company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
    execution_id TEXT REFERENCES analysis_executions(execution_id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    company TEXT NOT NULL DEFAULT '',
    document_type TEXT NOT NULL DEFAULT 'other',
    fiscal_year TEXT NOT NULL DEFAULT '',
    fiscal_period TEXT NOT NULL DEFAULT 'FY',
    file_name TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    file_mime_type TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS documents_session_created_idx
    ON documents(session_id, created_at);
CREATE INDEX IF NOT EXISTS documents_user_idx
    ON documents(user_id);

-- 3. Extracted Metrics, Evidence & Risk Findings
CREATE TABLE IF NOT EXISTS extracted_metrics (
    id SERIAL PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
    metric_name TEXT NOT NULL,
    metric_value_numeric DOUBLE PRECISION,
    value_numeric_exact NUMERIC(24, 6),
    original_value TEXT,
    original_label TEXT,
    currency TEXT,
    unit TEXT,
    scale_factor NUMERIC(20, 6) DEFAULT 1,
    period TEXT,
    period_start TEXT,
    period_end TEXT,
    period_type TEXT DEFAULT 'annual',
    reporting_scope TEXT,
    page INTEGER,
    sheet TEXT,
    table_id TEXT,
    row_label TEXT,
    column_label TEXT,
    section_type TEXT,
    verification_status TEXT,
    evidence_snippet TEXT,
    source TEXT,
    numbering_format TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS extracted_metrics_exec_idx
    ON extracted_metrics(execution_id);
CREATE INDEX IF NOT EXISTS extracted_metrics_name_period_idx
    ON extracted_metrics(metric_name, period);
CREATE INDEX IF NOT EXISTS extracted_metrics_company_scope_idx
    ON extracted_metrics(company_id, reporting_scope, period);

CREATE TABLE IF NOT EXISTS evidence_references (
    id SERIAL PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    metric_id INTEGER REFERENCES extracted_metrics(id) ON DELETE SET NULL,
    entity_type TEXT NOT NULL,
    entity_key TEXT,
    source TEXT,
    page INTEGER,
    sheet TEXT,
    section_heading TEXT,
    section_type TEXT,
    snippet TEXT,
    period TEXT,
    reporting_scope TEXT,
    verified BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS evidence_refs_exec_idx
    ON evidence_references(execution_id);

CREATE TABLE IF NOT EXISTS risk_findings (
    id SERIAL PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    code TEXT,
    category TEXT,
    title TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium',
    explanation TEXT,
    framework_json JSONB,
    evidence_text TEXT,
    source TEXT,
    page INTEGER,
    sheet TEXT,
    period TEXT,
    reporting_scope TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS risk_findings_exec_idx
    ON risk_findings(execution_id);
CREATE INDEX IF NOT EXISTS risk_findings_severity_idx
    ON risk_findings(severity);

-- 4. Comparisons, Research Chat, Reports, Telemetry & Evaluations
CREATE TABLE IF NOT EXISTS company_comparisons (
    comparison_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    comparison_kind TEXT NOT NULL DEFAULT 'peer',
    left_execution_id TEXT REFERENCES analysis_executions(execution_id) ON DELETE SET NULL,
    right_execution_id TEXT REFERENCES analysis_executions(execution_id) ON DELETE SET NULL,
    period TEXT,
    previous_period TEXT,
    current_period TEXT,
    scope TEXT,
    status TEXT,
    result_json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS comparisons_user_kind_idx
    ON company_comparisons(user_id, comparison_kind, created_at);

CREATE TABLE IF NOT EXISTS chat_conversations (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    title TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_conv_user_exec_idx
    ON chat_conversations(user_id, execution_id);

CREATE TABLE IF NOT EXISTS chat_messages (
    id SERIAL PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    provider TEXT,
    citations_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS chat_messages_conv_idx
    ON chat_messages(conversation_id, id);

CREATE TABLE IF NOT EXISTS generated_reports (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    report_type TEXT NOT NULL,
    format TEXT NOT NULL,
    filename TEXT NOT NULL,
    byte_size INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS generated_reports_exec_idx
    ON generated_reports(execution_id);

CREATE TABLE IF NOT EXISTS ai_execution_history (
    id SERIAL PRIMARY KEY,
    request_id TEXT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    execution_id TEXT,
    task TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    status TEXT NOT NULL,
    success BOOLEAN,
    retries INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
    reserved_output_tokens INTEGER NOT NULL DEFAULT 0,
    error_status TEXT,
    duration_seconds DOUBLE PRECISION,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ai_history_created_idx
    ON ai_execution_history(created_at);
CREATE INDEX IF NOT EXISTS ai_history_provider_idx
    ON ai_execution_history(provider, created_at);
CREATE INDEX IF NOT EXISTS ai_history_exec_idx
    ON ai_execution_history(execution_id);

CREATE TABLE IF NOT EXISTS document_usage_stats (
    doc_id TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    total_requests INTEGER NOT NULL DEFAULT 0,
    successful_requests INTEGER NOT NULL DEFAULT 0,
    failed_requests INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cache_hits INTEGER NOT NULL DEFAULT 0,
    cache_misses INTEGER NOT NULL DEFAULT 0,
    processing_duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_evaluation_runs (
    run_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL,
    overall_reliability_score DOUBLE PRECISION,
    result_json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ai_eval_runs_user_created_idx
    ON ai_evaluation_runs(user_id, created_at);

-- 5. Analyst Disagreement Reviews (normalized audit log)
CREATE TABLE IF NOT EXISTS disagreement_reviews (
    review_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL REFERENCES analysis_executions(execution_id) ON DELETE CASCADE,
    disagreement_id TEXT NOT NULL,
    item_id TEXT,
    status TEXT NOT NULL DEFAULT 'reviewed',
    note TEXT,
    reviewed_by TEXT,
    reviewer_uid TEXT,
    reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_disagreement_review_status CHECK (status IN ('open', 'reviewed')) NOT VALID
);
CREATE INDEX IF NOT EXISTS disagreement_reviews_user_exec_idx
    ON disagreement_reviews(user_id, execution_id, reviewed_at);
CREATE INDEX IF NOT EXISTS disagreement_reviews_disagreement_idx
    ON disagreement_reviews(execution_id, disagreement_id);

-- 6. Canonical Document Chunks (Node + pgvector + Stage 6 provenance + FTS)
CREATE TABLE IF NOT EXISTS document_chunks (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL,
    source TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT 'Document',
    section_heading TEXT NOT NULL DEFAULT '',
    section_type TEXT NOT NULL DEFAULT 'general',
    page INTEGER,
    sheet TEXT,
    company_name TEXT,
    periods_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    reporting_scope TEXT NOT NULL DEFAULT 'unknown',
    is_table BOOLEAN NOT NULL DEFAULT FALSE,
    chunk_type TEXT NOT NULL DEFAULT 'narrative',
    table_id TEXT,
    table_title TEXT,
    table_group_id TEXT,
    continued_from_page INTEGER,
    row_headings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    column_headings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    row_label TEXT,
    column_label TEXT,
    original_value TEXT,
    metric_code TEXT,
    source_type TEXT,
    extraction_confidence DOUBLE PRECISION,
    evidence_authority TEXT,
    value_type TEXT,
    currency TEXT,
    unit TEXT,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    tokens_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    embedding VECTOR,
    embedding_model TEXT,
    embedding_dimensions INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Non-destructive column additions for pre-existing document_chunks tables
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS table_title TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS table_group_id TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS continued_from_page INTEGER;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS row_headings_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS column_headings_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS row_label TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS column_label TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS original_value TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS metric_code TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS extraction_confidence DOUBLE PRECISION;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS evidence_authority TEXT;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS value_type TEXT;

CREATE INDEX IF NOT EXISTS document_chunks_user_idx
    ON document_chunks(user_id);
CREATE INDEX IF NOT EXISTS document_chunks_user_doc_idx
    ON document_chunks(user_id, document_id);
CREATE INDEX IF NOT EXISTS document_chunks_user_scope_idx
    ON document_chunks(user_id, reporting_scope, section_type);
CREATE INDEX IF NOT EXISTS document_chunks_user_table_idx
    ON document_chunks(user_id, table_id);
CREATE INDEX IF NOT EXISTS document_chunks_fts_idx
    ON document_chunks USING GIN (
        to_tsvector('english', coalesce(section_heading, '') || ' ' || text)
    );

-- 7. Non-destructive tenant-ownership reconciliation for legacy 001 tables
--    (Columns are nullable so pre-existing rows never fail migration.
--     Guarded with to_regclass so 002 is safe even on fresh DBs without 001.)
DO $$
BEGIN
    IF to_regclass('public.document_tables') IS NOT NULL THEN
        ALTER TABLE document_tables
            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_document_tables_user_doc
            ON document_tables(user_id, document_id);
    END IF;

    IF to_regclass('public.financial_observations') IS NOT NULL THEN
        ALTER TABLE financial_observations
            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_fin_obs_user_doc
            ON financial_observations(user_id, document_id);
    END IF;

    IF to_regclass('public.document_chunks_canonical') IS NOT NULL THEN
        ALTER TABLE document_chunks_canonical
            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_chunks_canon_user_doc
            ON document_chunks_canonical(user_id, document_id);
    END IF;

    IF to_regclass('public.agent_runs') IS NOT NULL THEN
        ALTER TABLE agent_runs
            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_agent_runs_user_doc
            ON agent_runs(user_id, document_id);
    END IF;
END $$;

-- 8. Record migration version idempotently
INSERT INTO schema_migrations (version, description)
VALUES ('002_reconcile_canonical_schema', 'Reconcile Node/Drizzle and Python 001 schemas with tenant ownership, Stage 6 provenance, FTS GIN index, and disagreement_reviews')
ON CONFLICT (version) DO NOTHING;

COMMIT;
