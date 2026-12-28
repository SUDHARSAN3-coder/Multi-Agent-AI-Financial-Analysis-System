import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ApiError,
  apiFetch,
  askResearch,
  clearChatHistory,
  compareCompanies,
  createSession,
  deleteDocument,
  deleteSession,
  downloadAuthenticatedFile,
  generateReport,
  getAgentStatus,
  getAiEvaluationHistory,
  getAuthConfig,
  getChatHistory,
  getCurrentUser,
  getEvaluationConfig,
  getExecution,
  getInfraStatus,
  getLatestAiEvaluation,
  getLatestExecution,
  getProviderHealth,
  getPythonHealth,
  getRagStats,
  getReportPreview,
  getYoYComparison,
  listComparisonDocuments,
  listComparisonResults,
  listExecutions,
  listReports,
  listSessions,
  queryChartBot,
  redactClientSecrets,
  resetAuthConfigCache,
  resolveApiUrl,
  resumeWorkflow,
  runAiEvaluation,
  runRetrievalEvaluation,
  searchResearch,
  sendResearchChat,
  setTokenProvider,
  submitDisagreementReview,
  updateAiEvaluationWeights,
  updateSession,
  uploadDocument,
} from '../src/lib/api.ts';
import {
  requestPython,
  getPythonBridgeStatus,
  resetPythonBridgeStateForTests,
} from '../server/pythonBridge.js';
import { redactSecrets } from '../server/sqlSecurity.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const PYTHON_MAIN = fs.readFileSync(path.join(ROOT, 'python_backend', 'app', 'main.py'), 'utf8');

const originalFetch = globalThis.fetch;
const PY_ENV_KEYS = [
  'PYTHON_BACKEND_ENABLED',
  'PYTHON_BACKEND_URL',
  'PYTHON_BACKEND_HOST',
  'PYTHON_BACKEND_PORT',
  'PYTHON_BACKEND_ALLOWED_HOSTS',
  'PYTHON_BACKEND_API_KEY',
  'PYTHON_BACKEND_TIMEOUT_MS',
  'PYTHON_BACKEND_MAX_RETRIES',
  'PYTHON_BACKEND_COOLDOWN_SECONDS',
];
let savedPyEnv = {};

beforeEach(() => {
  savedPyEnv = Object.fromEntries(PY_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of PY_ENV_KEYS) delete process.env[k];
  resetPythonBridgeStateForTests();
  resetAuthConfigCache();
  setTokenProvider(async () => 'synthetic-jwt-token-123');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of PY_ENV_KEYS) {
    if (savedPyEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedPyEnv[k];
  }
  resetPythonBridgeStateForTests();
  resetAuthConfigCache();
  setTokenProvider(async () => null);
});

function makeJsonResponse(body, status = 200, headers = {}) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function extractRegisteredRoutes(source) {
  const routes = [];
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    routes.push({ method: match[1].toUpperCase(), path: match[2] });
  }
  return routes;
}

function matchesExpressRoute(routePattern, actualPath) {
  const cleanPath = actualPath.split('?')[0];
  const regexStr = '^' + routePattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:[A-Za-z0-9_]+/g, '[^/]+') + '$';
  return new RegExp(regexStr).test(cleanPath);
}

test('1. centralized apiFetch attaches auth token, JSON Content-Type, handles FormData and skipAuth', async () => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init.method || 'GET', headers: new Headers(init.headers), body: init.body });
    return makeJsonResponse({ ok: true });
  };

  await apiFetch('/api/sessions', { method: 'POST', body: JSON.stringify({ name: 'Q4' }) });
  assert.equal(seen[0].headers.get('authorization'), 'Bearer synthetic-jwt-token-123');
  assert.equal(seen[0].headers.get('content-type'), 'application/json');

  const form = new FormData();
  form.append('note', 'hello');
  await apiFetch('/api/documents/upload', { method: 'POST', body: form });
  assert.equal(seen[1].headers.get('authorization'), 'Bearer synthetic-jwt-token-123');
  assert.equal(seen[1].headers.get('content-type'), null);

  await apiFetch('/api/auth/config', { skipAuth: true });
  assert.equal(seen[2].headers.get('authorization'), null);
});

