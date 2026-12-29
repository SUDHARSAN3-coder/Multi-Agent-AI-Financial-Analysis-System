import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  classifyProviderError,
  resetProviderCooldownsForTests,
} from '../server/aiRouter.js';
import {
  EMBEDDING_MODEL,
  resolveSharedEmbeddingConfig,
} from '../server/geminiClient.js';
import {
  checkPgvectorCompatibility,
  vectorStore,
} from '../server/vectorStore.js';
import {
  saveExecutionRecord,
  recordDisagreementReview,
  listDisagreementReviews,
  saveEvaluationRunRecord,
  getLatestEvaluationRunRecord,
  listEvaluationRunRecords,
  resetEvaluationRunsMemoryForTests,
} from '../server/store.js';
import {
  getEvaluationConfig,
  getLatestEvaluationAsync,
  getEvaluationHistoryAsync,
  runAutomatedAiEvaluation,
  resetEvaluationStateForTests,
} from '../server/aiEvaluation.js';
import {
  checkPythonHealth,
  getPythonBridgeStatus,
  resetPythonBridgeStateForTests,
} from '../server/pythonBridge.js';

const ORIGINAL_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, val] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = val;
  }
}

beforeEach(() => {
  restoreEnv();
  resetProviderCooldownsForTests();
  resetEvaluationStateForTests();
  resetEvaluationRunsMemoryForTests();
  resetPythonBridgeStateForTests();
});

afterEach(() => {
  restoreEnv();
  resetProviderCooldownsForTests();
  resetEvaluationStateForTests();
  resetEvaluationRunsMemoryForTests();
  resetPythonBridgeStateForTests();
});

