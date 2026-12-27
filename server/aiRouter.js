// Server-side multi-provider AI router (Groq -> Gemini via @google/genai -> OpenRouter).
import crypto from 'node:crypto';
import { recordProviderCallEvent, recordQueueStateEvent } from './store.js';
import { generateInteractionText, DEFAULT_TEXT_MODEL, EMBEDDING_MODEL, isGeminiConfigured } from './geminiClient.js';

export class AIRoutingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AIRoutingError';
  }
}

const cooldownUntil = new Map();

function getTimeoutMs() {
  const sec = Number(process.env.AI_PROVIDER_TIMEOUT_SECONDS);
  return (Number.isFinite(sec) && sec >= 1 ? sec : 45) * 1000;
}

function getCooldownMs() {
  const sec = Number(process.env.AI_ROUTER_429_COOLDOWN_SECONDS);
  return (Number.isFinite(sec) && sec >= 1 ? sec : 30) * 1000;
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
  const map = {
    groq: { provider: 'groq', configured: Boolean(getProviderKey('groq')), model: getProviderModel('groq') },
    gemini: { provider: 'gemini', configured: isGeminiConfigured(), model: getProviderModel('gemini'), embedding_model: EMBEDDING_MODEL },
    openrouter: { provider: 'openrouter', configured: Boolean(getProviderKey('openrouter')), model: getProviderModel('openrouter') },
  };
  return order.map((p) => map[p]);
}

export function hasConfiguredProvider() {
  return CLOUD_PROVIDERS.some((p) => Boolean(getProviderKey(p)));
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
  } = {}
) {
  const requestId = crypto.randomUUID();
  const now = Date.now();
  const estimatedInput = estimateTokens(messages);
  const route = getProviderOrder().filter((p) => {
    if (!getProviderKey(p)) return false;
    return now >= (cooldownUntil.get(p) || 0);
  });

  if (!route.length) {
    await recordQueueStateEvent({ id: requestId, task, provider: null, status: 'no_provider_configured', docId, userId });
    throw new AIRoutingError('No AI provider API key is configured or all providers are cooling down.');
  }

  let lastError = null;
  for (const provider of route) {
    const key = getProviderKey(provider);
    const model = getProviderModel(provider);
    await recordQueueStateEvent({ id: requestId, task, provider, status: 'running', docId, userId });
    try {
      let result;
      if (provider === 'gemini') {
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
      if (!result.text) throw new Error('Empty response');
      await recordProviderCallEvent({
        requestId,
        provider,
        model,
        task,
        success: true,
        tokens: result.tokens,
        estimatedInput,
        reservedOutput: maxCompletionTokens,
        docId,
        userId,
      });
      await recordQueueStateEvent({ id: requestId, task, provider, status: 'completed', docId, userId });
      return { provider, model, text: result.text, tokens: result.tokens };
    } catch (err) {
      lastError = err;
      if (err.status === 429) cooldownUntil.set(provider, Date.now() + getCooldownMs());
      await recordProviderCallEvent({
        requestId,
        provider,
        model,
        task,
        success: false,
        estimatedInput,
        reservedOutput: maxCompletionTokens,
        errorStatus: err.status === 429 ? 'rate_limited' : 'error',
        docId,
        userId,
      });
      await recordQueueStateEvent({ id: requestId, task, provider, status: 'failed', docId, userId });
    }
  }

  throw new AIRoutingError(lastError?.message || 'All configured AI providers failed.');
}
