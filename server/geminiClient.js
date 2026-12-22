// Shared server-side @google/genai client for embeddings (gemini-embedding-2)
// and text analysis (gemini-helium via Interactions API).
import { GoogleGenAI } from '@google/genai';

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const DEFAULT_TEXT_MODEL = 'gemini-helium';

let cachedClient = null;
let cachedKey = '';

export function isGeminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
}

export function getGeminiClient() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = apiKey;
  }
  return cachedClient;
}

function extractHttpStatus(err) {
  const direct = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  if (Number.isInteger(direct) && direct >= 100) return direct;
  const msg = String(err?.message || '');
  const match = msg.match(/\b(429|500|502|503|504)\b/);
  return match ? Number(match[1]) : null;
}

function isRetryableError(err) {
  const status = extractHttpStatus(err);
  return status === 429 || (status !== null && status >= 500 && status <= 504);
}

function getRetryAfterMs(err, maxDelayMs) {
  const raw = err?.headers?.['retry-after'] ?? err?.response?.headers?.['retry-after'] ?? err?.retryAfter;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.round(seconds * 1000), maxDelayMs);
  }
  return null;
}

export async function retryTransient(fn, { maxRetries = 2, baseDelayMs = 200, maxDelayMs = 2000 } = {}) {
  let attempt = 0;
  let lastErr = null;
  while (attempt <= maxRetries) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !isRetryableError(err)) throw err;
      const retryAfter = getRetryAfterMs(err, maxDelayMs);
      const backoff = retryAfter ?? Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      await new Promise((resolve) => setTimeout(resolve, backoff));
      attempt += 1;
    }
  }
  throw lastErr;
}

export async function embedTextsWithProgress(
  texts,
  { batchSize = 32, maxRetries = 2, baseDelayMs = 200, maxDelayMs = 2000, embedFn = null } = {},
) {
  const activeEmbed = embedFn || (async (batch) => {
    const ai = getGeminiClient();
    if (!ai) throw Object.assign(new Error('GEMINI_API_KEY is not configured.'), { status: 0 });
    return ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: batch,
    });
  });

  if (!embedFn && !getGeminiClient()) {
    return {
      vectors: [],
      failed_batches: [],
      embedded_count: 0,
      total_count: Array.isArray(texts) ? texts.length : 0,
      model: null,
      dimensions: null,
      status: 'embeddings_unavailable',
      reason: 'GEMINI_API_KEY is not configured.',
    };
  }

  const clean = (texts || []).map((t) => String(t || '').trim().slice(0, 8000));
  if (!clean.length) {
    return {
      vectors: [],
      failed_batches: [],
      embedded_count: 0,
      total_count: 0,
      model: EMBEDDING_MODEL,
      dimensions: null,
      status: 'ok',
      reason: null,
    };
  }

  const safeBatchSize = Math.max(1, Math.min(Number(batchSize) || 32, 100));
  const vectors = new Array(clean.length).fill(null);
  const failedBatches = [];
  let embeddedCount = 0;
  let dimensions = null;

  for (let i = 0; i < clean.length; i += safeBatchSize) {
    const batch = clean.slice(i, i + safeBatchSize).map((t) => t || ' ');
    const batchIndex = Math.floor(i / safeBatchSize);
    try {
      const result = await retryTransient(() => activeEmbed(batch), {
        maxRetries,
        baseDelayMs,
        maxDelayMs,
      });
      const embeddings = result?.embeddings || [];
      if (embeddings.length !== batch.length) {
        failedBatches.push({
          batch_index: batchIndex,
          start: i,
          count: batch.length,
          error: `Expected ${batch.length} embeddings, received ${embeddings.length}.`,
        });
        continue;
      }
      let batchValid = true;
      for (let j = 0; j < embeddings.length; j++) {
        const values = Array.isArray(embeddings[j]?.values) && embeddings[j].values.length
          ? embeddings[j].values
          : null;
        if (!values || !values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          batchValid = false;
          continue;
        }
        vectors[i + j] = values;
        embeddedCount += 1;
        if (dimensions === null) dimensions = values.length;
      }
      if (!batchValid) {
        failedBatches.push({
          batch_index: batchIndex,
          start: i,
          count: batch.length,
          error: 'One or more vectors in batch had missing or non-numeric dimensions.',
        });
      }
    } catch (err) {
      failedBatches.push({
        batch_index: batchIndex,
        start: i,
        count: batch.length,
        error: err?.message || 'Embedding batch request failed.',
      });
    }
  }

  let status = 'ok';
  let reason = null;
  if (embeddedCount === 0) {
    status = 'embeddings_failed';
    reason = failedBatches[0]?.error || 'No embeddings could be generated.';
  } else if (failedBatches.length > 0 || embeddedCount < clean.length) {
    status = 'partially_embedded';
    reason = `${embeddedCount}/${clean.length} chunk(s) embedded; ${failedBatches.length} batch(es) failed (${failedBatches[0]?.error || 'partial failure'}).`;
  }

  return {
    vectors,
    failed_batches: failedBatches,
    embedded_count: embeddedCount,
    total_count: clean.length,
    model: embeddedCount > 0 ? EMBEDDING_MODEL : null,
    dimensions,
    status,
    reason,
  };
}

export async function embedTexts(texts, options = {}) {
  const res = await embedTextsWithProgress(texts, options);
  if (res.status !== 'ok') {
    return {
      vectors: [],
      model: res.model,
      dimensions: res.dimensions,
      status: res.status === 'partially_embedded' ? 'embeddings_partial_or_failed' : res.status,
      reason: res.reason,
    };
  }
  return {
    vectors: res.vectors,
    model: res.model,
    dimensions: res.dimensions,
    status: 'ok',
    reason: null,
  };
}

export async function generateInteractionText({ systemInstruction, prompt, model = DEFAULT_TEXT_MODEL }) {
  const ai = getGeminiClient();
  if (!ai) throw new Error('GEMINI_API_KEY is not configured.');
  const interaction = await retryTransient(() => ai.interactions.create({
    model,
    system_instruction: systemInstruction,
    input: prompt,
    store: false,
  }));
  const rawTokens =
    interaction?.usage?.total_tokens ??
    interaction?.usage_metadata?.total_token_count ??
    interaction?.usageMetadata?.totalTokenCount ??
    null;
  const tokens = rawTokens !== null && Number.isFinite(Number(rawTokens)) ? Number(rawTokens) : null;
  return {
    text: interaction?.output_text || '',
    model,
    provider: 'gemini',
    tokens,
  };
}
