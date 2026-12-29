// Optional LangSmith Observability & Evaluation integration for MarketPulse.
// Connects runtime LangGraph workflows, all six financial agents, AI provider
// attempts, and evaluation runs to LangSmith when credentials are configured.
// Always redacts API keys, tokens, and sensitive raw document payloads before
// recording traces locally or sending them to LangSmith Cloud.
import crypto from 'node:crypto';
import { redactSecrets } from './aiRouter.js';

const MAX_LOCAL_TRACES = 100;
const localTraceBuffer = [];
let cachedClient = null;
let cachedClientKey = null;

// Conservative optional USD per-1K-token cost estimates for telemetry display.
// Returns null when model pricing is unknown rather than fabricating numbers.
const MODEL_COST_PER_1K_TOKENS = Object.freeze({
  'gemini-helium': { input: 0.0001, output: 0.0004 },
  'gemini-2.5-flash': { input: 0.00015, output: 0.0006 },
  'gemini-2.5-pro': { input: 0.00125, output: 0.005 },
  'llama-3.3-70b-versatile': { input: 0.00059, output: 0.00079 },
  'openai/gpt-oss-120b': { input: 0.0005, output: 0.0015 },
  'meta-llama/llama-3.3-70b-instruct': { input: 0.00059, output: 0.00079 },
});

function envStr(name) {
  return String(process.env[name] ?? '').trim();
}

function isTruthyFlag(val) {
  return ['1', 'true', 'yes', 'on'].includes(String(val ?? '').trim().toLowerCase());
}

export function getLangSmithConfig() {
  const apiKey = envStr('LANGSMITH_API_KEY') || envStr('LANGCHAIN_API_KEY');
  const explicitTracing = envStr('LANGSMITH_TRACING') || envStr('LANGCHAIN_TRACING_V2');
  const tracingEnabled = Boolean(
    apiKey && (explicitTracing === '' || isTruthyFlag(explicitTracing)),
  );
  const project = envStr('LANGSMITH_PROJECT') || envStr('LANGCHAIN_PROJECT') || 'marketpulse-financial-analysis';
  const endpoint = envStr('LANGSMITH_ENDPOINT') || envStr('LANGCHAIN_ENDPOINT') || 'https://api.smith.langchain.com';
  return {
    apiKeyConfigured: Boolean(apiKey),
    tracingEnabled,
    project,
    endpoint,
    mode: tracingEnabled ? 'langsmith_cloud' : 'local_only',
  };
}

export function estimateTokenCostUsd(model, promptTokens = 0, completionTokens = 0) {
  const p = Number(promptTokens);
  const c = Number(completionTokens);
  if (!Number.isFinite(p) && !Number.isFinite(c)) return null;
  const pricing = MODEL_COST_PER_1K_TOKENS[String(model || '').trim()];
  if (!pricing) return null;
  const inTokens = Number.isFinite(p) && p > 0 ? p : 0;
  const outTokens = Number.isFinite(c) && c > 0 ? c : 0;
  if (inTokens === 0 && outTokens === 0) return 0;
  return Math.round(((inTokens / 1000) * pricing.input + (outTokens / 1000) * pricing.output) * 1_000_000) / 1_000_000;
}

const SENSITIVE_KEY_RE = /(api[_-]?key|token|secret|password|authorization|cookie|raw_text|document_text|buffer|content_base64|file_bytes|email|ssn)/i;

export function sanitizeTracePayload(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const redacted = redactSecrets(value);
    return redacted.length > 400 ? `${redacted.slice(0, 397)}...` : redacted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeTracePayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 25) {
        out._truncated_keys = true;
        break;
      }
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeTracePayload(v, depth + 1);
      }
      count++;
    }
    return out;
  }
  return redactSecrets(String(value));
}

async function getLangSmithClient() {
  const cfg = getLangSmithConfig();
  if (!cfg.tracingEnabled) return null;
  const apiKey = envStr('LANGSMITH_API_KEY') || envStr('LANGCHAIN_API_KEY');
  const cacheSignature = `${cfg.endpoint}|${cfg.project}|${crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12)}`;
  if (cachedClient && cachedClientKey === cacheSignature) return cachedClient;
  try {
    const mod = await import('langsmith');
    const ClientCtor = mod.Client || mod.default?.Client;
    if (typeof ClientCtor !== 'function') return null;
    cachedClient = new ClientCtor({ apiUrl: cfg.endpoint, apiKey });
    cachedClientKey = cacheSignature;
    return cachedClient;
  } catch {
    return null;
  }
}

function pushLocalTrace(entry) {
  localTraceBuffer.unshift(entry);
  if (localTraceBuffer.length > MAX_LOCAL_TRACES) {
    localTraceBuffer.length = MAX_LOCAL_TRACES;
  }
}

export function resetLocalTracesForTests() {
  localTraceBuffer.length = 0;
}

