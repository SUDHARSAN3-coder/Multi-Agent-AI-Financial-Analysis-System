import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  AIRoutingError,
  classifyProviderError,
  complete,
  getProviderHealth,
  getProviderOrder,
  redactSecrets,
  resetProviderCooldownsForTests,
  sanitizeProviderErrorMessage,
} from '../server/aiRouter.js';
import { retryTransient } from '../server/geminiClient.js';

const ENV_KEYS = [
  'AI_PROVIDER_ORDER',
  'PREFERRED_AI_PROVIDER',
  'AI_PROVIDER_MAX_RETRIES',
  'AI_ROUTER_429_COOLDOWN_SECONDS',
  'AI_PROVIDER_TIMEOUT_SECONDS',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
];

let savedEnv = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  resetProviderCooldownsForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetProviderCooldownsForTests();
});

function makeHttpError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

test('classifyProviderError handles 400, 401, 403, 404, 408, 422, 429, and 5xx accurately', () => {
  assert.deepEqual(classifyProviderError(makeHttpError(400)), {
    type: 'invalid_request',
    status: 400,
    retryable: false,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(422)), {
    type: 'invalid_request',
    status: 422,
    retryable: false,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(401)), {
    type: 'permanent_auth',
    status: 401,
    retryable: false,
    triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(403)), {
    type: 'permanent_auth',
    status: 403,
    retryable: false,
    triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(404)), {
    type: 'model_not_found',
    status: 404,
    retryable: false,
    triggerCooldown: true,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(408)), {
    type: 'timeout',
    status: 408,
    retryable: true,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(429)), {
    type: 'rate_limited',
    status: 429,
    retryable: false,
    triggerCooldown: true,
  });

  for (const status of [500, 502, 503, 504, 520, 529]) {
    assert.deepEqual(classifyProviderError(makeHttpError(status)), {
      type: 'transient_server',
      status,
      retryable: true,
      triggerCooldown: false,
    });
  }

  // AbortError / timeout / network / empty response / message-based 404 / unknown
  const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  assert.deepEqual(classifyProviderError(abortErr), {
    type: 'timeout',
    status: 504,
    retryable: true,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(new Error('Model xyz not found')), {
    type: 'model_not_found',
    status: 404,
    retryable: false,
    triggerCooldown: true,
  });
  // Explicit HTTP 400 mentioning model not found remains invalid_request
  assert.deepEqual(classifyProviderError(makeHttpError(400, 'model foo not found')), {
    type: 'invalid_request',
    status: 400,
    retryable: false,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(new Error('fetch failed ECONNRESET')), {
    type: 'network',
    status: 503,
    retryable: true,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(makeHttpError(502, 'Empty response')), {
    type: 'empty_response',
    status: 502,
    retryable: true,
    triggerCooldown: false,
  });
  assert.deepEqual(classifyProviderError(new Error('weird unexpected failure')), {
    type: 'unknown',
    status: null,
    retryable: false,
    triggerCooldown: false,
  });
});

test('401 and 403 auth failures skip retries, apply >=5min cooldown, and fall back', async () => {
  process.env.AI_PROVIDER_ORDER = 'gemini,groq,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '2';
  process.env.AI_ROUTER_429_COOLDOWN_SECONDS = '15';
  process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForHealthCheck00001';
  process.env.GROQ_API_KEY = 'gsk_fakeKeyForHealthCheck00002';
  process.env.OPENROUTER_API_KEY = 'sk-fakeKeyForHealthCheck00003';

  const calls = [];
  const res1 = await complete('doc-auth', 'stage2_auth_401', {
    messages: [{ role: 'user', content: 'hi' }],
    providerInvoker: async (provider) => {
      calls.push(provider);
      if (provider === 'gemini') {
        throw makeHttpError(401, 'Invalid key AIzaSySecretDoNotLeak9999999999');
      }
      if (provider === 'groq') {
        throw makeHttpError(403, 'Forbidden with gsk_SecretGroqDoNotLeak999');
      }
      return { text: 'ok_openrouter', tokens: 7 };
    },
  });

  assert.equal(res1.provider, 'openrouter');
  assert.equal(res1.fallback_occurred, true);
  assert.deepEqual(calls, ['gemini', 'groq', 'openrouter']);
  assert.equal(res1.attempted_providers[0].error_type, 'permanent_auth');
  assert.equal(res1.attempted_providers[1].error_type, 'permanent_auth');
  assert.equal(res1.attempted_providers[0].error.includes('AIzaSy'), false);
  assert.equal(res1.attempted_providers[1].error.includes('gsk_'), false);

  const health = getProviderHealth();
  const geminiHealth = health.providers.find((p) => p.provider === 'gemini');
  const groqHealth = health.providers.find((p) => p.provider === 'groq');
  assert.equal(geminiHealth.health_status, 'cooling_down');
  assert.equal(groqHealth.health_status, 'cooling_down');
  assert.ok(geminiHealth.cooldown_remaining_seconds >= 295);
  assert.ok(groqHealth.cooldown_remaining_seconds >= 295);

  // Subsequent call skips both cooling providers and goes directly to openrouter
  const secondCalls = [];
  const res2 = await complete('doc-auth', 'stage2_auth_after_cooldown', {
    messages: [{ role: 'user', content: 'hi again' }],
    providerInvoker: async (provider) => {
      secondCalls.push(provider);
      return { text: 'ok_direct', tokens: 3 };
    },
  });
  assert.equal(res2.provider, 'openrouter');
  assert.equal(res2.fallback_occurred, false);
  assert.deepEqual(secondCalls, ['openrouter']);
});

test('404 model_not_found skips retries, applies >=5min cooldown, and falls back', async () => {
  process.env.AI_PROVIDER_ORDER = 'groq,gemini,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '2';
  process.env.AI_ROUTER_429_COOLDOWN_SECONDS = '10';
  process.env.GROQ_API_KEY = 'gsk_fakeKeyForHealthCheck00001';
  process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForHealthCheck00002';

  const calls = [];
  const res = await complete('doc-404', 'stage2_404', {
    messages: [{ role: 'user', content: 'test' }],
    providerInvoker: async (provider) => {
      calls.push(provider);
      if (provider === 'groq') throw makeHttpError(404, 'Model deprecated or missing');
      return { text: 'gemini_ok', tokens: 5 };
    },
  });

  assert.equal(res.provider, 'gemini');
  assert.equal(res.fallback_occurred, true);
  assert.deepEqual(calls, ['groq', 'gemini']);
  assert.equal(res.attempted_providers[0].error_type, 'model_not_found');
  assert.equal(res.attempted_providers[0].status, 404);

  const groqHealth = getProviderHealth().providers.find((p) => p.provider === 'groq');
  assert.equal(groqHealth.health_status, 'cooling_down');
  assert.ok(groqHealth.cooldown_remaining_seconds >= 295);

  const secondCalls = [];
  await complete('doc-404', 'stage2_404_skip', {
    messages: [{ role: 'user', content: 'test2' }],
    providerInvoker: async (provider) => {
      secondCalls.push(provider);
      return { text: 'gemini_ok_2', tokens: 5 };
    },
  });
  assert.deepEqual(secondCalls, ['gemini']);
});

test('429 rate_limited skips retries, uses configured cooldown, and falls back', async () => {
  process.env.AI_PROVIDER_ORDER = 'gemini,groq,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '2';
  process.env.AI_ROUTER_429_COOLDOWN_SECONDS = '45';
  process.env.GEMINI_API_KEY = 'AIzaSyFakeKeyForHealthCheck00001';
  process.env.GROQ_API_KEY = 'gsk_fakeKeyForHealthCheck00002';

  const calls = [];
  const res = await complete('doc-429', 'stage2_429', {
    messages: [{ role: 'user', content: 'test' }],
    providerInvoker: async (provider) => {
      calls.push(provider);
      if (provider === 'gemini') throw makeHttpError(429, 'Quota exceeded');
      return { text: 'groq_ok', tokens: 4 };
    },
  });

  assert.equal(res.provider, 'groq');
  assert.equal(res.fallback_occurred, true);
  assert.deepEqual(calls, ['gemini', 'groq']);
  assert.equal(res.attempted_providers[0].error_type, 'rate_limited');

  const geminiHealth = getProviderHealth().providers.find((p) => p.provider === 'gemini');
  assert.equal(geminiHealth.health_status, 'cooling_down');
  assert.ok(geminiHealth.cooldown_remaining_seconds >= 40 && geminiHealth.cooldown_remaining_seconds <= 46);
});

test('5xx and 408 transient errors retry with bounded limit and succeed on recovery', async () => {
  process.env.AI_PROVIDER_ORDER = 'gemini,groq,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '2';

  let attempts = 0;
  const res = await complete('doc-5xx', 'stage2_5xx_recover', {
    messages: [{ role: 'user', content: 'test' }],
    providerInvoker: async (provider, { retry }) => {
      attempts += 1;
      assert.equal(provider, 'gemini');
      if (retry === 0) throw makeHttpError(503, 'Service unavailable');
      if (retry === 1) throw makeHttpError(408, 'Request timeout');
      return { text: 'recovered', tokens: 6 };
    },
  });

  assert.equal(res.provider, 'gemini');
  assert.equal(res.fallback_occurred, false);
  assert.equal(attempts, 3);
  assert.equal(res.attempted_providers.length, 3);
  assert.equal(res.attempted_providers[0].error_type, 'transient_server');
  assert.equal(res.attempted_providers[1].error_type, 'timeout');
  assert.equal(res.attempted_providers[2].ok, true);
});

test('persistent 503 respects AI_PROVIDER_MAX_RETRIES cap and then falls back', async () => {
  process.env.AI_PROVIDER_ORDER = 'gemini,groq,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '1';

  const calls = [];
  const res = await complete('doc-limit', 'stage2_retry_limit', {
    messages: [{ role: 'user', content: 'test' }],
    providerInvoker: async (provider, { retry }) => {
      calls.push(`${provider}:${retry}`);
      if (provider === 'gemini') throw makeHttpError(503, 'Overloaded');
      return { text: 'groq_saved_it', tokens: 8 };
    },
  });

  assert.deepEqual(calls, ['gemini:0', 'gemini:1', 'groq:0']);
  assert.equal(res.provider, 'groq');
  assert.equal(res.fallback_occurred, true);
  assert.equal(res.attempted_providers.filter((a) => a.provider === 'gemini' && !a.ok).length, 2);
});

test('getProviderOrder respects AI_PROVIDER_ORDER over PREFERRED_AI_PROVIDER and default order', () => {
  assert.deepEqual(getProviderOrder(), ['gemini', 'groq', 'openrouter']);

  process.env.PREFERRED_AI_PROVIDER = 'openrouter';
  assert.deepEqual(getProviderOrder(), ['openrouter', 'gemini', 'groq']);

  process.env.AI_PROVIDER_ORDER = 'groq, invalid, groq, openrouter';
  assert.deepEqual(getProviderOrder(), ['groq', 'openrouter', 'gemini']);
});

test('all providers unavailable throws AIRoutingError with no_provider_available', async () => {
  // Case 1: unconfigured (no API keys, no providerInvoker)
  await assert.rejects(
    () => complete('doc-none', 'stage2_unconfigured', { messages: [{ role: 'user', content: 'hi' }] }),
    (err) => {
      assert.ok(err instanceof AIRoutingError);
      assert.equal(err.classification, 'no_provider_available');
      assert.equal(err.attempts.length, 3);
      assert.ok(err.attempts.every((a) => a.skipped && a.reason === 'unconfigured'));
      return true;
    },
  );

  // Case 2: all providers placed into cooldown via providerInvoker
  process.env.AI_PROVIDER_ORDER = 'gemini,groq,openrouter';
  process.env.AI_PROVIDER_MAX_RETRIES = '0';
  await assert.rejects(
    () =>
      complete('doc-all-429', 'stage2_trip_all', {
        messages: [{ role: 'user', content: 'hi' }],
        providerInvoker: async () => {
          throw makeHttpError(429, 'Rate limited sk-SecretToken123456789');
        },
      }),
    (err) => {
      assert.ok(err instanceof AIRoutingError);
      assert.equal(err.classification, 'rate_limited');
      assert.equal(err.message.includes('sk-SecretToken'), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      complete('doc-all-cooling', 'stage2_all_cooling', {
        messages: [{ role: 'user', content: 'hi' }],
        providerInvoker: async () => {
          throw new Error('Should not be invoked while cooling down');
        },
      }),
    (err) => {
      assert.ok(err instanceof AIRoutingError);
      assert.equal(err.classification, 'no_provider_available');
      assert.ok(err.attempts.every((a) => a.skipped && a.reason === 'cooling_down'));
      return true;
    },
  );
});

test('redactSecrets and sanitizeProviderErrorMessage strip API keys and raw upstream details', () => {
  const raw = 'Error calling https://api.example.com?api_key=AIzaSySecret1234567890&token=abc123 Authorization: Bearer supersecret gsk_LiveKey999 sk-OpenRouter999';
  const redacted = redactSecrets(raw);
  assert.equal(redacted.includes('AIzaSySecret1234567890'), false);
  assert.equal(redacted.includes('abc123'), false);
  assert.equal(redacted.includes('supersecret'), false);
  assert.equal(redacted.includes('gsk_LiveKey999'), false);
  assert.equal(redacted.includes('sk-OpenRouter999'), false);

  const safeMsg = sanitizeProviderErrorMessage(makeHttpError(401, raw));
  assert.equal(safeMsg, 'Provider authentication failed (HTTP 401).');
  assert.equal(safeMsg.includes('AIzaSy'), false);
});

test('geminiClient retryTransient retries 408 and 529 but stops immediately on 404', async () => {
  let calls = 0;
  const ok = await retryTransient(
    async (attempt) => {
      calls += 1;
      if (attempt === 0) throw makeHttpError(408, 'HTTP 408 timeout');
      if (attempt === 1) throw makeHttpError(529, 'HTTP 529 overloaded');
      return 'ok';
    },
    { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
  );
  assert.equal(ok, 'ok');
  assert.equal(calls, 3);

  let notFoundCalls = 0;
  await assert.rejects(
    () =>
      retryTransient(
        async () => {
          notFoundCalls += 1;
          throw makeHttpError(404, 'HTTP 404 model not found');
        },
        { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
      ),
    /404/,
  );
  assert.equal(notFoundCalls, 1);
});
