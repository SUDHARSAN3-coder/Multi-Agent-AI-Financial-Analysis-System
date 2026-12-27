-- Rollback script for 001_canonical_financial_schema.sql
-- Take a pg_dump backup before running in production!
DROP TABLE IF EXISTS workflow_events CASCADE;
DROP TABLE IF EXISTS agent_runs CASCADE;
DROP TABLE IF EXISTS document_chunks_canonical CASCADE;
DROP TABLE IF EXISTS validation_results CASCADE;
DROP TABLE IF EXISTS financial_observations CASCADE;
DROP TABLE IF EXISTS metric_dictionary CASCADE;
DROP TABLE IF EXISTS table_cells CASCADE;
DROP TABLE IF EXISTS document_tables CASCADE;
