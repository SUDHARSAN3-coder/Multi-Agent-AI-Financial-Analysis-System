// Secure Node.js -> Python FastAPI internal communication layer.
// - Sends PYTHON_BACKEND_API_KEY strictly via the X-Internal-API-Key HTTP header.
// - Never exposes PYTHON_BACKEND_API_KEY to React/frontend or logs.
// - Enforces host allowlisting (loopback by default), timeouts, bounded retries on transient errors only,
//   health monitoring with cooldown, and duplicate/in-flight request protection.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const state = {
  lastCheckedAt: null,
  reachable: null, // null = untested, true/false
  serviceStatus: 'unknown', // unknown | healthy | disabled | invalid_config | unreachable | port_conflict_or_wrong_service | unauthorized | unhealthy | cooldown
  diagnostic: null,
  authStatus: 'unknown', // unknown | ok | unauthorized | unconfigured
  lastLatencyMs: null,
  lastError: null,
  cooldownUntil: 0,
  totalRequests: 0,
  successfulRequests: 0,
  failedRequests: 0,
  retriedRequests: 0,
  authFailures: 0,
  lastHealthPayload: null,
};

const inflightUploads = new Map();

function envStr(name, fallback = '') {
  const val = process.env[name];
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

function envInt(name, fallback, min = 0, max = 300000) {
  const raw = envStr(name, '');
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function getPythonBridgeConfig() {
  const enabledRaw = envStr('PYTHON_BACKEND_ENABLED', 'true').toLowerCase();
  const enabled = !['0', 'false', 'no', 'off'].includes(enabledRaw);
  const directUrl = envStr('PYTHON_BACKEND_URL', '');
  const host = envStr('PYTHON_BACKEND_HOST', '127.0.0.1');
  const port = envInt('PYTHON_BACKEND_PORT', 8000, 1, 65535);
  const rawBaseUrl = directUrl || `http://${host}:${port}`;
  const apiKey = envStr('PYTHON_BACKEND_API_KEY', '');
  const timeoutMs = envInt('PYTHON_BACKEND_TIMEOUT_MS', 15000, 500, 120000);
  const healthTimeoutMs = envInt('PYTHON_BACKEND_HEALTH_TIMEOUT_MS', 2500, 300, 15000);
  const maxRetries = envInt('PYTHON_BACKEND_MAX_RETRIES', 1, 0, 4);
  const cooldownMs = envInt('PYTHON_BACKEND_COOLDOWN_SECONDS', 15, 0, 300) * 1000;
  const extraHosts = new Set(
    envStr('PYTHON_BACKEND_ALLOWED_HOSTS', '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );

  let validatedBaseUrl = null;
  let urlError = null;
  try {
    const u = new URL(rawBaseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      urlError = `Unsupported protocol for Python backend: ${u.protocol}`;
    } else if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase()) && !extraHosts.has(u.hostname.toLowerCase())) {
      urlError = `Blocked non-loopback Python backend host "${u.hostname}". Add it to PYTHON_BACKEND_ALLOWED_HOSTS if intentional.`;
    } else {
      validatedBaseUrl = u.origin;
    }
  } catch {
    urlError = 'Invalid PYTHON_BACKEND_URL configuration.';
  }

  return {
    enabled: enabled && Boolean(validatedBaseUrl),
    baseUrl: validatedBaseUrl,
    urlError,
    apiKeyConfigured: Boolean(apiKey),
    timeoutMs,
    healthTimeoutMs,
    maxRetries,
    cooldownMs,
    // Internal-only getter so key is never returned in status objects
    _getApiKey: () => apiKey,
  };
}

function scrubSecret(message, secret) {
  let out = String(message || '');
  if (secret && secret.length >= 4) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(AIza[0-9A-Za-z\-_]{10,}|gsk_[0-9A-Za-z\-_]{8,}|sk-(?:or-)?[0-9A-Za-z\-_]{8,})/g, '[REDACTED]');
}

function buildInternalHeaders(apiKey, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  // Strict policy: PYTHON_BACKEND_API_KEY is sent ONLY through X-Internal-API-Key
  if (apiKey) {
    headers['X-Internal-API-Key'] = apiKey;
  }
  // Never attach Authorization headers on internal FastAPI calls
  delete headers.Authorization;
  delete headers.authorization;
  return headers;
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resetPythonBridgeStateForTests() {
  state.lastCheckedAt = null;
  state.reachable = null;
  state.serviceStatus = 'unknown';
  state.diagnostic = null;
  state.authStatus = 'unknown';
  state.lastLatencyMs = null;
  state.lastError = null;
  state.cooldownUntil = 0;
  state.totalRequests = 0;
  state.successfulRequests = 0;
  state.failedRequests = 0;
  state.retriedRequests = 0;
  state.authFailures = 0;
  state.lastHealthPayload = null;
  inflightUploads.clear();
}

export async function requestPython(path, options = {}) {
  const cfg = getPythonBridgeConfig();
  if (!cfg.enabled || !cfg.baseUrl) {
    return {
      ok: false,
      skipped: true,
      status: null,
      error: cfg.urlError || 'Python backend bridge is disabled.',
      errorType: cfg.urlError ? 'invalid_config' : 'disabled',
      latencyMs: 0,
      attempts: 0,
    };
  }

  const bypassCooldown = Boolean(options.bypassCooldown);
  if (!bypassCooldown && Date.now() < state.cooldownUntil) {
    const remainingSec = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
    return {
      ok: false,
      skipped: true,
      status: null,
      error: `Python backend in cooldown (${remainingSec}s remaining).`,
      errorType: 'cooldown',
      latencyMs: 0,
      attempts: 0,
    };
  }

  const apiKey = cfg._getApiKey();
  const method = (options.method || 'GET').toUpperCase();
  const safePath = String(path || '/').trim();
  let url = '';
  if (!safePath.startsWith('/') || safePath.startsWith('//') || safePath.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(safePath)) {
    return {
      ok: false,
      skipped: true,
      status: null,
      error: 'Blocked Python backend request path escaping allowlisted origin.',
      errorType: 'invalid_config',
      latencyMs: 0,
      attempts: 0,
    };
  }
  try {
    const resolved = new URL(safePath, cfg.baseUrl);
    if (resolved.origin !== cfg.baseUrl) {
      return {
        ok: false,
        skipped: true,
        status: null,
        error: 'Blocked Python backend request path escaping allowlisted origin.',
        errorType: 'invalid_config',
        latencyMs: 0,
        attempts: 0,
      };
    }
    url = resolved.toString();
  } catch {
    return {
      ok: false,
      skipped: true,
      status: null,
      error: 'Invalid Python backend request path.',
      errorType: 'invalid_config',
      latencyMs: 0,
      attempts: 0,
    };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(10, Math.min(120000, Math.floor(options.timeoutMs)))
    : cfg.timeoutMs;
  const maxRetries = Number.isFinite(options.maxRetries)
    ? Math.max(0, Math.min(4, Math.floor(options.maxRetries)))
    : cfg.maxRetries;
  const headers = buildInternalHeaders(apiKey, options.headers || {});
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  state.totalRequests += 1;
  const startedAll = Date.now();
  let lastError = 'Unknown error';
  let lastStatus = null;
  let lastErrorType = 'network_error';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (attempt > 0) state.retriedRequests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const attemptStart = Date.now();

    try {
      const resp = await fetchImpl(url, {
        method,
        headers,
        body: options.body,
        signal: controller.signal,
      });
      const latencyMs = Date.now() - attemptStart;
      lastStatus = resp.status;

      let data = null;
      const contentType = resp.headers?.get?.('content-type') || '';
      const isJsonResponse = contentType.toLowerCase().includes('application/json');
      if (isJsonResponse) {
        data = await resp.json().catch(() => null);
      } else {
        const text = await resp.text().catch(() => '');
        data = text ? { detail: text.slice(0, 400) } : null;
      }

      if (resp.ok) {
        state.reachable = true;
        state.lastLatencyMs = latencyMs;
        state.lastError = null;
        state.cooldownUntil = 0;
        state.successfulRequests += 1;
        state.lastCheckedAt = new Date().toISOString();
        if (apiKey && safePath !== '/api/health') state.authStatus = 'ok';
        return {
          ok: true,
          skipped: false,
          status: resp.status,
          contentType,
          isJson: isJsonResponse,
          data,
          latencyMs: Date.now() - startedAll,
          attempts: attempt + 1,
        };
      }

      if (resp.status === 401 || resp.status === 403) {
        state.reachable = true;
        state.serviceStatus = 'unauthorized';
        state.authStatus = 'unauthorized';
        state.authFailures += 1;
        state.failedRequests += 1;
        state.lastLatencyMs = latencyMs;
        state.lastCheckedAt = new Date().toISOString();
        state.lastError = `Authentication rejected (HTTP ${resp.status}). Verify PYTHON_BACKEND_API_KEY matches FastAPI.`;
        state.diagnostic = 'Endpoint responded with HTTP 401/403. Confirm PYTHON_BACKEND_API_KEY matches the FastAPI sidecar configuration.';
        // NEVER retry permanent auth errors
        return {
          ok: false,
          skipped: false,
          status: resp.status,
          data,
          error: state.lastError,
          errorType: 'auth_failed',
          latencyMs: Date.now() - startedAll,
          attempts: attempt + 1,
        };
      }

      const detail = scrubSecret(data?.detail || `HTTP ${resp.status}`, apiKey);
      lastError = detail;
      lastErrorType = resp.status >= 500 ? 'server_error' : resp.status === 429 ? 'rate_limited' : 'client_error';

      if (!isRetryableStatus(resp.status) || attempt >= maxRetries) {
        state.failedRequests += 1;
        state.lastLatencyMs = latencyMs;
        state.lastCheckedAt = new Date().toISOString();
        state.lastError = lastError;
        if (resp.status >= 500) state.cooldownUntil = Date.now() + cfg.cooldownMs;
        return {
          ok: false,
          skipped: false,
          status: resp.status,
          data,
          error: lastError,
          errorType: lastErrorType,
          latencyMs: Date.now() - startedAll,
          attempts: attempt + 1,
        };
      }

      const retryAfterRaw = Number(resp.headers?.get?.('retry-after'));
      const delayMs = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
        ? Math.min(retryAfterRaw * 1000, 5000)
        : Math.min(250 * (2 ** attempt), 2000);
      await sleep(delayMs);
    } catch (err) {
      const errCode = String(err?.code || err?.cause?.code || '').toUpperCase();
      const isTimeout = err?.name === 'AbortError' || errCode === 'ETIMEDOUT' || errCode === 'ABORT_ERR';
      lastErrorType = isTimeout ? 'timeout' : 'network_error';
      lastError = isTimeout
        ? `Python backend request timed out after ${timeoutMs}ms.`
        : scrubSecret(err?.message || 'Unable to reach Python backend.', apiKey);

      if (attempt >= maxRetries) {
        state.reachable = false;
        state.serviceStatus = 'unreachable';
        state.failedRequests += 1;
        state.lastCheckedAt = new Date().toISOString();
        state.lastError = lastError;
        state.diagnostic =
          errCode === 'ECONNREFUSED'
            ? `Connection refused at ${cfg.baseUrl}. Start the Python FastAPI sidecar or set PYTHON_BACKEND_ENABLED=false.`
            : errCode === 'ENOTFOUND'
              ? `Could not resolve host for ${cfg.baseUrl}. Verify PYTHON_BACKEND_URL / PYTHON_BACKEND_HOST.`
              : isTimeout
                ? `No response from ${cfg.baseUrl} within ${timeoutMs}ms. Verify the sidecar is responsive and no firewall is blocking it.`
                : `Unable to reach ${cfg.baseUrl}. Verify the Python FastAPI sidecar is running.`;
        state.cooldownUntil = Date.now() + cfg.cooldownMs;
        return {
          ok: false,
          skipped: false,
          status: lastStatus,
          error: lastError,
          errorType: lastErrorType,
          errorCode: errCode || null,
          latencyMs: Date.now() - startedAll,
          attempts: attempt + 1,
        };
      }
      await sleep(Math.min(250 * (2 ** attempt), 1500));
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    skipped: false,
    status: lastStatus,
    error: lastError,
    errorType: lastErrorType,
    latencyMs: Date.now() - startedAll,
    attempts: maxRetries + 1,
  };
}

export async function checkPythonHealth({ force = false, fetchImpl } = {}) {
  const cfg = getPythonBridgeConfig();
  if (!cfg.enabled) {
    return getPythonBridgeStatus();
  }
  const cacheWindowMs = 5000;
  if (!force && state.lastCheckedAt && Date.now() - Date.parse(state.lastCheckedAt) < cacheWindowMs) {
    return getPythonBridgeStatus();
  }
  const res = await requestPython('/api/health', {
    method: 'GET',
    timeoutMs: cfg.healthTimeoutMs,
    maxRetries: 0,
    bypassCooldown: force,
    fetchImpl,
  });
  if (res.ok) {
    const isExpectedSidecar =
      res.isJson !== false &&
      res.data &&
      typeof res.data === 'object' &&
      !Array.isArray(res.data) &&
      res.data.backend === 'python-fastapi';
    if (!isExpectedSidecar) {
      state.reachable = false;
      state.serviceStatus = 'port_conflict_or_wrong_service';
      state.authStatus = 'unknown';
      state.lastHealthPayload = null;
      state.lastError = `Unexpected service responded at ${cfg.baseUrl}/api/health (missing backend="python-fastapi").`;
      state.diagnostic = `Another service may be occupying ${cfg.baseUrl}. Inspect the process manually and configure PYTHON_BACKEND_URL / PYTHON_BACKEND_PORT — MarketPulse will never terminate external processes.`;
      return getPythonBridgeStatus();
    }
    state.serviceStatus = 'healthy';
    state.diagnostic = null;
    state.lastHealthPayload = {
      status: res.data.status || 'ok',
      backend: res.data.backend,
      auth_mode: res.data.auth_mode || 'unknown',
      database_connected: Boolean(res.data.database?.connected),
      vector_backend: res.data.vector_backend || null,
    };
    if (res.data.auth_mode === 'internal_api_key' && !cfg.apiKeyConfigured) {
      state.authStatus = 'unconfigured';
    } else if (res.data.auth_mode === 'local_loopback_no_key' && !cfg.apiKeyConfigured) {
      state.authStatus = 'unconfigured';
    } else if (state.authStatus !== 'unauthorized') {
      state.authStatus = 'ok';
    }
  } else if (res.status === 404 || res.status === 405) {
    state.reachable = false;
    state.serviceStatus = 'port_conflict_or_wrong_service';
    state.authStatus = 'unknown';
    state.lastHealthPayload = null;
    state.lastError = `HTTP ${res.status} from ${cfg.baseUrl}/api/health; endpoint does not match MarketPulse Python FastAPI sidecar.`;
    state.diagnostic = `Another service may be occupying ${cfg.baseUrl}. Inspect the port manually or update PYTHON_BACKEND_URL / PYTHON_BACKEND_PORT — MarketPulse will never terminate external processes.`;
  } else if (!res.skipped && res.errorType !== 'auth_failed' && res.errorType !== 'network_error' && res.errorType !== 'timeout') {
    state.serviceStatus = 'unhealthy';
    state.diagnostic = `Python FastAPI health check returned HTTP ${res.status ?? 'unknown'}. Inspect sidecar logs for details.`;
  }
  return getPythonBridgeStatus();
}

/**
 * Sends a document buffer to FastAPI for dedicated parsing, Decimal normalization,
 * structured table reconstruction, and 4-strategy chunking.
 * Sets persist_db=false so Node.js remains the single authoritative database writer.
 * Deduplicates concurrent in-flight uploads per (userId, contentHash).
 */
export async function extractWithPython(buffer, filename, { companyName = '', userId = null, contentHash = null, fetchImpl } = {}) {
  const cfg = getPythonBridgeConfig();
  if (!cfg.enabled) {
    return { ok: false, skipped: true, errorType: 'disabled', error: cfg.urlError || 'Python backend bridge disabled.' };
  }

  const lockKey = contentHash ? `${userId ?? 'anon'}:${contentHash}` : null;
  if (lockKey && inflightUploads.has(lockKey)) {
    return inflightUploads.get(lockKey);
  }

  const work = (async () => {
    const form = new FormData();
    const blob = new Blob([buffer], { type: 'application/octet-stream' });
    form.append('file', blob, String(filename || 'document.pdf'));
    form.append('company_name', String(companyName || '').slice(0, 160));
    // Prevent conflicting writes to PostgreSQL — Node.js owns canonical user-scoped persistence
    form.append('persist_db', 'false');

    const res = await requestPython('/api/documents/upload', {
      method: 'POST',
      body: form,
      timeoutMs: cfg.timeoutMs,
      maxRetries: cfg.maxRetries,
      fetchImpl,
    });
    if (!res.ok) return res;

    const payload = res.data || {};
    return {
      ok: true,
      status: res.status,
      latencyMs: res.latencyMs,
      attempts: res.attempts,
      data: {
        engine: payload.orchestration_engine || 'python-fastapi',
        python_document_id: payload.document_id || null,
        classification: payload.classification || null,
        table_count: Number(payload.table_count) || 0,
        chunk_count: Number(payload.chunk_count) || 0,
        verified_observations: Number(payload.verified_observations) || 0,
        review_queue_count: Number(payload.review_queue_count) || 0,
        observations: Array.isArray(payload.observations) ? payload.observations : [],
        risk_findings: Array.isArray(payload.risk_findings) ? payload.risk_findings : [],
        warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        events: Array.isArray(payload.events) ? payload.events : [],
        duplicate_upload: Boolean(payload.duplicate_upload),
        persisted_rows: Number(payload.persisted_rows) || 0,
      },
    };
  })();

  if (lockKey) {
    inflightUploads.set(lockKey, work);
    work.finally(() => inflightUploads.delete(lockKey));
  }
  return work;
}

export async function searchWithPython(query, { documentId = null, filters = null, topK = 8, fetchImpl } = {}) {
  return requestPython('/api/research/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: String(query || '').slice(0, 1000),
      document_id: documentId || null,
      filters: filters || null,
      top_k: Math.max(1, Math.min(Number(topK) || 8, 30)),
    }),
    fetchImpl,
  });
}