test('2. every frontend API wrapper matches a registered backend route and HTTP method', async () => {
  const registered = extractRegisteredRoutes(SERVER_JS);
  assert.ok(registered.length >= 30, 'Expected server.js to expose at least 30 routes');

  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const pathname = String(url);
    calls.push({ method, url: pathname, body: init.body });
    if (pathname.startsWith('/api/documents/history')) return makeJsonResponse({ executions: [] });
    if (pathname.startsWith('/api/comparison/documents')) return makeJsonResponse({ documents: [] });
    if (pathname.startsWith('/api/comparison/results')) return makeJsonResponse({ comparisons: [] });
    if (pathname.startsWith('/api/research/chat/history/') && method === 'GET') return makeJsonResponse({ messages: [] });
    if (pathname.startsWith('/api/reports') && method === 'GET') return makeJsonResponse({ reports: [] });
    if (pathname === '/api/auth/config') return makeJsonResponse({ configured: false, localDemoEnabled: true });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return makeJsonResponse({ ok: true, status: 'success', messages: [] });
  };

  const file = new File(['metric,value\nrevenue,100\n'], 'sample.csv', { type: 'text/csv' });
  await getAuthConfig();
  await getCurrentUser();
  await listSessions();
  await createSession('Demo');
  await updateSession('sess-1', { name: 'Demo 2' });
  await deleteSession('sess-1');
  await listExecutions();
  await getExecution('exec-1');
  await getLatestExecution();
  await deleteDocument('doc-1');
  await uploadDocument(file, 'sess-1');
  await resumeWorkflow('exec-1', 4);
  await runRetrievalEvaluation('exec-1', { top_k: 5, mode: 'hybrid' });
  await submitDisagreementReview('exec-1', { disagreement_id: 'd-1', status: 'reviewed' });
  await listComparisonDocuments();
  await listComparisonResults('peer', 10);
  await getYoYComparison('exec-1', { previousPeriod: 'FY2023', currentPeriod: 'FY2024', scope: 'consolidated' });
  await compareCompanies({ mode: 'companies', left_document_id: 'a', right_document_id: 'b', period: 'FY2024' });
  await getRagStats();
  await searchResearch('operating revenue', { top_k: 4, mode: 'hybrid' });
  await askResearch('exec-1', 'What is revenue?');
  await getChatHistory('exec-1');
  await sendResearchChat('exec-1', 'Summarize net profit');
  await clearChatHistory('exec-1');
  await listReports(20);
  await generateReport('exec-1', ['extraction']);
  await getReportPreview('exec-1', true, 'complete');
  await queryChartBot({ question: 'Show revenue trend', execution_id: 'exec-1' });
  await getEvaluationConfig();
  await getLatestAiEvaluation();
  await getAiEvaluationHistory();
  await runAiEvaluation('manual');
  await updateAiEvaluationWeights({
    accuracy: 0.3,
    evidence_grounding: 0.25,
    hallucination_resistance: 0.2,
    safety: 0.15,
    query_correctness: 0.1,
  });
  await getAgentStatus();
  await getAgentStatus('exec-1');
  await getPythonHealth(true);
  await getProviderHealth();
  await getInfraStatus();

  for (const call of calls) {
    const matched = registered.some(
      (r) => r.method === call.method && matchesExpressRoute(r.path, call.url),
    );
    assert.ok(matched, `No matching server.js route for ${call.method} ${call.url}`);
  }
});

