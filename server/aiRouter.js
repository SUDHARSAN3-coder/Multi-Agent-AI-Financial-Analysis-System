// Server-side multi-provider AI router (configurable order: Gemini / Groq / OpenRouter)
// Includes error classification, bounded exponential backoff, automatic fallback telemetry,
// per-provider health tracking, and deterministic user-isolated response caching.
import crypto from 'node:crypto';
import { recordProviderCallEvent, recordQueueStateEvent } from './store.js';
import { generateInteractionText, DEFAULT_TEXT_MODEL, EMBEDDING_MODEL, isGeminiConfigured } from './geminiClient.js';
import { appCache } from './cache.js';

export class AIRoutingError extends Error {
  constructor(message, { attempts = [], classification = 'all_providers_failed' } = {}) {
    super(message);
    this.name = 'AIRoutingError';
    this.attempts = attempts;
    this.classification = classification;
  }
}

const cooldownUntil = new Map();
const providerHealthMap = new Map(); // provider -> { requests, successes, failures, consecutiveFailures, lastLatencyMs, lastError, lastErrorType, lastSuccessAt, lastFailureAt, status }

function ensureHealth(provider) {
  if (!providerHealthMap.has(provider)) {
    providerHealthMap.set(provider, {
      requests: 0,
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      lastLatencyMs: null,
      lastError: null,
      lastErrorType: null,
      lastSuccessAt: null,
      lastFailureAt: null,
    });
  }
  return providerHealthMap.get(provider);
}

const SECRET_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{10,}\b/g,
  /\bgsk_[0-9A-Za-z_-]{8,}\b/g,
  /\bsk-[0-9A-Za-z_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /([?&]?(?:api[_-]?key|access[_-]?token|auth[_-]?token|x-goog-api-key|token|secret|password))=([^\s&"'`,;}]+)/gi,
  /("?(?:api[_-]?key|authorization|token|secret)"?\s*:\s*"?)([^"\s,}]+)/gi,
];

