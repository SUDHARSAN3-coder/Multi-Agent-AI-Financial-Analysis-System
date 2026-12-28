-- ============================================================================
-- Rollback script for 002_reconcile_canonical_schema.sql
-- WARNING: Always take a pg_dump backup before running in staging/production.
-- Only removes additive objects introduced by migration 002.
-- Does NOT drop core user/execution tables that may hold production data.
-- ============================================================================

BEGIN;

-- Remove tenant-ownership indexes and nullable columns added to 001 tables
DROP INDEX IF EXISTS idx_agent_runs_user_doc;
ALTER TABLE IF EXISTS agent_runs DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_chunks_canon_user_doc;
ALTER TABLE IF EXISTS document_chunks_canonical DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_fin_obs_user_doc;
ALTER TABLE IF EXISTS financial_observations DROP COLUMN IF EXISTS user_id;

DROP INDEX IF EXISTS idx_document_tables_user_doc;
ALTER TABLE IF EXISTS document_tables DROP COLUMN IF EXISTS user_id;

-- Remove Stage 6 provenance columns & FTS index added to document_chunks
DROP INDEX IF EXISTS document_chunks_fts_idx;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS value_type;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS evidence_authority;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS extraction_confidence;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS source_type;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS metric_code;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS original_value;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS column_label;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS row_label;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS column_headings_json;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS row_headings_json;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS continued_from_page;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS table_group_id;
ALTER TABLE IF EXISTS document_chunks DROP COLUMN IF EXISTS table_title;

-- Remove new additive table introduced in 002
DROP TABLE IF EXISTS disagreement_reviews;

-- Unregister migration 002
DELETE FROM schema_migrations WHERE version = '002_reconcile_canonical_schema';

COMMIT;