test('3. server.js validation rules cover blank session names, invalid comparison mode, missing report execution_id, retry_from_stage, and upload types', () => {
  assert.match(SERVER_JS, /Session name cannot be empty\./);
  assert.match(SERVER_JS, /Comparison mode must be "companies" or "periods"\./);
  assert.match(SERVER_JS, /execution_id is required\./);
  assert.match(SERVER_JS, /retry_from_stage must be an integer between 1 and 6\./);
  assert.match(SERVER_JS, /Only PDF, XLSX and CSV files are supported\./);
  assert.match(SERVER_JS, /safeConfiguration\s*=/);
});

test('4. response parsing handles JSON, 204 No Content, and empty 200/201 responses safely', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('no-content')) return new Response(null, { status: 204 });
    if (String(url).includes('empty-200')) return new Response('', { status: 200 });
    if (String(url).includes('empty-201')) return new Response('   ', { status: 201, headers: { 'content-type': 'application/json' } });
    return makeJsonResponse({ value: 42 });
  };

  assert.equal(await apiFetch('/api/no-content', { method: 'DELETE' }), undefined);
  assert.equal(await apiFetch('/api/empty-200', { method: 'POST' }), undefined);
  assert.equal(await apiFetch('/api/empty-201', { method: 'POST' }), undefined);
  assert.deepEqual(await apiFetch('/api/data'), { value: 42 });
});

test('5. HTTP 401 auth failure produces typed ApiError', async () => {
  globalThis.fetch = async () => makeJsonResponse({ detail: 'Invalid authentication token.' }, 401);
  await assert.rejects(
    () => apiFetch('/api/sessions'),
    (err) => err instanceof ApiError && err.status === 401 && err.code === 'UNAUTHORIZED' && /Invalid authentication token/.test(err.message),
  );
});

test('6. HTTP 403 authorization failure produces typed ApiError', async () => {
  globalThis.fetch = async () => makeJsonResponse({ detail: 'Forbidden resource.' }, 403);
  await assert.rejects(
    () => apiFetch('/api/sessions/other'),
    (err) => err instanceof ApiError && err.status === 403 && err.code === 'FORBIDDEN' && /Forbidden resource/.test(err.message),
  );
});

test('7. HTTP 404 handling produces typed ApiError', async () => {
  globalThis.fetch = async () => makeJsonResponse({ detail: 'Document execution not found' }, 404);
  await assert.rejects(
    () => getExecution('missing-id'),
    (err) => err instanceof ApiError && err.status === 404 && err.code === 'NOT_FOUND',
  );
});

test('8. HTTP 409 duplicate workflow conflict produces typed ApiError', async () => {
  globalThis.fetch = async () =>
    makeJsonResponse({ detail: 'A workflow execution is already running for this document.' }, 409);
  await assert.rejects(
    () => resumeWorkflow('exec-running'),
    (err) => err instanceof ApiError && err.status === 409 && err.code === 'CONFLICT' && /already running/.test(err.message),
  );
});

test('9. HTTP 429 rate-limit parses numeric and HTTP-date Retry-After headers', async () => {
  globalThis.fetch = async () => makeJsonResponse({}, 429, { 'retry-after': '17' });
  await assert.rejects(
    () => apiFetch('/api/research/chat', { method: 'POST', body: JSON.stringify({ execution_id: 'e1', question: 'hi' }) }),
    (err) => err instanceof ApiError && err.status === 429 && err.code === 'RATE_LIMITED' && err.retryAfterSeconds === 17 && /17s/.test(err.message),
  );

  const futureDate = new Date(Date.now() + 9500).toUTCString();
  globalThis.fetch = async () => makeJsonResponse({ detail: '' }, 429, { 'Retry-After': futureDate });
  await assert.rejects(
    () => apiFetch('/api/sessions'),
    (err) => err instanceof ApiError && err.status === 429 && err.retryAfterSeconds !== null && err.retryAfterSeconds >= 1,
  );
});

