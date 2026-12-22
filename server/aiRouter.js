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

export function providerConfiguration() {
  return [
    { provider: 'groq', configured: Boolean(getProviderKey('groq')), model: getProviderModel('groq') },
    { provider: 'gemini', configured: isGeminiConfigured(), model: getProviderModel('gemini'), embedding_model: EMBEDDING_MODEL },
    { provider: 'openrouter', configured: Boolean(getProviderKey('openrouter')), model: getProviderModel('openrouter') },
  ];
}

export function hasConfiguredProvider() {
  return ['groq', 'gemini', 'openrouter'].some((p) => Boolean(getProviderKey(p)));
}

function estimateTokens(messages) {
  const chars = (messages || []).reduce((sum, m) => sum + String(m.content || '').length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

async function callOpenAICompatible(url, headers, model, messages, temperature, maxTokens) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), getTimeoutMs());
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
      signal: controller.signal,
    });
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

export async function complete(docId, task, { messages, temperature = 0.2, maxCompletionTokens = 1200, userId = null } = {}) {
  const requestId = crypto.randomUUID();
  const now = Date.now();
  const estimatedInput = estimateTokens(messages);
  const route = ['gemini', 'groq', 'openrouter'].filter((p) => {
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
        const res = await generateInteractionText({ systemInstruction, prompt, model });
        const reportedTokens = Number.isFinite(Number(res.tokens)) && Number(res.tokens) > 0 ? Number(res.tokens) : 0;
        result = { text: res.text, tokens: reportedTokens };
      } else if (provider === 'groq') {
        result = await callOpenAICompatible(
          'https://api.groq.com/openai/v1/chat/completions',
          { Authorization: `Bearer ${key}` },
          model,
          messages,
          temperature,
          maxCompletionTokens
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
          maxCompletionTokens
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
