// Sliding-window rate limiter & concurrency guard for MarketPulse API endpoints.
// Uses per-user keys when authenticated and IP-based keys for unauthenticated traffic.
// Returns HTTP 429 with Retry-After and X-RateLimit-* headers without blocking normal research flows.

const WINDOW_BUCKETS = new Map(); // bucketKey -> number[] (timestamps)
const ACTIVE_CONCURRENCY = new Map(); // groupKey -> number
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

const metrics = {
  allowed: 0,
  limited: 0,
  concurrency_rejected: 0,
  byPolicy: {},
};

let lastCleanup = Date.now();
function cleanupOldBuckets(now) {
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  const maxAge = 15 * 60 * 1000;
  for (const [key, list] of WINDOW_BUCKETS.entries()) {
    const kept = list.filter((ts) => now - ts < maxAge);
    if (kept.length === 0) WINDOW_BUCKETS.delete(key);
    else WINDOW_BUCKETS.set(key, kept);
  }
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function resolveRateLimitKey(req, policyName) {
  const userId = req.dbUser?.id ?? req.user?.uid ?? null;
  if (userId !== null && userId !== undefined && userId !== '') {
    return `${policyName}:user:${userId}`;
  }
  return `${policyName}:ip:${getClientIp(req)}`;
}

export const RATE_LIMIT_POLICIES = {
  general: {
    name: 'general',
    maxRequests: Math.max(30, Number(process.env.RATE_LIMIT_GENERAL_MAX) || 180),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(10, Number(process.env.RATE_LIMIT_GENERAL_CONCURRENT) || 40),
  },
  auth: {
    name: 'auth',
    maxRequests: Math.max(15, Number(process.env.RATE_LIMIT_AUTH_MAX) || 60),
    windowMs: 60 * 1000,
    maxConcurrent: 20,
  },
  upload: {
    name: 'upload',
    maxRequests: Math.max(4, Number(process.env.RATE_LIMIT_UPLOAD_MAX) || 15),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(1, Number(process.env.RATE_LIMIT_UPLOAD_CONCURRENT) || 3),
  },
  chat: {
    name: 'chat',
    maxRequests: Math.max(10, Number(process.env.RATE_LIMIT_CHAT_MAX) || 40),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(2, Number(process.env.RATE_LIMIT_CHAT_CONCURRENT) || 5),
  },
  llm: {
    name: 'llm',
    maxRequests: Math.max(8, Number(process.env.RATE_LIMIT_LLM_MAX) || 30),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(2, Number(process.env.RATE_LIMIT_LLM_CONCURRENT) || 4),
  },
  query: {
    name: 'query',
    maxRequests: Math.max(15, Number(process.env.RATE_LIMIT_QUERY_MAX) || 60),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(3, Number(process.env.RATE_LIMIT_QUERY_CONCURRENT) || 8),
  },
  report: {
    name: 'report',
    maxRequests: Math.max(6, Number(process.env.RATE_LIMIT_REPORT_MAX) || 25),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(2, Number(process.env.RATE_LIMIT_REPORT_CONCURRENT) || 4),
  },
  evaluation: {
    name: 'evaluation',
    maxRequests: Math.max(2, Number(process.env.RATE_LIMIT_EVAL_MAX) || 6),
    windowMs: 60 * 1000,
    maxConcurrent: 1,
  },
  mutation: {
    name: 'mutation',
    maxRequests: Math.max(10, Number(process.env.RATE_LIMIT_MUTATION_MAX) || 30),
    windowMs: 60 * 1000,
    maxConcurrent: Math.max(2, Number(process.env.RATE_LIMIT_MUTATION_CONCURRENT) || 6),
  },
};

function recordMetric(policyName, outcome) {
  if (!metrics.byPolicy[policyName]) {
    metrics.byPolicy[policyName] = { allowed: 0, limited: 0, concurrency_rejected: 0 };
  }
  metrics.byPolicy[policyName][outcome] += 1;
  metrics[outcome] += 1;
}

export function checkRateLimit(key, policy) {
  const now = Date.now();
  cleanupOldBuckets(now);
  const windowStart = now - policy.windowMs;
  const list = (WINDOW_BUCKETS.get(key) || []).filter((ts) => ts > windowStart);

  if (list.length >= policy.maxRequests) {
    const oldest = list[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + policy.windowMs - now) / 1000));
    WINDOW_BUCKETS.set(key, list);
    return {
      allowed: false,
      remaining: 0,
      limit: policy.maxRequests,
      resetAt: oldest + policy.windowMs,
      retryAfterSec,
    };
  }

  list.push(now);
  WINDOW_BUCKETS.set(key, list);
  return {
    allowed: true,
    remaining: Math.max(0, policy.maxRequests - list.length),
    limit: policy.maxRequests,
    resetAt: now + policy.windowMs,
    retryAfterSec: 0,
  };
}

export function createRateLimiter(policyOrName, { timeoutMs = 0 } = {}) {
  const policy = typeof policyOrName === 'string'
    ? (RATE_LIMIT_POLICIES[policyOrName] || RATE_LIMIT_POLICIES.general)
    : policyOrName;

  return (req, res, next) => {
    const key = resolveRateLimitKey(req, policy.name);
    const result = checkRateLimit(key, policy);

    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
    res.setHeader('X-RateLimit-Policy', policy.name);

    if (!result.allowed) {
      recordMetric(policy.name, 'limited');
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        detail: `Too many ${policy.name} requests. Please wait ${result.retryAfterSec}s before trying again.`,
        error: 'rate_limit_exceeded',
        policy: policy.name,
        retry_after_seconds: result.retryAfterSec,
        limit: result.limit,
        window_seconds: Math.round(policy.windowMs / 1000),
      });
    }

    const active = ACTIVE_CONCURRENCY.get(key) || 0;
    if (policy.maxConcurrent && active >= policy.maxConcurrent) {
      recordMetric(policy.name, 'concurrency_rejected');
      res.setHeader('Retry-After', '2');
      return res.status(429).json({
        detail: `Too many concurrent ${policy.name} requests. Please wait for an in-flight request to finish.`,
        error: 'concurrency_limit_exceeded',
        policy: policy.name,
        retry_after_seconds: 2,
        max_concurrent: policy.maxConcurrent,
      });
    }

    ACTIVE_CONCURRENCY.set(key, active + 1);
    recordMetric(policy.name, 'allowed');

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = ACTIVE_CONCURRENCY.get(key) || 1;
      if (cur <= 1) ACTIVE_CONCURRENCY.delete(key);
      else ACTIVE_CONCURRENCY.set(key, cur - 1);
    };

    res.on('finish', release);
    res.on('close', release);

    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        if (!res.headersSent) {
          release();
          res.status(504).json({
            detail: `Request exceeded the ${Math.round(timeoutMs / 1000)}s timeout for ${policy.name}.`,
            error: 'request_timeout',
          });
        }
      }, timeoutMs);
      res.on('finish', () => clearTimeout(timer));
      res.on('close', () => clearTimeout(timer));
    }

    next();
  };
}

export function resetRateLimitsForTests() {
  WINDOW_BUCKETS.clear();
  ACTIVE_CONCURRENCY.clear();
}

export function getRateLimitStatus() {
  return {
    policies: RATE_LIMIT_POLICIES,
    active_buckets: WINDOW_BUCKETS.size,
    active_concurrent_keys: ACTIVE_CONCURRENCY.size,
    totals: {
      allowed: metrics.allowed,
      limited: metrics.limited,
      concurrency_rejected: metrics.concurrency_rejected,
    },
    by_policy: { ...metrics.byPolicy },
  };
}