test('10. HTTP 500-599 server errors produce SERVER_ERROR and friendly 502/503/504 messaging', async () => {
  globalThis.fetch = async () => makeJsonResponse({ detail: 'Unexpected server error.' }, 500);
  await assert.rejects(
    () => apiFetch('/api/usage'),
    (err) => err instanceof ApiError && err.status === 500 && err.code === 'SERVER_ERROR',
  );

  for (const code of [502, 503, 504]) {
    globalThis.fetch = async () => new Response('<html>Bad Gateway</html>', { status: code, headers: { 'content-type': 'text/html' } });
    await assert.rejects(
      () => apiFetch('/api/usage'),
      (err) => err instanceof ApiError && err.status === code && err.code === 'SERVER_ERROR' && /restarting or timed out/i.test(err.message),
    );
  }
});

test('11. malformed JSON and non-JSON 200 responses throw INVALID_RESPONSE ApiError', async () => {
  globalThis.fetch = async () => new Response('{bad json', { status: 200, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    () => apiFetch('/api/sessions'),
    (err) => err instanceof ApiError && err.code === 'INVALID_RESPONSE',
  );

  globalThis.fetch = async () => new Response('<html>SPA fallback</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  await assert.rejects(
    () => apiFetch('/api/sessions'),
    (err) => err instanceof ApiError && err.code === 'INVALID_RESPONSE',
  );
});

test('12. request timeout via AbortController and caller abort classify cleanly', async () => {
  globalThis.fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      });
    });

  await assert.rejects(
    () => apiFetch('/api/slow', { timeoutMs: 25 }),
    (err) => err instanceof ApiError && err.isTimeout === true && err.code === 'TIMEOUT',
  );

  const caller = new AbortController();
  caller.abort();
  await assert.rejects(
    () => apiFetch('/api/cancelled', { signal: caller.signal }),
    (err) => err instanceof ApiError && err.code === 'ABORTED' && err.isTimeout === false,
  );
});

test('13. client and server secret redaction scrub tokens and API keys from error messages', async () => {
  const dirty = 'Failed with Bearer abc.def.ghi and AIzaSyDummyKey123456789012345 and sk-testsecret1234567890 and gsk_abcd123456789012345 and X-Internal-API-Key: supersecret';
  const cleanedClient = redactClientSecrets(dirty);
  assert.ok(!cleanedClient.includes('abc.def.ghi'));
  assert.ok(!cleanedClient.includes('AIzaSyDummyKey123456789012345'));
  assert.ok(!cleanedClient.includes('sk-testsecret1234567890'));
  assert.ok(!cleanedClient.includes('gsk_abcd123456789012345'));
  assert.ok(!cleanedClient.includes('supersecret'));

  const cleanedServer = redactSecrets(dirty);
  assert.ok(!cleanedServer.includes('abc.def.ghi'));
  assert.ok(!cleanedServer.includes('AIzaSyDummyKey123456789012345'));

  globalThis.fetch = async () => makeJsonResponse({ detail: dirty }, 400);
  await assert.rejects(
    () => apiFetch('/api/bad'),
    (err) => err instanceof ApiError && !err.message.includes('supersecret') && !err.message.includes('abc.def.ghi'),
  );
});

test('14. resolveApiUrl normalizes leading slashes and preserves absolute URLs', () => {
  assert.equal(resolveApiUrl('/api/health'), '/api/health');
  assert.equal(resolveApiUrl('api/health'), '/api/health');
  assert.equal(resolveApiUrl('https://example.test/api/health'), 'https://example.test/api/health');
});

test('15. document upload sends FormData with file and session_id to /api/documents/upload', async () => {
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), method: init.method, body: init.body };
    return makeJsonResponse({ execution_id: 'exec-up-1', filename: 'filing.csv' });
  };
  const file = new File(['a,b\n1,2\n'], 'filing.csv', { type: 'text/csv' });
  const res = await uploadDocument(file, 'sess-99');
  assert.equal(captured.url, '/api/documents/upload');
  assert.equal(captured.method, 'POST');
  assert.ok(captured.body instanceof FormData);
  assert.equal(captured.body.get('session_id'), 'sess-99');
  assert.equal(captured.body.get('file').name, 'filing.csv');
  assert.equal(res.execution_id, 'exec-up-1');
});

