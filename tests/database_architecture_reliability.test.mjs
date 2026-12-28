import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isDbConfigured,
  redactDbError,
  validateVectorDimensions,
} from '../src/db/index.ts';
import * as schema from '../src/db/schema.ts';
import * as store from '../server/store.js';
import { checkPgvectorCompatibility, vectorStore } from '../server/vectorStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const mig001 = read('migrations/001_canonical_financial_schema.sql');
const mig002 = read('migrations/002_reconcile_canonical_schema.sql');
const rollback002 = read('migrations/002_rollback.sql');
const schemaTs = read('src/db/schema.ts');
const dbIndexTs = read('src/db/index.ts');
const dbUsersTs = read('src/db/users.ts');
const repoTs = read('src/db/repository.ts');
const pythonDbPy = read('python_backend/app/db.py');
const vectorStoreJs = read('server/vectorStore.js');
const dockerCompose = read('docker-compose.yml');

test('1. Canonical schema tables match between src/db/schema.ts and migration 002', () => {
  const expectedTables = [
    'schema_migrations',
    'users',
    'companies',
    'research_sessions',
    'analysis_executions',
    'documents',
    'extracted_metrics',
    'evidence_references',
    'risk_findings',
    'company_comparisons',
    'chat_conversations',
    'chat_messages',
    'generated_reports',
    'ai_execution_history',
    'document_usage_stats',
    'document_chunks',
    'ai_evaluation_runs',
    'disagreement_reviews',
  ];
  for (const tbl of expectedTables) {
    assert.match(
      mig002,
      new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${tbl}\\b`, 'i'),
      `migration 002 missing table ${tbl}`,
    );
    assert.match(
      schemaTs,
      new RegExp(`pgTable\\(\\s*'${tbl}'`),
      `src/db/schema.ts missing table ${tbl}`,
    );
  }
});

test('2. Stage 6 provenance columns exist in both Drizzle schema, migration 002, and vectorStore writes', () => {
  const sqlCols = [
    'table_title',
    'table_group_id',
    'continued_from_page',
    'row_headings_json',
    'column_headings_json',
    'row_label',
    'column_label',
    'original_value',
    'metric_code',
    'source_type',
    'extraction_confidence',
    'evidence_authority',
    'value_type',
  ];
  for (const col of sqlCols) {
    assert.match(mig002, new RegExp(`ADD COLUMN IF NOT EXISTS\\s+${col}\\b`, 'i'));
    assert.match(schemaTs, new RegExp(`'${col}'`));
  }
  const drizzleProps = [
    'tableTitle:',
    'tableGroupId:',
    'continuedFromPage:',
    'rowHeadingsJson:',
    'columnHeadingsJson:',
    'rowLabel:',
    'columnLabel:',
    'originalValue:',
    'metricCode:',
    'sourceType:',
    'extractionConfidence:',
    'evidenceAuthority:',
    'valueType:',
  ];
  for (const prop of drizzleProps) {
    assert.ok(vectorStoreJs.includes(prop), `vectorStore.js missing persisted field ${prop}`);
  }
});

test('3. Node and Python legacy 001 tables are reconciled with nullable integer user_id', () => {
  for (const tbl of ['document_tables', 'financial_observations', 'document_chunks_canonical', 'agent_runs']) {
    assert.match(mig001, new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${tbl}\\b`, 'i'));
    assert.match(mig002, new RegExp(`to_regclass\\('public\\.${tbl}'\\)`, 'i'));
  }
  for (const tbl of ['document_tables', 'financial_observations', 'agent_runs', 'document_chunks']) {
    assert.match(schemaTs, new RegExp(`pgTable\\(\\s*'${tbl}'`));
  }
  assert.ok(schema.documentTables && schema.financialObservations && schema.agentRuns && schema.workflowEvents);
  assert.ok(pythonDbPy.includes('user_id'));
  assert.ok(pythonDbPy.includes('_ALLOWED_CHUNK_TABLES'));
});

