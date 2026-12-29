// Shared server-side @google/genai client for embeddings (gemini-embedding-2)
// and text analysis (gemini-helium via Interactions API).
import { GoogleGenAI } from '@google/genai';

export const EMBEDDING_MODEL = 'gemini-embedding-2';
export const DEFAULT_TEXT_MODEL = 'gemini-helium';

export function resolveSharedEmbeddingConfig(env = process.env) {
  const configuredModel = String(env.EMBEDDING_MODEL ?? '').trim() || EMBEDDING_MODEL;
  const rawDim = String(env.EMBEDDING_DIM ?? '').trim();
  const parsedDim = rawDim ? Number(rawDim) : null;
  const dimIsInteger = parsedDim !== null && Number.isInteger(parsedDim);
  const dimValid = dimIsInteger && parsedDim > 0 && parsedDim <= 8192;

  if (rawDim && !dimValid) {
    return {
      compatible: false,
      status: 'invalid_embedding_dim',
      model: configuredModel,
      expected_model: EMBEDDING_MODEL,
      dimensions: null,
      error: `Invalid EMBEDDING_DIM "${rawDim}". Must be an integer between 1 and 8192.`,
    };
  }
  if (configuredModel !== EMBEDDING_MODEL) {
    return {
      compatible: false,
      status: 'embedding_model_mismatch',
      model: configuredModel,
      expected_model: EMBEDDING_MODEL,
      dimensions: dimValid ? parsedDim : null,
      error: `EMBEDDING_MODEL "${configuredModel}" does not match the active Node embedding model "${EMBEDDING_MODEL}". Refusing to mix incompatible vectors.`,
    };
  }
  if (!dimValid) {
    return {
      compatible: false,
      status: 'embedding_dim_missing',
      model: configuredModel,
      expected_model: EMBEDDING_MODEL,
      dimensions: null,
      error: 'EMBEDDING_DIM must be explicitly configured as a positive integer shared between Node and Python before generating live pgvector embeddings.',
    };
  }
  return {
    compatible: true,
    status: 'aligned',
    model: configuredModel,
    expected_model: EMBEDDING_MODEL,
    dimensions: parsedDim,
    error: null,
  };
}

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