test('16. research API wrappers preserve payload contracts for search, ask, chat, and history', async () => {
  const captured = [];
  globalThis.fetch = async (url, init = {}) => {
    captured.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return makeJsonResponse({ status: 'success', query: 'revenue', results: [], messages: [], answer: 'ok' });
  };

  await searchResearch('FY2025 revenue', { filters: { document_id: 'doc-1', reporting_scope: 'consolidated' }, top_k: 6, mode: 'hybrid' });
  await askResearch('doc-1', 'Explain margin');
  await sendResearchChat('doc-1', 'List risks');
  await getChatHistory('doc-1');
  await clearChatHistory('doc-1');
  await getRagStats();

  assert.deepEqual(captured[0].body, {
    query: 'FY2025 revenue',
    filters: { document_id: 'doc-1', reporting_scope: 'consolidated' },
    top_k: 6,
    mode: 'hybrid',
  });
  assert.deepEqual(captured[1].body, { execution_id: 'doc-1', question: 'Explain margin' });
  assert.deepEqual(captured[2].body, { execution_id: 'doc-1', question: 'List risks' });
  assert.equal(captured[3].url, '/api/research/chat/history/doc-1');
  assert.equal(captured[4].method, 'DELETE');
  assert.equal(captured[5].url, '/api/rag/stats');
});

test('17. financial comparison wrappers encode query params and payload schema accurately', async () => {
  const captured = [];
  globalThis.fetch = async (url, init = {}) => {
    captured.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return makeJsonResponse({ documents: [], comparisons: [] });
  };

  await getYoYComparison('doc/with space', { previousPeriod: 'FY2023', currentPeriod: 'FY2024', scope: 'standalone' });
  await listComparisonResults('year_over_year', 5);
  await compareCompanies({
    mode: 'companies',
    left_document_id: 'doc-a',
    right_document_id: 'doc-b',
    period: 'FY2024',
    scope: 'consolidated',
  });

  assert.equal(
    captured[0].url,
    '/api/comparison/year-over-year/doc%2Fwith%20space?previous_period=FY2023&current_period=FY2024&scope=standalone',
  );
  assert.equal(captured[1].url, '/api/comparison/results?kind=year_over_year&limit=5');
  assert.equal(captured[2].url, '/api/comparison/compare');
  assert.equal(captured[2].body.mode, 'companies');
  assert.equal(captured[2].body.left_document_id, 'doc-a');
});

test('18. report generation and authenticated download handle errors with status, retryAfter, and redaction', async () => {
  globalThis.fetch = async () =>
    makeJsonResponse({ detail: 'Rate limit exceeded Bearer secret-token-xyz' }, 429, { 'retry-after': '8' });
  await assert.rejects(
    () => downloadAuthenticatedFile('/api/documents/exec-1/reports/complete', 'report.pdf'),
    (err) =>
      err instanceof ApiError
      && err.status === 429
      && err.retryAfterSeconds === 8
      && !err.message.includes('secret-token-xyz'),
  );

  let genPayload = null;
  globalThis.fetch = async (_url, init) => {
    genPayload = JSON.parse(init.body);
    return makeJsonResponse({ status: 'success', execution_id: 'exec-1', filename: 'a.pdf', sections: {} });
  };
  await generateReport('exec-1', ['extraction', 'validation']);
  assert.deepEqual(genPayload, { execution_id: 'exec-1', sections: ['extraction', 'validation'] });
});