export function getRecentTraces(limit = 25, { userId = null, executionId = null } = {}) {
  const capped = Math.max(1, Math.min(Number(limit) || 25, MAX_LOCAL_TRACES));
  return localTraceBuffer
    .filter((t) => {
      if (userId !== null && t.user_id !== null && String(t.user_id) !== String(userId)) return false;
      if (executionId && t.execution_id !== executionId) return false;
      return true;
    })
    .slice(0, capped);
}

export function getLangSmithStatus() {
  const cfg = getLangSmithConfig();
  const total = localTraceBuffer.length;
  const failed = localTraceBuffer.filter((t) => t.status === 'FAILED' || t.status === 'failed').length;
  const avgDuration = total > 0
    ? Math.round(localTraceBuffer.reduce((acc, t) => acc + (Number(t.duration_ms) || 0), 0) / total)
    : 0;
  return {
    sdk_installed: true,
    api_key_configured: cfg.apiKeyConfigured,
    tracing_enabled: cfg.tracingEnabled,
    mode: cfg.mode,
    project: cfg.project,
    local_trace_count: total,
    failed_trace_count: failed,
    avg_duration_ms: avgDuration,
    redaction_enabled: true,
  };
}

/**
 * Records a sanitized workflow or agent execution trace locally and, when
 * LANGSMITH_API_KEY/LANGCHAIN_API_KEY is configured with tracing enabled,
 * asynchronously submits it to LangSmith without blocking or failing the app.
 */
export async function recordWorkflowTrace(payload = {}, { clientOverride = null } = {}) {
  const cfg = getLangSmithConfig();
  const nowIso = new Date().toISOString();
  const entry = {
    trace_id: payload.trace_id || `tr_${crypto.randomUUID()}`,
    workflow_id: payload.workflow_id || null,
    execution_id: payload.execution_id || null,
    user_id: payload.user_id ?? null,
    run_name: String(payload.run_name || 'marketpulse_workflow').slice(0, 120),
    run_type: String(payload.run_type || 'chain').slice(0, 32),
    status: String(payload.status || 'COMPLETED').slice(0, 32),
    duration_ms: Math.max(0, Number(payload.duration_ms) || 0),
    started_at: payload.started_at || nowIso,
    completed_at: payload.completed_at || nowIso,
    provider: payload.provider ? String(payload.provider).slice(0, 40) : null,
    model: payload.model ? String(payload.model).slice(0, 80) : null,
    prompt_tokens: Number.isFinite(Number(payload.prompt_tokens)) ? Number(payload.prompt_tokens) : null,
    completion_tokens: Number.isFinite(Number(payload.completion_tokens)) ? Number(payload.completion_tokens) : null,
    estimated_cost_usd: estimateTokenCostUsd(payload.model, payload.prompt_tokens, payload.completion_tokens),
    inputs: sanitizeTracePayload(payload.inputs || {}),
    outputs: sanitizeTracePayload(payload.outputs || {}),
    stages: Array.isArray(payload.stages)
      ? payload.stages.slice(0, 12).map((s) => ({
          stage_number: s.stage_number ?? null,
          stage_key: s.stage_key || s.agent || null,
          status: s.status || null,
          duration_ms: Math.max(0, Number(s.execution_duration ?? s.duration_ms) || 0),
          attempts: Number(s.attempts) || 0,
          timed_out: Boolean(s.timed_out),
          error_code: s.error_code || null,
          error_details: s.error_details ? sanitizeTracePayload(s.error_details) : null,
          records_processed: Number(s.records_processed) || 0,
        }))
      : [],
    error: payload.error ? sanitizeTracePayload(payload.error) : null,
    delivery: 'local_only',
  };

  pushLocalTrace(entry);

  const client = clientOverride || (cfg.tracingEnabled ? await getLangSmithClient() : null);
  if (client && typeof client.createRun === 'function') {
    try {
      await client.createRun({
        id: entry.trace_id.replace(/^tr_/, ''),
        name: entry.run_name,
        run_type: entry.run_type,
        project_name: cfg.project,
        start_time: new Date(entry.started_at).getTime(),
        end_time: new Date(entry.completed_at).getTime(),
        inputs: entry.inputs,
        outputs: { ...entry.outputs, stages: entry.stages },
        error: entry.error || undefined,
        extra: {
          metadata: {
            workflow_id: entry.workflow_id,
            execution_id: entry.execution_id,
            status: entry.status,
            duration_ms: entry.duration_ms,
            provider: entry.provider,
            model: entry.model,
            estimated_cost_usd: entry.estimated_cost_usd,
          },
        },
      });
      entry.delivery = 'langsmith_cloud';
    } catch (err) {
      entry.delivery = 'local_fallback_send_failed';
      entry.delivery_error = sanitizeTracePayload(err?.message || 'LangSmith submission failed.');
    }
  }

  return entry;
}