test('4. ID types are consistent across Drizzle schema, migration 001, and migration 002', () => {
  assert.match(mig002, /users\s*\(\s*id\s+SERIAL\s+PRIMARY\s+KEY/i);
  assert.match(mig002, /execution_id\s+TEXT\s+PRIMARY\s+KEY/i);
  assert.match(mig001, /observation_id\s+UUID\b/i);
  assert.match(mig002, /review_id\s+TEXT\s+PRIMARY\s+KEY/i);
  assert.match(schemaTs, /observationId:\s*uuid\('observation_id'\)/);
  assert.match(schemaTs, /runId:\s*uuid\('run_id'\)/);
  assert.match(schemaTs, /id:\s*bigserial\('id'/);
});

test('5. Foreign keys and cascade/set-null relationships are preserved in migration 002', () => {
  assert.match(mig002, /REFERENCES users\(id\) ON DELETE CASCADE/i);
  assert.match(mig002, /REFERENCES users\(id\) ON DELETE SET NULL/i);
  assert.match(mig002, /REFERENCES analysis_executions\(execution_id\) ON DELETE CASCADE/i);
  assert.match(mig002, /REFERENCES research_sessions\(id\) ON DELETE CASCADE/i);
  assert.match(mig002, /REFERENCES chat_conversations\(id\) ON DELETE CASCADE/i);
  assert.match(mig002, /REFERENCES extracted_metrics\(id\) ON DELETE SET NULL/i);
});

test('6. Migration ordering and non-destructive preservation of 001 files', () => {
  assert.ok(mig001.includes('financial_observations'), '001 migration must remain intact');
  assert.match(dockerCompose, /001_canonical_financial_schema\.sql/);
  assert.match(dockerCompose, /002_reconcile_canonical_schema\.sql/);
  const idx001 = dockerCompose.indexOf('001_canonical_financial_schema.sql');
  const idx002 = dockerCompose.indexOf('002_reconcile_canonical_schema.sql');
  assert.ok(idx001 < idx002, '001 must execute before 002 in docker-compose init');
  const mig002SqlOnly = mig002.replace(/--.*$/gm, '');
  assert.doesNotMatch(mig002SqlOnly, /\bDROP\s+TABLE\b|\bDROP\s+COLUMN\b|\bTRUNCATE\b/i);
});

test('7. Migration 002 and rollback 002 are idempotent and transactional', () => {
  assert.match(mig002, /^BEGIN;/m);
  assert.match(mig002, /^COMMIT;/m);
  assert.match(mig002, /ON CONFLICT \(version\) DO NOTHING/i);
  assert.match(mig002, /NOT VALID/i);
  assert.match(mig002, /document_chunks_fts_idx/i);
  assert.match(rollback002, /^BEGIN;/m);
  assert.match(rollback002, /^COMMIT;/m);
  assert.doesNotMatch(rollback002, /DROP TABLE IF EXISTS users\b/i);
  assert.doesNotMatch(rollback002, /DROP TABLE IF EXISTS analysis_executions\b/i);
});

test('8. Node repository removes OR user_id IS NULL conflict takeover and uses transactions', () => {
  assert.doesNotMatch(repoTs, /OR \$\{documentUsageStats\.userId\} IS NULL/);
  assert.match(repoTs, /await db\.transaction\(/);
  assert.match(repoTs, /recordDisagreementReview/);
  assert.match(repoTs, /listDisagreementReviews/);
  assert.match(pythonDbPy, /conn\.rollback\(\)/);
});

test('9. Memory fallback strictly isolates usage stats and disagreement reviews per user and doc', async () => {
  assert.equal(isDbConfigured, false, 'Expected in-memory fallback when no SQL env vars are set');

  const userA = 9001;
  const userB = 9002;
  const sharedDocId = 'shared-doc-stage8-test';

  await store.recordCacheEvent(true, sharedDocId, userA);
  await store.recordDurationEvent(sharedDocId, 12.5, userA);
  await store.recordProviderCallEvent({
    provider: 'groq',
    task: 'stage8_test',
    success: true,
    tokens: 150,
    docId: sharedDocId,
    userId: userA,
  });

  const statsA = await store.getUsageStats(sharedDocId, userA);
  const statsB = await store.getUsageStats(sharedDocId, userB);
  const aggB = await store.getUsageStats(null, userB);

  assert.equal(statsA.cache_hits, 1);
  assert.equal(statsA.total_tokens, 150);
  assert.equal(statsB.cache_hits, 0, 'User B must not see User A usage stats for same docId');
  assert.equal(statsB.total_tokens, 0, 'User B must not see User A token counts');
  assert.equal(aggB.total_requests, 0, 'User B aggregate stats must not leak User A rows');

  // Disagreement reviews ownership isolation
  await store.saveExecutionRecord(userA, 'exec-s8-a', { filename: 'a.pdf', status: 'completed' });
  const saved = await store.recordDisagreementReview(userA, 'exec-s8-a', {
    disagreement_id: 'd-1',
    item_id: 'm-1',
    status: 'reviewed',
    note: 'Verified footnote',
  });
  assert.equal(saved.status, 'reviewed');
  assert.equal((await store.listDisagreementReviews(userA, 'exec-s8-a')).length, 1);
  assert.equal((await store.listDisagreementReviews(userB, 'exec-s8-a')).length, 0);
  await assert.rejects(
    () => store.recordDisagreementReview(userB, 'exec-s8-a', { disagreement_id: 'd-2' }),
    /Execution not found/,
  );
});

test('10. Document isolation in vectorStore memory fallback preserves user and doc boundaries', async () => {
  const userA = 9101;
  const userB = 9102;
  await vectorStore.indexChunks(userA, 'doc-alpha', [
    {
      source: 'alpha.pdf',
      page: 3,
      section_heading: 'Consolidated P&L',
      reporting_scope: 'consolidated',
      text: 'Operating revenue FY2025 was 98,765 crore.',
      is_table: true,
      table_title: 'P&L Summary',
      metric_code: 'operating_revenue',
      original_value: '98,765',
      extraction_confidence: 0.96,
    },
  ]);

  const hitA = await vectorStore.search('98,765 operating revenue', {
    userId: userA,
    filters: { document_id: 'doc-alpha' },
  });
  const hitB = await vectorStore.search('98,765 operating revenue', {
    userId: userB,
    filters: { document_id: 'doc-alpha' },
  });
  const hitWrongDoc = await vectorStore.search('98,765 operating revenue', {
    userId: userA,
    filters: { document_id: 'doc-beta' },
  });

  assert.equal(hitA.results.length, 1);
  assert.equal(hitA.results[0].metric_code, 'operating_revenue');
  assert.equal(hitA.results[0].original_value, '98,765');
  assert.equal(hitB.results.length, 0);
  assert.equal(hitWrongDoc.results.length, 0);
});

test('11. Parameterized SQL checks across Node and Python DB layers', () => {
  assert.doesNotMatch(pythonDbPy, /f["']\s*SELECT|f["']\s*INSERT|f["']\s*UPDATE|f["']\s*DELETE/i);
  assert.match(pythonDbPy, /%\(q\)s/);
  assert.match(pythonDbPy, /%\(doc_id\)s/);
  assert.match(pythonDbPy, /%\(user_id\)s/);
  assert.match(repoTs, /eq\(analysisExecutions\.userId,\s*userId\)/);
  assert.match(repoTs, /eq\(documents\.userId,\s*userId\)/);
});

test('12. Secret redaction strips connection URLs, passwords, tokens, and API keys', () => {
  const sample = new Error(
    'Failed connecting to postgresql://market:UltraSecret99@db.local:5432/mp?sslmode=require ' +
      'password=plainPass123 token=jwt_abc Bearer eyJhbGciOiJIUzI1NiJ9.x.y ' +
      'AIzaSyFakeKeyForRedactionTest123456 gsk_FakeGroqKeyForRedaction123456',
  );
  const redacted = redactDbError(sample);
  for (const leaked of ['UltraSecret99', 'plainPass123', 'jwt_abc', 'eyJhbGciOiJIUzI1NiJ9', 'AIzaSyFakeKey', 'gsk_FakeGroqKey']) {
    assert.ok(!redacted.includes(leaked), `redactDbError leaked secret substring: ${leaked}`);
  }
  assert.ok(redacted.includes('postgresql://[REDACTED]'));
  assert.ok(dbIndexTs.includes('redactDbError'));
  assert.ok(dbUsersTs.includes('redactDbError'));
  assert.ok(repoTs.includes('redactDbError'));
});

test('13. Vector dimension validation rejects mismatches without truncating or padding', () => {
  assert.deepEqual(validateVectorDimensions([0.1, 0.2, 0.3], 3), {
    valid: true,
    dimensions: 3,
    expectedDimensions: 3,
    reason: null,
  });
  const mismatch = validateVectorDimensions([0.1, 0.2], 768);
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.dimensions, 2);
  assert.equal(mismatch.expectedDimensions, 768);
  assert.equal(mismatch.reason, 'dimension_mismatch_expected_768_got_2');
  assert.equal(validateVectorDimensions([], 3).valid, false);
  assert.equal(validateVectorDimensions([0.1, Number.NaN], 2).valid, false);
  assert.equal(validateVectorDimensions('bad', 3).valid, false);
});

test('14. pgvector compatibility check honestly reports unconstrained column and no fixed-dim index', () => {
  const compat = checkPgvectorCompatibility();
  assert.equal(compat.store_table, 'document_chunks');
  assert.equal(compat.fixed_dim_vector_index_created, false);
  assert.match(compat.embedding_column_type, /unconstrained/i);
  assert.ok(Array.isArray(compat.warnings));
});

test('15. Duplicate record prevention via unique indexes and upserts', () => {
  assert.match(mig002, /UNIQUE INDEX IF NOT EXISTS companies_user_normalized_name_idx/i);
  assert.match(mig002, /UNIQUE INDEX IF NOT EXISTS executions_user_content_hash_idx/i);
  assert.match(mig002, /UNIQUE INDEX IF NOT EXISTS chat_conv_user_exec_idx/i);
  assert.match(mig001, /CONSTRAINT\s+uq_financial_observation\s+UNIQUE/i);
  assert.match(repoTs, /onConflictDoUpdate/);
});

test('16. src/db/index.ts supports DATABASE_URL, SQL_PORT parsing, and idleTimeoutMillis', () => {
  assert.match(dbIndexTs, /DATABASE_URL/);
  assert.match(dbIndexTs, /parseSqlPort/);
  assert.match(dbIndexTs, /idleTimeoutMillis:\s*30000/);
  assert.match(dbIndexTs, /connectionTimeoutMillis:\s*15000/);
});