function sanitizeGeminiError(err, fallback) {
  const raw = String(err?.message || '').trim();
  if (!raw) return fallback;
  return raw
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&]?(?:api[_-]?key|access[_-]?token|x-goog-api-key|key|token|secret))=([^\s&"'`,;}]+)/gi, '$1=[REDACTED]')
    .slice(0, 200);
}

function extractHttpStatus(err) {
  const direct = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  if (Number.isInteger(direct) && direct >= 100) return direct;
  const msg = String(err?.message || '');
  const match = msg.match(/\b(408|429|5\d{2})\b/);
  return match ? Number(match[1]) : null;
}

function isRetryableError(err) {
  const status = extractHttpStatus(err);
  return status === 408 || status === 429 || (status !== null && status >= 500 && status <= 599);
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
        error: sanitizeGeminiError(err, 'Embedding batch request failed.'),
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
  const clean = (texts || []).map((t) => String(t || '').trim().slice(0, 8000));
  const useCache = clean.length === 1 && !options.embedFn;
  let cacheKey = null;
  if (useCache) {
    const { appCache } = await import('./cache.js');
    cacheKey = appCache.buildKey('embedding', {
      userId: null,
      payload: { model: EMBEDDING_MODEL, text: clean[0] },
    });
    const hit = appCache.get(cacheKey, 'embedding');
    if (hit.hit) {
      return { ...hit.value, cache_hit: true };
    }
  }

  const res = await embedTextsWithProgress(texts, options);
  if (res.status !== 'ok') {
    return {
      vectors: [],
      model: res.model,
      dimensions: res.dimensions,
      status: res.status === 'partially_embedded' ? 'embeddings_partial_or_failed' : res.status,
      reason: res.reason,
      cache_hit: false,
    };
  }
  const out = {
    vectors: res.vectors,
    model: res.model,
    dimensions: res.dimensions,
    status: 'ok',
    reason: null,
    cache_hit: false,
  };
  if (useCache && cacheKey) {
    const { appCache } = await import('./cache.js');
    appCache.set(cacheKey, out, { namespace: 'embedding', userId: null });
  }
  return out;
}

function extractInteractionText(interaction) {
  if (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text;
  }
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const parts = [];
  for (const step of steps) {
    if (step?.type === 'model_output' && Array.isArray(step?.content)) {
      for (const block of step.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    } else if (step?.type === 'model_output' && typeof step?.text === 'string') {
      parts.push(step.text);
    }
  }
  return parts.join('');
}

export async function generateInteractionText({
  systemInstruction,
  prompt,
  model = DEFAULT_TEXT_MODEL,
  responseFormat = null,
  thinkingLevel = null,
}) {
  const ai = getGeminiClient();
  if (!ai) throw new Error('GEMINI_API_KEY is not configured.');
  const payload = {
    model,
    system_instruction: systemInstruction,
    input: prompt,
    store: false,
  };
  if (responseFormat && typeof responseFormat === 'object') {
    payload.response_format = responseFormat;
  }
  if (thinkingLevel && typeof thinkingLevel === 'string') {
    payload.generation_config = { thinking_level: thinkingLevel };
  }
  const interaction = await retryTransient(() => ai.interactions.create(payload));
  const rawTokens =
    interaction?.usage?.total_tokens ??
    interaction?.usage_metadata?.total_token_count ??
    interaction?.usageMetadata?.totalTokenCount ??
    null;
  const tokens = rawTokens !== null && Number.isFinite(Number(rawTokens)) ? Number(rawTokens) : null;
  return {
    text: extractInteractionText(interaction),
    model,
    provider: 'gemini',
    tokens,
    status: interaction?.status || 'completed',
  };
}

/**
 * Performs multimodal OCR on a scanned or low-text PDF using Gemini Interactions API.
 * Strictly server-side and invoked only when selectable PDF text extraction is insufficient.
 */
export async function ocrPdfWithGemini(pdfBuffer, { model = DEFAULT_TEXT_MODEL } = {}) {
  const ai = getGeminiClient();
  if (!ai) {
    return { status: 'unavailable', text: '', pages: [], error: 'GEMINI_API_KEY is not configured for OCR.' };
  }
  const bytes = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer || []);
  if (!bytes.length) {
    return { status: 'failed', text: '', pages: [], error: 'Empty PDF buffer supplied to OCR.' };
  }
  // Keep inline multimodal OCR bounded to reasonable upload sizes (<= 10 MB)
  if (bytes.length > 10 * 1024 * 1024) {
    return {
      status: 'skipped_size_limit',
      text: '',
      pages: [],
      error: 'Scanned PDF exceeds 10 MB inline OCR limit.',
    };
  }
  try {
    const base64Pdf = bytes.toString('base64');
    const interaction = await retryTransient(() =>
      ai.interactions.create({
        model,
        system_instruction:
          'You are an exact financial-document OCR engine. Transcribe EVERY visible page, financial statement heading, currency/unit line, table header, row label, footnote reference, and number verbatim. Preserve negative numbers in parentheses. Return strict JSON: { "pages": [ { "page": 1, "text": "..." } ] }. Never invent missing values.',
        input: [
          {
            type: 'document',
            mime_type: 'application/pdf',
            data: base64Pdf,
          },
          {
            type: 'text',
            text: 'Transcribe all pages and financial tables verbatim with exact page numbers.',
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              pages: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    page: { type: 'integer' },
                    text: { type: 'string' },
                  },
                  required: ['page', 'text'],
                },
              },
            },
            required: ['pages'],
          },
        },
        store: false,
      }),
    );
    const raw = extractInteractionText(interaction);
    const parsed = JSON.parse(String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());
    const pages = Array.isArray(parsed?.pages)
      ? parsed.pages
          .filter((p) => Number.isInteger(Number(p?.page)) && String(p?.text || '').trim())
          .map((p) => ({ page: Number(p.page), text: String(p.text).trim() }))
      : [];
    return {
      status: pages.length ? 'ok' : 'empty',
      text: pages.map((p) => p.text).join('\n\n'),
      pages,
      model,
      error: pages.length ? null : 'OCR returned no readable page text.',
    };
  } catch (err) {
    return {
      status: 'failed',
      text: '',
      pages: [],
      model,
      error: sanitizeGeminiError(err, 'Gemini OCR request failed.'),
    };
  }
}