export function redactSecrets(input) {
  let out = String(input || '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, g1) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (typeof g1 === 'string' && (match.includes('=') || match.includes(':'))) {
        return match.includes('=') ? `${g1}=[REDACTED]` : `${g1}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

export function sanitizeProviderErrorMessage(err, cls = null) {
  const resolved = cls || classifyProviderError(err);
  const statusTag = resolved.status ? ` (HTTP ${resolved.status})` : '';
  switch (resolved.type) {
    case 'timeout':
      return `Provider request timed out${statusTag}.`;
    case 'permanent_auth':
      return `Provider authentication failed${statusTag}.`;
    case 'model_not_found':
      return `Provider model or endpoint unavailable${statusTag}.`;
    case 'invalid_request':
      return `Provider rejected the request${statusTag}.`;
    case 'rate_limited':
      return `Provider rate limit exceeded${statusTag}.`;
    case 'empty_response':
      return 'Provider returned an empty response.';
    case 'transient_server':
      return `Provider temporarily unavailable${statusTag}.`;
    case 'network':
      return 'Provider network error.';
    default:
      return `Provider request failed${statusTag}.`;
  }
}

export function classifyProviderError(err) {
  const rawStatus = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  const status = Number.isInteger(rawStatus) && rawStatus >= 100 ? rawStatus : null;
  const msg = String(err?.message || '');
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  if (
    err?.name === 'AbortError' ||
    status === 408 ||
    code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    ((status === null || status >= 500) && /timeout|timed out|aborted/i.test(msg))
  ) {
    return { type: 'timeout', status: status || 504, retryable: true, triggerCooldown: false };
  }
  if (status === 401 || status === 403 || /\b(401|403|invalid api key|unauthorized|forbidden)\b/i.test(msg)) {
    const inferredAuthStatus = status || (/\b(403|forbidden)\b/i.test(msg) ? 403 : 401);
    return { type: 'permanent_auth', status: inferredAuthStatus, retryable: false, triggerCooldown: true };
  }
  if (
    status === 404 ||
    (status === null && (/\b404\b/i.test(msg) || /model\b.*not[\s_-]?found/i.test(msg)))
  ) {
    return { type: 'model_not_found', status: 404, retryable: false, triggerCooldown: true };
  }
  if (status === 400 || status === 422) {
    return { type: 'invalid_request', status, retryable: false, triggerCooldown: false };
  }
  if (status === 429 || /\b429\b|rate.?limit|quota/i.test(msg)) {
    return { type: 'rate_limited', status: 429, retryable: false, triggerCooldown: true };
  }
  if (/empty response/i.test(msg)) {
    return { type: 'empty_response', status: 502, retryable: true, triggerCooldown: false };
  }
  if (status !== null && status >= 500 && status <= 599) {
    return { type: 'transient_server', status, retryable: true, triggerCooldown: false };
  }
  if (
    ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET'].includes(code) ||
    /econnreset|econnrefused|enotfound|eai_again|ehostunreach|enetunreach|socket hang up|connection refused|fetch failed|network/i.test(msg)
  ) {
    return { type: 'network', status: status || 503, retryable: true, triggerCooldown: false };
  }
  return { type: 'unknown', status, retryable: false, triggerCooldown: false };
}

function getTimeoutMs() {
  const sec = Number(process.env.AI_PROVIDER_TIMEOUT_SECONDS);
  return (Number.isFinite(sec) && sec >= 1 ? sec : 45) * 1000;
}

function getCooldownMs() {
  const sec = Number(process.env.AI_ROUTER_429_COOLDOWN_SECONDS);
  return (Number.isFinite(sec) && sec >= 1 ? sec : 30) * 1000;
}

function getMaxRetriesPerProvider() {
  const n = Number(process.env.AI_PROVIDER_MAX_RETRIES);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 3) : 1;
}

const CLOUD_PROVIDERS = ['gemini', 'groq', 'openrouter'];

function getProviderKey(provider) {
  if (provider === 'groq') return process.env.GROQ_API_KEY || '';
  if (provider === 'gemini') return process.env.GEMINI_API_KEY || '';
  if (provider === 'openrouter') return process.env.OPENROUTER_API_KEY || '';
  return '';
}

function getProviderModel(provider) {
  if (provider === 'groq') return process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  if (provider === 'gemini') return process.env.GEMINI_MODEL || DEFAULT_TEXT_MODEL;
  if (provider === 'openrouter') return process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct';
  return '';
}

export function getProviderOrder() {
  const rawOrder = String(process.env.AI_PROVIDER_ORDER || '').trim();
  const preferred = String(process.env.PREFERRED_AI_PROVIDER || '').trim().toLowerCase();
  if (rawOrder) {
    const parsed = rawOrder
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => CLOUD_PROVIDERS.includes(item));
    const unique = [...new Set(parsed)];
    if (unique.length) {
      return [...unique, ...CLOUD_PROVIDERS.filter((p) => !unique.includes(p))];
    }
  }
  if (preferred && CLOUD_PROVIDERS.includes(preferred)) {
    return [preferred, ...CLOUD_PROVIDERS.filter((p) => p !== preferred)];
  }
  return [...CLOUD_PROVIDERS];
}

export function providerConfiguration() {
  const order = getProviderOrder();
  const now = Date.now();
  const map = {
    groq: { provider: 'groq', configured: Boolean(getProviderKey('groq')), model: getProviderModel('groq') },
    gemini: { provider: 'gemini', configured: isGeminiConfigured(), model: getProviderModel('gemini'), embedding_model: EMBEDDING_MODEL },
    openrouter: { provider: 'openrouter', configured: Boolean(getProviderKey('openrouter')), model: getProviderModel('openrouter') },
  };
  return order.map((p) => {
    const h = ensureHealth(p);
    const cd = cooldownUntil.get(p) || 0;
    const isCoolingDown = now < cd;
    let healthStatus = 'unconfigured';
    if (map[p].configured) {
      if (isCoolingDown) healthStatus = 'cooling_down';
      else if (h.consecutiveFailures >= 3) healthStatus = 'unavailable';
      else if (h.consecutiveFailures >= 1) healthStatus = 'degraded';
      else healthStatus = 'healthy';
    }
    return {
      ...map[p],
      health_status: healthStatus,
      cooldown_remaining_seconds: isCoolingDown ? Math.ceil((cd - now) / 1000) : 0,
      requests: h.requests,
      successes: h.successes,
      failures: h.failures,
      last_latency_ms: h.lastLatencyMs,
      last_error_type: h.lastErrorType,
      last_success_at: h.lastSuccessAt,
      last_failure_at: h.lastFailureAt,
    };
  });
}

export function getProviderHealth() {
  const providers = providerConfiguration();
  const configuredCount = providers.filter((p) => p.configured).length;
  const availableCount = providers.filter((p) => p.configured && p.health_status !== 'cooling_down' && p.health_status !== 'unavailable').length;
  return {
    checked_at: new Date().toISOString(),
    provider_order: getProviderOrder(),
    configured_count: configuredCount,
    available_count: availableCount,
    fallback_ready: availableCount >= 2,
    timeout_seconds: Math.round(getTimeoutMs() / 1000),
    cooldown_seconds: Math.round(getCooldownMs() / 1000),
    max_retries_per_provider: getMaxRetriesPerProvider(),
    providers,
  };
}

export function hasConfiguredProvider() {
  return CLOUD_PROVIDERS.some((p) => Boolean(getProviderKey(p)));
}

export function resetProviderCooldownsForTests() {
  cooldownUntil.clear();
  providerHealthMap.clear();
}

function estimateTokens(messages) {
  const chars = (messages || []).reduce((sum, m) => sum + String(m.content || '').length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

export function parseRobustJson(rawText) {
  const source = String(rawText || '').trim();
  if (!source) return { parsed: null, repaired: false, error: 'Empty response text.' };

  // Strip optional markdown code fences
  const unfenced = source
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (candidate) => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch (err) {
      return { ok: false, error: err?.message || 'Invalid JSON' };
    }
  };

  const direct = tryParse(unfenced);
  if (direct.ok) return { parsed: direct.value, repaired: false, error: null };

  // Extract first balanced JSON object or array
  const objStart = unfenced.indexOf('{');
  const arrStart = unfenced.indexOf('[');
  const start = objStart >= 0 && (arrStart < 0 || objStart < arrStart) ? objStart : arrStart;
  if (start < 0) return { parsed: null, repaired: false, error: direct.error };

  const slice = unfenced.slice(start);
  const directSlice = tryParse(slice);
  if (directSlice.ok) return { parsed: directSlice.value, repaired: true, error: null };

  // Walk string/bracket stack to recover cleanly or close truncated JSON
  const stack = [];
  let inString = false;
  let escape = false;
  let lastValidEnd = -1;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const top = stack[stack.length - 1];
      if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) {
        stack.pop();
        if (stack.length === 0) {
          lastValidEnd = i + 1;
          break;
        }
      }
    }
  }

  if (lastValidEnd > 0) {
    const balanced = tryParse(slice.slice(0, lastValidEnd));
    if (balanced.ok) return { parsed: balanced.value, repaired: true, error: null };
  }

  // Attempt truncation repair: trim trailing partial property/value and close remaining brackets
  let trimmed = slice.replace(/,\s*$/, '').replace(/,\s*"[^"]*"?\s*:?\s*[^,}\]]*$/, '');
  if (inString) trimmed += '"';
  trimmed = trimmed.replace(/,\s*$/, '');
  const closing = [];
  let s2 = false;
  let e2 = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (s2) {
      if (e2) e2 = false;
      else if (ch === '\\') e2 = true;
      else if (ch === '"') s2 = false;
      continue;
    }
    if (ch === '"') s2 = true;
    else if (ch === '{') closing.push('}');
    else if (ch === '[') closing.push(']');
    else if ((ch === '}' || ch === ']') && closing.length) closing.pop();
  }
  const repairedCandidate = trimmed + closing.reverse().join('');
  const repairedAttempt = tryParse(repairedCandidate);
  if (repairedAttempt.ok) return { parsed: repairedAttempt.value, repaired: true, error: null };

  return { parsed: null, repaired: false, error: direct.error };
}

async function callOpenAICompatible(url, headers, model, messages, temperature, maxTokens, { jsonMode = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), getTimeoutMs());
  try {
    const body = { model, messages, temperature, max_tokens: maxTokens };
    if (jsonMode) {
      body.response_format = { type: 'json_object' };
    }
    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Retry once without response_format if upstream rejects json_object mode with 400
    if (jsonMode && res.status === 400) {
      delete body.response_format;
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || '';
    const tokens = Number(data?.usage?.total_tokens) || 0;
    return { text, tokens };
  } finally {
    clearTimeout(timer);
  }
}

export async function complete(
  docId,
  task,
  {
    messages,
    temperature = 0.2,
    maxCompletionTokens = 1200,
    userId = null,
    jsonSchema = null,
    jsonMode = false,
    thinkingLevel = null,
    cacheable = false,
    cacheTtlMs = null,
    providerInvoker = null, // optional test hook for deterministic fallback testing
  } = {}
) {
  const requestId = crypto.randomUUID();
  const now = Date.now();
  const estimatedInput = estimateTokens(messages);

  // Check deterministic user-isolated LLM response cache when explicitly enabled
  let llmCacheKey = null;
  if (cacheable && userId != null) {
    llmCacheKey = appCache.buildKey('llm', {
      userId,
      docId: docId || 'global',
      payload: { task, messages, temperature, maxCompletionTokens, jsonMode, jsonSchema },
    });
    const hit = appCache.get(llmCacheKey, 'llm');
    if (hit.hit) {
      return { ...hit.value, cache_hit: true, cache_age_ms: hit.ageMs };
    }
  }

  const ordered = getProviderOrder();
  const route = ordered.filter((p) => {
    if (!providerInvoker && !getProviderKey(p)) return false;
    return now >= (cooldownUntil.get(p) || 0);
  });

  if (!route.length) {
    await recordQueueStateEvent({ id: requestId, task, provider: null, status: 'no_provider_configured', docId, userId });
    throw new AIRoutingError('No AI provider API key is configured or all providers are cooling down.', {
      attempts: ordered.map((p) => ({
        provider: p,
        skipped: true,
        reason: providerInvoker || getProviderKey(p) ? 'cooling_down' : 'unconfigured',
      })),
      classification: 'no_provider_available',
    });
  }

  const maxRetries = getMaxRetriesPerProvider();
  const attempts = [];
  let lastSafeErrorMessage = null;
  let lastClassification = 'all_providers_failed';

  for (let pIdx = 0; pIdx < route.length; pIdx++) {
    const provider = route[pIdx];
    const key = getProviderKey(provider);
    const model = getProviderModel(provider);
    const health = ensureHealth(provider);
    await recordQueueStateEvent({ id: requestId, task, provider, status: 'running', docId, userId });

    for (let retry = 0; retry <= maxRetries; retry++) {
      const attemptStart = Date.now();
      health.requests += 1;
      try {
        let result;
        if (providerInvoker) {
          result = await providerInvoker(provider, { model, messages, temperature, maxCompletionTokens, retry });
        } else if (provider === 'gemini') {
          const systemInstruction = messages.find((m) => m.role === 'system')?.content || '';
          const prompt = messages
            .filter((m) => m.role !== 'system')
            .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
            .join('\n\n');
          const responseFormat = jsonSchema
            ? { type: 'text', mime_type: 'application/json', schema: jsonSchema }
            : jsonMode
              ? { type: 'text', mime_type: 'application/json' }
              : null;
          const res = await generateInteractionText({
            systemInstruction,
            prompt,
            model,
            responseFormat,
            thinkingLevel,
          });
          const reportedTokens = Number.isFinite(Number(res.tokens)) && Number(res.tokens) > 0 ? Number(res.tokens) : 0;
          result = { text: res.text, tokens: reportedTokens };
        } else if (provider === 'groq') {
          result = await callOpenAICompatible(
            'https://api.groq.com/openai/v1/chat/completions',
            { Authorization: `Bearer ${key}` },
            model,
            messages,
            temperature,
            maxCompletionTokens,
            { jsonMode: Boolean(jsonMode || jsonSchema) }
          );
        } else {
          const headers = { Authorization: `Bearer ${key}` };
          if (process.env.OPENROUTER_SITE_URL) headers['HTTP-Referer'] = process.env.OPENROUTER_SITE_URL;
          result = await callOpenAICompatible(
            'https://openrouter.ai/api/v1/chat/completions',
            headers,
            model,
            messages,
            temperature,
            maxCompletionTokens,
            { jsonMode: Boolean(jsonMode || jsonSchema) }
          );
        }

        if (!result?.text) throw Object.assign(new Error('Empty response'), { status: 502 });

        const latencyMs = Math.max(0, Date.now() - attemptStart);
        health.successes += 1;
        health.consecutiveFailures = 0;
        health.lastLatencyMs = latencyMs;
        health.lastSuccessAt = new Date().toISOString();
        health.lastError = null;
        health.lastErrorType = null;

        attempts.push({ provider, model, retry, ok: true, latency_ms: latencyMs });
        const fallbackOccurred = pIdx > 0 && attempts.some((a) => !a.ok && a.provider !== provider);

        await recordProviderCallEvent({
          requestId,
          provider,
          model,
          task,
          success: true,
          retries: retry,
          tokens: result.tokens || 0,
          estimatedInput,
          reservedOutput: maxCompletionTokens,
          docId,
          userId,
        });
        await recordQueueStateEvent({ id: requestId, task, provider, status: 'completed', docId, userId });

        const payload = {
          provider,
          model,
          text: result.text,
          tokens: result.tokens || 0,
          fallback_occurred: fallbackOccurred,
          attempted_providers: attempts,
          cache_hit: false,
        };
        if (llmCacheKey) {
          appCache.set(llmCacheKey, payload, {
            namespace: 'llm',
            userId,
            docId: docId || 'global',
            ttlMs: cacheTtlMs,
          });
        }
        return payload;
      } catch (err) {
        const latencyMs = Math.max(0, Date.now() - attemptStart);
        const cls = classifyProviderError(err);
        const safeErrorMessage = sanitizeProviderErrorMessage(err, cls);
        lastSafeErrorMessage = safeErrorMessage;
        lastClassification = cls.type;

        health.failures += 1;
        health.consecutiveFailures += 1;
        health.lastLatencyMs = latencyMs;
        health.lastError = safeErrorMessage;
        health.lastErrorType = cls.type;
        health.lastFailureAt = new Date().toISOString();

        if (cls.triggerCooldown) {
          const cdMs =
            cls.type === 'permanent_auth' || cls.type === 'model_not_found'
              ? Math.max(getCooldownMs(), 5 * 60 * 1000)
              : getCooldownMs();
          cooldownUntil.set(provider, Date.now() + cdMs);
        }

        attempts.push({
          provider,
          model,
          retry,
          ok: false,
          latency_ms: latencyMs,
          error_type: cls.type,
          status: cls.status,
          error: safeErrorMessage,
        });

        await recordProviderCallEvent({
          requestId,
          provider,
          model,
          task,
          success: false,
          retries: retry,
          estimatedInput,
          reservedOutput: maxCompletionTokens,
          errorStatus: cls.type,
          docId,
          userId,
        });

        // Bounded exponential backoff ONLY for retryable transient errors
        if (cls.retryable && retry < maxRetries) {
          const delayMs = Math.min(250 * Math.pow(2, retry), 1500);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        // Otherwise stop retrying this provider and fall back to the next one
        await recordQueueStateEvent({ id: requestId, task, provider, status: 'failed', docId, userId });
        break;
      }
    }
  }

  throw new AIRoutingError(lastSafeErrorMessage || 'All configured AI providers failed.', {
    attempts,
    classification: lastClassification,
  });
}