// ============================================================
// 1. AI provider error classification (Node)
// ============================================================
test('Stage 10.1: classifyProviderError distinguishes timeout, network, 401, 403, 404, 408, 429, and 5xx', () => {
  // Timeout via code & status
  for (const code of ['ETIMEDOUT', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
    const res = classifyProviderError({ code, message: 'request failed' });
    assert.equal(res.type, 'timeout', `expected timeout for ${code}`);
    assert.equal(res.retryable, true);
    assert.equal(res.triggerCooldown, false);
  }
  const causeTimeout = classifyProviderError({ cause: { code: 'ETIMEDOUT' }, message: 'fetch failed' });
  assert.equal(causeTimeout.type, 'timeout');
  assert.equal(causeTimeout.status, 504);

  const http408 = classifyProviderError({ status: 408, message: 'Request Timeout' });
  assert.deepEqual(http408, { type: 'timeout', status: 408, retryable: true, triggerCooldown: false });

  // Network errors via code & message
  for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET']) {
    const res = classifyProviderError({ code, message: 'low-level failure' });
    assert.equal(res.type, 'network', `expected network for ${code}`);
    assert.equal(res.status, 503);
    assert.equal(res.retryable, true);
    assert.equal(res.triggerCooldown, false);
  }
  const causeNet = classifyProviderError({ cause: { code: 'ECONNREFUSED' }, message: 'fetch failed' });
  assert.equal(causeNet.type, 'network');
  assert.equal(causeNet.retryable, true);

  const socketHangUp = classifyProviderError({ message: 'socket hang up' });
  assert.equal(socketHangUp.type, 'network');
  assert.equal(socketHangUp.retryable, true);

  // 401 vs 403 (both explicit status and message-based)
  assert.deepEqual(classifyProviderError({ status: 401, message: 'Unauthorized' }), {
    type: 'permanent_auth', status: 401, retryable: false, triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError({ status: 403, message: 'Forbidden' }), {
    type: 'permanent_auth', status: 403, retryable: false, triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError({ message: 'HTTP 403 Forbidden: access denied' }), {
    type: 'permanent_auth', status: 403, retryable: false, triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError({ message: 'Invalid API key provided' }), {
    type: 'permanent_auth', status: 401, retryable: false, triggerCooldown: true,
  });

  // 404 model_not_found
  assert.deepEqual(classifyProviderError({ status: 404, message: 'Not Found' }), {
    type: 'model_not_found', status: 404, retryable: false, triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError({ message: 'model foo-bar not found' }), {
    type: 'model_not_found', status: 404, retryable: false, triggerCooldown: true,
  });

  // 429 rate limit (preserves retryable: false, triggerCooldown: true contract)
  assert.deepEqual(classifyProviderError({ status: 429, message: 'Too Many Requests' }), {
    type: 'rate_limited', status: 429, retryable: false, triggerCooldown: true,
  });

  // 5xx transient server
  for (const s of [500, 502, 503, 504]) {
    assert.deepEqual(classifyProviderError({ status: s, message: 'Upstream failure' }), {
      type: 'transient_server', status: s, retryable: true, triggerCooldown: false,
    });
  }
});

// ============================================================
// 2. Shared embedding configuration contract
// ============================================================
test('Stage 10.2: resolveSharedEmbeddingConfig fails safely on missing, invalid, or mismatched config', () => {
  const missing = resolveSharedEmbeddingConfig({});
  assert.equal(missing.compatible, false);
  assert.equal(missing.status, 'embedding_dim_missing');
  assert.equal(missing.expected_model, EMBEDDING_MODEL);

  for (const badDim of ['0', '-5', 'abc', '9999', '768.5']) {
    const invalid = resolveSharedEmbeddingConfig({ EMBEDDING_MODEL, EMBEDDING_DIM: badDim });
    assert.equal(invalid.compatible, false, `expected invalid for ${badDim}`);
    assert.equal(invalid.status, 'invalid_embedding_dim');
    assert.equal(invalid.dimensions, null);
  }

  const mismatch = resolveSharedEmbeddingConfig({
    EMBEDDING_MODEL: 'BAAI/bge-small-en-v1.5',
    EMBEDDING_DIM: '384',
  });
  assert.equal(mismatch.compatible, false);
  assert.equal(mismatch.status, 'embedding_model_mismatch');
  assert.equal(mismatch.expected_model, EMBEDDING_MODEL);

  const aligned = resolveSharedEmbeddingConfig({
    EMBEDDING_MODEL,
    EMBEDDING_DIM: '768',
  });
  assert.equal(aligned.compatible, true);
  assert.equal(aligned.status, 'aligned');
  assert.equal(aligned.dimensions, 768);
});

test('Stage 10.2: checkPgvectorCompatibility and indexChunks refuse incompatible live embedding config without mutating vectors', async () => {
  delete process.env.EMBEDDING_DIM;
  delete process.env.EMBEDDING_MODEL;
  const compatMissing = checkPgvectorCompatibility();
  assert.equal(compatMissing.node_embedding_model, EMBEDDING_MODEL);
  assert.equal(compatMissing.shared_config_compatible, false);
  assert.equal(compatMissing.migration_required_on_change, true);
  assert.ok(compatMissing.warnings.length >= 1);

  process.env.EMBEDDING_MODEL = 'other-model';
  process.env.EMBEDDING_DIM = '384';
  const compatMismatch = checkPgvectorCompatibility();
  assert.equal(compatMismatch.shared_config_compatible, false);
  assert.equal(compatMismatch.configured_embedding_model, 'other-model');

  // Ensure live indexChunks (no embedFn) refuses to call Gemini when config is incompatible
  process.env.GEMINI_API_KEY = 'test-key-never-called';
  const indexed = await vectorStore.indexChunks(
    9010,
    'stage10-embed-check',
    [{ chunk_id: 'c1', text: 'Revenue was 100 crore in FY2025.', page: 1, source: 'test.pdf' }],
  );
  assert.equal(indexed.embedded_chunks, 0);
  assert.equal(indexed.embedding_status, 'embedding_model_mismatch');
  assert.ok(indexed.embedding_error && indexed.embedding_error.includes('other-model'));
});

test('Stage 10.2: docs/EMBEDDINGS.md documents shared contract and future migration steps', () => {
  const doc = fs.readFileSync(new URL('../docs/EMBEDDINGS.md', import.meta.url), 'utf8');
  assert.match(doc, /Shared PostgreSQL \+ pgvector Contract/i);
  assert.match(doc, /Future Migration Procedure/i);
  assert.match(doc, /gemini-embedding-2/);
  assert.match(doc, /EMBEDDING_DIM/);
});

// ============================================================
// 3. Evaluation persistence (existing ai_evaluation_runs schema)
// ============================================================
test('Stage 10.3: evaluation persistence enforces user isolation, duplicate prevention, and truthful durability metadata', async () => {
  const cfg = getEvaluationConfig();
  // Without DATABASE_URL in this test environment, must honestly report non-durable in-memory mode
  assert.equal(cfg.persistence.backend, 'in_memory');
  assert.equal(cfg.persistence.durable, false);
  assert.equal(cfg.persistence.persistent_across_restarts, false);

  const runA = {
    run_id: 'eval-run-a-1',
    timestamp: '2026-12-29T00:00:00.000Z',
    trigger: 'manual',
    status: 'PASS',
    overall_reliability_score: 94.5,
    totals: { total_tests: 10, passed: 10, failed: 0 },
  };
  const first = await saveEvaluationRunRecord(101, runA);
  assert.equal(first.duplicate_prevented, false);
  assert.equal(first.durable, false);
  assert.equal(first.backend, 'in_memory');

  // Duplicate run_id is prevented
  const dup = await saveEvaluationRunRecord(101, runA);
  assert.equal(dup.duplicate_prevented, true);

  // User isolation: user 202 cannot see user 101's runs
  assert.equal(await getLatestEvaluationRunRecord(202), null);
  assert.deepEqual(await listEvaluationRunRecords(202, 10), []);
  assert.equal((await getLatestEvaluationRunRecord(101))?.run_id, 'eval-run-a-1');
  assert.equal((await listEvaluationRunRecords(101, 10)).length, 1);

  // Full automated evaluation run records truthful persistence metadata and is readable via async helpers
  const executed = await runAutomatedAiEvaluation(303, { trigger: 'manual' });
  assert.ok(executed.run_id);
  assert.equal(executed.persistence.durable, false);
  assert.equal(executed.persistence.backend, 'in_memory');

  const latest = await getLatestEvaluationAsync(303);
  assert.equal(latest.run_id, executed.run_id);
  const history = await getEvaluationHistoryAsync(303, 5);
  assert.equal(history.length, 1);
  assert.equal(history[0].persistence.durable, false);

  // Existing schema & repository exports exist without adding a second schema
  const schemaSrc = fs.readFileSync(new URL('../src/db/schema.ts', import.meta.url), 'utf8');
  assert.match(schemaSrc, /export const aiEvaluationRuns = pgTable/);
  const repoSrc = fs.readFileSync(new URL('../src/db/repository.ts', import.meta.url), 'utf8');
  assert.match(repoSrc, /export async function saveAiEvaluationRun/);
  assert.match(repoSrc, /export async function getLatestAiEvaluationRun/);
  assert.match(repoSrc, /export async function listAiEvaluationRuns/);
});

// ============================================================
// 4. Disagreement reviews wired to existing disagreement_reviews repo
// ============================================================
test('Stage 10.4: disagreement reviews enforce tenant isolation and prevent duplicate writes', async () => {
  await saveExecutionRecord(501, 'exec-s10-rev', { execution_id: 'exec-s10-rev', analyst_reviews: [] });

  // Tenant isolation: another user cannot write to user 501's execution
  await assert.rejects(
    () => recordDisagreementReview(502, 'exec-s10-rev', { disagreement_id: 'd-1', status: 'reviewed', note: 'nope' }),
    (err) => err?.status === 404,
  );

  // First write persists
  const first = await recordDisagreementReview(501, 'exec-s10-rev', {
    review_id: 'rev-1',
    disagreement_id: 'd-1',
    item_id: 'revenue_fy25',
    status: 'reviewed',
    note: 'Verified against note 18.',
    reviewed_by: 'Analyst A',
    reviewer_uid: 'uid-501',
  });
  assert.equal(first.duplicate_prevented, false);

  // Duplicate by review_id prevented
  const dupById = await recordDisagreementReview(501, 'exec-s10-rev', {
    review_id: 'rev-1',
    disagreement_id: 'd-1',
    item_id: 'revenue_fy25',
    status: 'reviewed',
    note: 'Verified against note 18.',
    reviewed_by: 'Analyst A',
    reviewer_uid: 'uid-501',
  });
  assert.equal(dupById.duplicate_prevented, true);

  // Duplicate by identical content (different review_id) prevented
  const dupByContent = await recordDisagreementReview(501, 'exec-s10-rev', {
    review_id: 'rev-2',
    disagreement_id: 'd-1',
    item_id: 'revenue_fy25',
    status: 'reviewed',
    note: 'Verified against note 18.',
    reviewed_by: 'Analyst A',
    reviewer_uid: 'uid-501',
  });
  assert.equal(dupByContent.duplicate_prevented, true);
  assert.equal(dupByContent.review_id, 'rev-1');

  const reviews = await listDisagreementReviews(501, 'exec-s10-rev');
  assert.equal(reviews.length, 1);
  assert.deepEqual(await listDisagreementReviews(502, 'exec-s10-rev'), []);

  // Verify server.js actually invokes recordDisagreementReview & listDisagreementReviews
  const serverSrc = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(serverSrc, /await recordDisagreementReview\(req\.dbUser\.id, executionId, entry\)/);
  assert.match(serverSrc, /await listDisagreementReviews\(req\.dbUser\.id, executionId\)/);
});

// ============================================================
// 5. Python sidecar diagnostics & safe port conflict handling
// ============================================================
function mockResp({ status = 200, contentType = 'application/json', body = {} }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('Stage 10.5: Python bridge diagnoses disabled, wrong service, HTML, 404, ECONNREFUSED, 401, and healthy states safely', async () => {
  // Disabled sidecar
  process.env.PYTHON_BACKEND_ENABLED = 'false';
  const disabledStatus = getPythonBridgeStatus();
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.service_status, 'disabled');
  assert.match(disabledStatus.diagnostic, /disabled/i);

  // Enable loopback for remaining checks
  process.env.PYTHON_BACKEND_ENABLED = 'true';
  process.env.PYTHON_BACKEND_URL = 'http://127.0.0.1:8000';
  process.env.PYTHON_BACKEND_API_KEY = 'internal-test-secret-1234';

  // Wrong JSON backend on HTTP 200
  resetPythonBridgeStateForTests();
  const wrongJson = await checkPythonHealth({
    force: true,
    fetchImpl: async () => mockResp({ status: 200, body: { status: 'ok', backend: 'other-service' } }),
  });
  assert.equal(wrongJson.reachable, false);
  assert.equal(wrongJson.service_status, 'port_conflict_or_wrong_service');
  assert.match(wrongJson.diagnostic, /never terminate external processes/i);

  // HTML page on HTTP 200 (another web app on port 8000)
  resetPythonBridgeStateForTests();
  const htmlResp = await checkPythonHealth({
    force: true,
    fetchImpl: async () => mockResp({ status: 200, contentType: 'text/html', body: '<html><body>Other App</body></html>' }),
  });
  assert.equal(htmlResp.reachable, false);
  assert.equal(htmlResp.service_status, 'port_conflict_or_wrong_service');

  // HTTP 404 on /api/health
  resetPythonBridgeStateForTests();
  const notFound = await checkPythonHealth({
    force: true,
    fetchImpl: async () => mockResp({ status: 404, body: { detail: 'Not found' } }),
  });
  assert.equal(notFound.reachable, false);
  assert.equal(notFound.service_status, 'port_conflict_or_wrong_service');

  // ECONNREFUSED
  resetPythonBridgeStateForTests();
  const refused = await checkPythonHealth({
    force: true,
    fetchImpl: async () => {
      const e = new Error('connect ECONNREFUSED 127.0.0.1:8000');
      e.code = 'ECONNREFUSED';
      throw e;
    },
  });
  assert.equal(refused.reachable, false);
  assert.equal(refused.service_status, 'cooldown');
  assert.match(refused.diagnostic, /Connection refused/i);

  // HTTP 401 unauthorized (must not leak API key)
  resetPythonBridgeStateForTests();
  const unauth = await checkPythonHealth({
    force: true,
    fetchImpl: async () => mockResp({ status: 401, body: { detail: 'bad key internal-test-secret-1234' } }),
  });
  assert.equal(unauth.auth_status, 'unauthorized');
  assert.equal(unauth.service_status, 'unauthorized');
  assert.ok(!JSON.stringify(unauth).includes('internal-test-secret-1234'));

  // Healthy FastAPI sidecar (verifies X-Internal-API-Key header & no Authorization header)
  resetPythonBridgeStateForTests();
  let seenHeaders = null;
  const healthy = await checkPythonHealth({
    force: true,
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers;
      return mockResp({
        status: 200,
        body: { status: 'ok', backend: 'python-fastapi', auth_mode: 'internal_api_key', database: { connected: false } },
      });
    },
  });
  assert.equal(healthy.reachable, true);
  assert.equal(healthy.service_status, 'healthy');
  assert.equal(healthy.diagnostic, null);
  assert.equal(seenHeaders['X-Internal-API-Key'], 'internal-test-secret-1234');
  assert.equal(seenHeaders.Authorization, undefined);
});
