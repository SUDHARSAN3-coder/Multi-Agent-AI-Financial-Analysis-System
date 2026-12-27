-- ============================================================================
-- MarketPulse Canonical Financial Schema Migration (PostgreSQL + pgvector)
-- Idempotent migration enforcing exact NUMERIC(24,6) financial storage,
-- one-row-per-observation constraints, full evidence lineage, and FTS/vector indexes.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Canonical Financial Tables & Cell IR
CREATE TABLE IF NOT EXISTS document_tables (
    table_id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    table_group_id TEXT,
    title TEXT NOT NULL,
    statement_type TEXT NOT NULL DEFAULT 'unknown',
    page_number INTEGER,
    continued_from_page INTEGER,
    continued_from_table_id TEXT,
    headers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    row_headings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    currency TEXT,
    unit TEXT,
    parser_name TEXT,
    parser_version TEXT,
    quality_passed BOOLEAN NOT NULL DEFAULT TRUE,
    quality_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_document_tables_doc ON document_tables(document_id);

CREATE TABLE IF NOT EXISTS table_cells (
    id BIGSERIAL PRIMARY KEY,
    table_id TEXT NOT NULL REFERENCES document_tables(table_id) ON DELETE CASCADE,
    row_index INTEGER NOT NULL,
    col_index INTEGER NOT NULL,
    row_label TEXT,
    column_header TEXT,
    period TEXT,
    raw_text TEXT NOT NULL,
    value_numeric NUMERIC(24, 6),
    validation_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
    bbox_json JSONB,
    UNIQUE (table_id, row_index, col_index)
);

-- 2. Controlled Metric Dictionary
CREATE TABLE IF NOT EXISTS metric_dictionary (
    metric_code TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    statement_category TEXT NOT NULL,
    aliases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    description TEXT
);

-- 3. Authoritative One-Row-Per-Observation Financial Table (EXACT NUMERIC)
CREATE TABLE IF NOT EXISTS financial_observations (
    observation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    metric_code TEXT NOT NULL,
    metric_label TEXT NOT NULL,
    financial_year TEXT NOT NULL DEFAULT '',
    period_start DATE,
    period_end DATE,
    period_type TEXT NOT NULL DEFAULT 'annual',
    statement_type TEXT NOT NULL DEFAULT 'unknown',
    value_raw_text TEXT NOT NULL,
    value_numeric NUMERIC(24, 6),
    currency TEXT,
    unit TEXT,
    scale_factor NUMERIC(20, 6) NOT NULL DEFAULT 1,
    source_page INTEGER,
    table_id TEXT,
    row_index INTEGER,
    column_index INTEGER,
    row_label TEXT,
    column_header TEXT,
    evidence_text TEXT,
    validation_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
    review_reason TEXT,
    extraction_model TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_financial_observation
        UNIQUE (company_id, document_id, metric_code, financial_year, statement_type)
);
CREATE INDEX IF NOT EXISTS idx_fin_obs_doc ON financial_observations(document_id);
CREATE INDEX IF NOT EXISTS idx_fin_obs_lookup ON financial_observations(company_id, metric_code, financial_year, statement_type);
CREATE INDEX IF NOT EXISTS idx_fin_obs_status ON financial_observations(validation_status);

-- 4. Validation Results & Review Queue
CREATE TABLE IF NOT EXISTS validation_results (
    id BIGSERIAL PRIMARY KEY,
    observation_id UUID NOT NULL REFERENCES financial_observations(observation_id) ON DELETE CASCADE,
    check_name TEXT NOT NULL,
    passed BOOLEAN NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    detail TEXT,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Canonical Chunks with PostgreSQL Full-Text Search (tsvector) + pgvector
CREATE TABLE IF NOT EXISTS document_chunks_canonical (
    chunk_id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    company_name TEXT,
    chunk_type TEXT NOT NULL, -- narrative | table | observation | evidence
    page_start INTEGER,
    page_end INTEGER,
    section TEXT,
    table_id TEXT,
    metric_code TEXT,
    metric_label TEXT,
    statement_type TEXT NOT NULL DEFAULT 'unknown',
    periods_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    currency TEXT,
    unit TEXT,
    text TEXT NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(section, '') || ' ' || text)) STORED,
    embedding vector,
    embedding_model TEXT,
    embedding_dimensions INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chunks_canon_doc ON document_chunks_canonical(document_id);
CREATE INDEX IF NOT EXISTS idx_chunks_canon_type ON document_chunks_canonical(chunk_type, statement_type);
CREATE INDEX IF NOT EXISTS idx_chunks_canon_fts ON document_chunks_canonical USING GIN (search_vector);

-- 6. LangGraph Workflow Run & Event Tracking
CREATE TABLE IF NOT EXISTS agent_runs (
    run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow_type TEXT NOT NULL, -- upload | research
    document_id TEXT,
    graph_version TEXT NOT NULL DEFAULT '2.0',
    status TEXT NOT NULL, -- running | completed | completed_with_review | failed | cancelled
    current_node TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS workflow_events (
    id BIGSERIAL PRIMARY KEY,
    run_id UUID NOT NULL REFERENCES agent_runs(run_id) ON DELETE CASCADE,
    node_name TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER,
    payload_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