export async function chatWithPython(executionId, question, { fetchImpl } = {}) {
  return requestPython('/api/research/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      execution_id: String(executionId || '').slice(0, 128),
      question: String(question || '').slice(0, 2000),
    }),
    fetchImpl,
  });
}

export function getPythonBridgeStatus() {
  const cfg = getPythonBridgeConfig();
  const cooldownRemaining = Math.max(0, Math.ceil((state.cooldownUntil - Date.now()) / 1000));
  const computedServiceStatus = cfg.urlError
    ? 'invalid_config'
    : !cfg.enabled
      ? 'disabled'
      : cooldownRemaining > 0 && state.serviceStatus !== 'port_conflict_or_wrong_service'
        ? 'cooldown'
        : state.serviceStatus;
  const computedDiagnostic = cfg.urlError
    ? cfg.urlError
    : !cfg.enabled
      ? 'Python backend bridge is disabled via PYTHON_BACKEND_ENABLED=false.'
      : state.diagnostic;
  return {
    enabled: cfg.enabled,
    base_url: cfg.baseUrl,
    service_status: computedServiceStatus,
    diagnostic: computedDiagnostic,
    api_key_configured: cfg.apiKeyConfigured,
    auth_header: 'X-Internal-API-Key',
    auth_status: state.authStatus,
    reachable: state.reachable,
    cooldown_remaining_seconds: cooldownRemaining,
    last_checked_at: state.lastCheckedAt,
    last_latency_ms: state.lastLatencyMs,
    last_error: state.lastError,
    metrics: {
      total_requests: state.totalRequests,
      successful_requests: state.successfulRequests,
      failed_requests: state.failedRequests,
      retried_requests: state.retriedRequests,
      auth_failures: state.authFailures,
      inflight_uploads: inflightUploads.size,
    },
    upstream_health: state.lastHealthPayload,
  };
}
