// Deterministic, user- & document-isolated in-memory TTL LRU cache.
// Never shares cached values across users. Supports targeted invalidation
// when underlying documents, observations, or analyst reviews change.
import crypto from 'node:crypto';

const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_TTL_MS = {
  llm: Number(process.env.CACHE_TTL_LLM_MS) || 15 * 60 * 1000,         // 15 min
  embedding: Number(process.env.CACHE_TTL_EMBEDDING_MS) || 60 * 60 * 1000, // 60 min
  retrieval: Number(process.env.CACHE_TTL_RETRIEVAL_MS) || 10 * 60 * 1000, // 10 min
  query: Number(process.env.CACHE_TTL_QUERY_MS) || 5 * 60 * 1000,       // 5 min
  company: Number(process.env.CACHE_TTL_COMPANY_MS) || 10 * 60 * 1000,  // 10 min
  research: Number(process.env.CACHE_TTL_RESEARCH_MS) || 10 * 60 * 1000, // 10 min
};

export function hashCacheInput(input) {
  const canonical = stableStringify(input);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function stableStringify(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export class ScopedTTLCache {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
    this.entries = new Map(); // key -> { value, expiresAt, createdAt, namespace, userId, docId, version }
    this.inflight = new Map(); // key -> Promise
    this.docVersions = new Map(); // `${userId}::${docId}` -> number
    this.userVersions = new Map(); // `${userId}` -> number
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      expired: 0,
      evictions: 0,
      invalidations: 0,
      byNamespace: {},
    };
  }

  _bumpNs(namespace, field) {
    if (!this.stats.byNamespace[namespace]) {
      this.stats.byNamespace[namespace] = { hits: 0, misses: 0, sets: 0, invalidations: 0 };
    }
    this.stats.byNamespace[namespace][field] += 1;
  }

  getDocVersion(userId, docId) {
    if (userId == null || !docId) return 0;
    return this.docVersions.get(`${userId}::${docId}`) || 0;
  }

  getUserVersion(userId) {
    if (userId == null) return 0;
    return this.userVersions.get(String(userId)) || 0;
  }

  /**
   * Builds a strictly isolated deterministic cache key.
   * For non-embedding namespaces, userId is required so sensitive data never leaks across users.
   */
  buildKey(namespace, { userId = null, docId = null, payload }) {
    const isSharedEmbedding = namespace === 'embedding' && userId === null;
    if (!isSharedEmbedding && (userId === null || userId === undefined || userId === '')) {
      throw new Error(`Cache namespace "${namespace}" requires userId isolation.`);
    }
    const uVer = userId != null ? this.getUserVersion(userId) : 0;
    const dVer = userId != null && docId ? this.getDocVersion(userId, docId) : 0;
    const digest = hashCacheInput(payload);
    const userPart = isSharedEmbedding ? 'shared' : `u${encodeURIComponent(String(userId))}:uv${uVer}`;
    const docPart = docId ? `d${encodeURIComponent(String(docId))}:dv${dVer}` : 'd_none';
    return `${namespace}|${userPart}|${docPart}|${digest}`;
  }

  get(key, namespace = 'default') {
    const rec = this.entries.get(key);
    if (!rec) {
      this.stats.misses += 1;
      this._bumpNs(namespace, 'misses');
      return { hit: false, value: undefined, ageMs: 0 };
    }
    const now = Date.now();
    if (rec.expiresAt <= now) {
      this.entries.delete(key);
      this.stats.expired += 1;
      this.stats.misses += 1;
      this._bumpNs(namespace, 'misses');
      return { hit: false, value: undefined, ageMs: 0, expired: true };
    }
    // Check version freshness so stale financial data is never served
    if (rec.userId != null && rec.userVersion !== this.getUserVersion(rec.userId)) {
      this.entries.delete(key);
      this.stats.invalidations += 1;
      this.stats.misses += 1;
      this._bumpNs(namespace, 'misses');
      return { hit: false, value: undefined, ageMs: 0, stale: true };
    }
    if (rec.userId != null && rec.docId && rec.docVersion !== this.getDocVersion(rec.userId, rec.docId)) {
      this.entries.delete(key);
      this.stats.invalidations += 1;
      this.stats.misses += 1;
      this._bumpNs(namespace, 'misses');
      return { hit: false, value: undefined, ageMs: 0, stale: true };
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, rec);
    this.stats.hits += 1;
    this._bumpNs(namespace, 'hits');
    return {
      hit: true,
      value: structuredClone(rec.value),
      ageMs: now - rec.createdAt,
      expiresInMs: rec.expiresAt - now,
    };
  }

  set(key, value, { namespace = 'default', userId = null, docId = null, ttlMs = null } = {}) {
    const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0
      ? ttlMs
      : (DEFAULT_TTL_MS[namespace] || 5 * 60 * 1000);
    const now = Date.now();

    if (this.entries.has(key)) this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      // Prune expired entries first so hot valid entries are not prematurely evicted
      for (const [k, rec] of this.entries.entries()) {
        if (rec.expiresAt <= now) {
          this.entries.delete(k);
          this.stats.expired += 1;
        }
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
      this.stats.evictions += 1;
    }

    this.entries.set(key, {
      value: structuredClone(value),
      createdAt: now,
      expiresAt: now + effectiveTtl,
      namespace,
      userId,
      docId,
      userVersion: userId != null ? this.getUserVersion(userId) : 0,
      docVersion: userId != null && docId ? this.getDocVersion(userId, docId) : 0,
    });
    this.stats.sets += 1;
    this._bumpNs(namespace, 'sets');
    return key;
  }

  /**
   * Coalesces concurrent async misses for the exact same strictly scoped cache key.
   * Rejections are never cached and never leak across different user keys.
   */
  async getOrCompute(key, loader, options = {}) {
    const namespace = options.namespace || 'default';
    const cached = this.get(key, namespace);
    if (cached.hit) return { ...cached, value: cached.value, coalesced: false };
    if (this.inflight.has(key)) {
      const val = await this.inflight.get(key);
      return { hit: true, coalesced: true, value: structuredClone(val), ageMs: 0 };
    }
    const work = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        this.set(key, value, options);
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, work);
    const val = await work;
    return { hit: false, coalesced: false, value: structuredClone(val), ageMs: 0 };
  }

  invalidateDocument(userId, docId) {
    if (userId == null || !docId) return 0;
    const vKey = `${userId}::${docId}`;
    this.docVersions.set(vKey, (this.docVersions.get(vKey) || 0) + 1);
    let removed = 0;
    for (const [k, rec] of this.entries.entries()) {
      if (String(rec.userId) === String(userId) && String(rec.docId) === String(docId)) {
        this.entries.delete(k);
        removed += 1;
        this._bumpNs(rec.namespace, 'invalidations');
      }
    }
    this.stats.invalidations += removed;
    return removed;
  }

  invalidateUser(userId) {
    if (userId == null) return 0;
    const uKey = String(userId);
    this.userVersions.set(uKey, (this.userVersions.get(uKey) || 0) + 1);
    let removed = 0;
    for (const [k, rec] of this.entries.entries()) {
      if (String(rec.userId) === uKey) {
        this.entries.delete(k);
        removed += 1;
        this._bumpNs(rec.namespace, 'invalidations');
      }
    }
    this.stats.invalidations += removed;
    return removed;
  }

  clearAll() {
    const count = this.entries.size;
    this.entries.clear();
    this.inflight.clear();
    this.docVersions.clear();
    this.userVersions.clear();
    this.stats.invalidations += count;
    return count;
  }

  getStats() {
    const totalLookups = this.stats.hits + this.stats.misses;
    return {
      backend: 'in_memory_ttl_lru',
      persistent_across_restarts: false,
      max_entries: this.maxEntries,
      current_entries: this.entries.size,
      ttl_ms_config: { ...DEFAULT_TTL_MS },
      hits: this.stats.hits,
      misses: this.stats.misses,
      hit_rate_percent: totalLookups > 0 ? Math.round((this.stats.hits / totalLookups) * 1000) / 10 : 0,
      sets: this.stats.sets,
      expired: this.stats.expired,
      evictions: this.stats.evictions,
      invalidations: this.stats.invalidations,
      by_namespace: { ...this.stats.byNamespace },
    };
  }
}

export const appCache = new ScopedTTLCache({
  maxEntries: Math.max(100, Number(process.env.CACHE_MAX_ENTRIES) || 1500),
});