test('19. Python sidecar bridge respects PYTHON_BACKEND_ENABLED=false, enforces X-Internal-API-Key, blocks unauthorized hosts, handles 401 without retries, and matches main.py routes', async () => {
  // Explicitly disabled -> skipped cleanly without calling fetch
  process.env.PYTHON_BACKEND_ENABLED = 'false';
  const disabledRes = await requestPython('/api/health', {
    fetchImpl: async () => {
      throw new Error('Should not call fetch when disabled');
    },
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.skipped, true);
  assert.equal(getPythonBridgeStatus().enabled, false);

  // Enabled with disallowed host -> blocked before fetch
  process.env.PYTHON_BACKEND_ENABLED = 'true';
  process.env.PYTHON_BACKEND_HOST = 'evil.example.com';
  process.env.PYTHON_BACKEND_ALLOWED_HOSTS = '127.0.0.1,localhost';
  const blocked = await requestPython('/api/health', {
    fetchImpl: async () => {
      throw new Error('Should not call fetch for blocked host');
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorType, 'invalid_config');

  // Allowed host + X-Internal-API-Key + Authorization stripped + 401 never retried
  process.env.PYTHON_BACKEND_HOST = '127.0.0.1';
  process.env.PYTHON_BACKEND_PORT = '8001';
  process.env.PYTHON_BACKEND_API_KEY = 'internal-test-secret';
  process.env.PYTHON_BACKEND_MAX_RETRIES = '2';

  let fetchCalls = 0;
  let capturedHeaders = null;
  const res401 = await requestPython('/api/documents/upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token-must-not-leak' },
    fetchImpl: async (_url, init) => {
      fetchCalls += 1;
      capturedHeaders = init.headers;
      return new Response(JSON.stringify({ detail: 'Invalid internal API key' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(res401.ok, false);
  assert.equal(res401.errorType, 'auth_failed');
  assert.equal(fetchCalls, 1, '401 must never be retried');
  assert.equal(capturedHeaders['X-Internal-API-Key'], 'internal-test-secret');
  assert.equal(capturedHeaders.Authorization, undefined);

  // Timeout triggers cooldown & timeout errorType
  resetPythonBridgeStateForTests();
  const timeoutRes = await requestPython('/api/health', {
    timeoutMs: 15,
    maxRetries: 0,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.errorType, 'timeout');

  // Contract check against python_backend/app/main.py
  assert.match(PYTHON_MAIN, /@app\.get\(['"]\/api\/health['"]\)/);
  assert.match(PYTHON_MAIN, /@app\.post\(['"]\/api\/documents\/upload['"]\)/);
  assert.match(PYTHON_MAIN, /@app\.post\(['"]\/api\/research\/chat['"]\)/);
  assert.match(PYTHON_MAIN, /x-internal-api-key/i);
});

test('20. tenant isolation, secret redaction, and duplicate-workflow 409 guards remain enforced in server.js', () => {
  // All private routes include requireAuth and scope by req.dbUser.id
  const protectedSamples = [
    "app.get('/api/sessions', requireAuth",
    "app.patch('/api/sessions/:sessionId', requireAuth",
    "app.delete('/api/sessions/:sessionId', requireAuth",
    "app.get('/api/documents/:documentId/results', requireAuth",
    "app.post('/api/documents/:executionId/workflow/resume', requireAuth",
    "app.post('/api/comparison/compare', requireAuth",
    "app.post('/api/research/search', requireAuth",
    "app.post('/api/research/chat', requireAuth",
    "app.post('/api/reports/generate', requireAuth",
    "app.get('/api/python/health', requireAuth",
  ];
  for (const snippet of protectedSamples) {
    assert.ok(SERVER_JS.includes(snippet), `Missing protected route definition: ${snippet}`);
  }

  // Secret redaction in error handlers
  assert.match(SERVER_JS, /function sendDbError[\s\S]*?redactSecrets/);
  assert.match(SERVER_JS, /\/api\/evaluation\/run[\s\S]*?redactSecrets/);

  // Duplicate workflow 409 guard preserved from Stage 5
  assert.match(SERVER_JS, /if \(isWorkflowRunning\(executionId\)\)\s*\{\s*return res\.status\(409\)/);
});
