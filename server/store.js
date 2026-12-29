// PostgreSQL persistence bridge with in-memory fallback when SQL_* env vars are not configured.
// To connect a real database, provision AI Studio Cloud SQL from the integrations menu.
import crypto from 'node:crypto';
import { isDbConfigured } from '../src/db/index.ts';
import * as pgRepo from '../src/db/repository.ts';

const memSessions = new Map();
const memDocuments = new Map();
const memExecutions = new Map();
const memExecutionsByHash = new Map();
const memComparisons = new Map();
const memChats = new Map();
const memUsageByDoc = new Map();
const memDisagreementReviews = new Map();
const memEvaluationRuns = new Map();
const memAiHistory = [];
const memCompanies = new Map();
let nextCompanyId = 1;

const nowIso = () => new Date().toISOString();

function userKey(userId, id) {
  return `${userId}::${id}`;
}

export async function upsertCompany(userId, name, defaultCurrency = null) {
  if (isDbConfigured) return pgRepo.upsertCompany(userId, name, defaultCurrency);
  const clean = String(name || '').trim();
  if (!clean) return null;
  const normalized = clean.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normalized) return null;
  const key = userKey(userId, normalized);
  if (!memCompanies.has(key)) {
    memCompanies.set(key, { id: nextCompanyId++, userId, name: clean, normalizedName: normalized, defaultCurrency });
  }
  return memCompanies.get(key).id;
}

export async function createSessionRecord(userId, name, description = null) {
  if (isDbConfigured) return pgRepo.createSessionRecord(userId, name, description);
  const ts = nowIso();
  const row = {
    id: crypto.randomUUID(),
    userId,
    name: String(name || '').slice(0, 160),
    description,
    status: 'active',
    created_at: ts,
    updated_at: ts,
  };
  memSessions.set(userKey(userId, row.id), row);
  const { userId: _u, ...pub } = row;
  return pub;
}

export async function listSessionRecords(userId) {
  if (isDbConfigured) return pgRepo.listSessionRecords(userId);
  return [...memSessions.values()]
    .filter((s) => s.userId === userId)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .map(({ userId: _u, ...pub }) => pub);
}

export async function getSessionRecord(userId, sessionId) {
  if (isDbConfigured) return pgRepo.getSessionRecord(userId, sessionId);
  const row = memSessions.get(userKey(userId, sessionId));
  if (!row) return null;
  const { userId: _u, ...pub } = row;
  return pub;
}

export async function updateSessionRecord(userId, sessionId, updates = {}) {
  if (isDbConfigured) return pgRepo.updateSessionRecord(userId, sessionId, updates);
  const row = memSessions.get(userKey(userId, sessionId));
  if (!row) return null;
  if (typeof updates.name === 'string' && updates.name.trim()) row.name = updates.name.trim().slice(0, 160);
  if (updates.description !== undefined) row.description = updates.description;
  if (typeof updates.status === 'string') row.status = updates.status;
  row.updated_at = nowIso();
  const { userId: _u, ...pub } = row;
  return pub;
}

export async function deleteSessionRecord(userId, sessionId) {
  if (isDbConfigured) return pgRepo.deleteSessionRecord(userId, sessionId);
  const deleted = memSessions.delete(userKey(userId, sessionId));
  if (deleted) {
    for (const [k, d] of memDocuments.entries()) {
      if (d.userId === userId && d.session_id === sessionId) memDocuments.delete(k);
    }
  }
  return deleted;
}

export async function createDocumentRecord(userId, sessionId, payload = {}) {
  if (isDbConfigured) return pgRepo.createDocumentRecord(userId, sessionId, payload);
  const session = memSessions.get(userKey(userId, sessionId));
  if (!session) return null;
  const fileName = String(payload.file_name || payload.title || '').trim().slice(0, 255);
  const row = {
    id: crypto.randomUUID(),
    userId,
    session_id: sessionId,
    execution_id: payload.execution_id ? String(payload.execution_id) : null,
    title: String(payload.title || fileName).slice(0, 200),
    company: String(payload.company || '').trim().slice(0, 160),
    document_type: String(payload.document_type || 'other').slice(0, 60),
    fiscal_year: String(payload.fiscal_year || '').slice(0, 20),
    fiscal_period: String(payload.fiscal_period || 'FY').slice(0, 20),
    file_name: fileName,
    file_size: Number(payload.file_size) || 0,
    file_mime_type: String(payload.file_mime_type || '').slice(0, 120),
    source: String(payload.source || '').slice(0, 500),
    status: String(payload.status || 'pending').slice(0, 30),
    notes: payload.notes ? String(payload.notes) : null,
    created_at: nowIso(),
  };
  memDocuments.set(userKey(userId, row.id), row);
  session.updated_at = nowIso();
  const { userId: _u, ...pub } = row;
  return pub;
}

export async function listSessionDocumentRecords(userId, sessionId) {
  if (isDbConfigured) return pgRepo.listSessionDocumentRecords(userId, sessionId);
  if (!memSessions.has(userKey(userId, sessionId))) return null;
  return [...memDocuments.values()]
    .filter((d) => d.userId === userId && d.session_id === sessionId)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map(({ userId: _u, ...pub }) => pub);
}

export async function deleteDocumentRecord(userId, documentId) {
  if (isDbConfigured) return pgRepo.deleteDocumentRecord(userId, documentId);
  return memDocuments.delete(userKey(userId, documentId));
}

export async function saveExecutionRecord(userId, executionId, result, contentHash = null, sessionId = null) {
  if (isDbConfigured) return pgRepo.saveExecutionRecord(userId, executionId, result, contentHash, sessionId);
  const key = userKey(userId, executionId);
  const existing = memExecutions.get(key);
  const resolvedHash = contentHash ?? existing?.contentHash ?? null;
  const resolvedSession = sessionId ?? existing?.sessionId ?? null;
  memExecutions.set(key, {
    userId,
    executionId,
    sessionId: resolvedSession,
    contentHash: resolvedHash,
    updatedAt: Date.now(),
    result,
  });
  if (resolvedHash) memExecutionsByHash.set(userKey(userId, resolvedHash), result);
}

export async function getExecutionRecord(userId, executionId) {
  if (isDbConfigured) return pgRepo.getExecutionRecord(userId, executionId);
  return memExecutions.get(userKey(userId, executionId))?.result || null;
}

export async function getLatestExecutionRecord(userId) {
  if (isDbConfigured) return pgRepo.getLatestExecutionRecord(userId);
  const items = [...memExecutions.values()]
    .filter((e) => e.userId === userId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return items[0]?.result || null;
}

export async function listExecutionRecords(userId, limit = 100) {
  if (isDbConfigured) return pgRepo.listExecutionRecords(userId, limit);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
  return [...memExecutions.values()]
    .filter((e) => e.userId === userId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, safeLimit)
    .map((e) => e.result)
    .filter(Boolean);
}

export async function getExecutionByHash(userId, contentHash) {
  if (isDbConfigured) return pgRepo.getExecutionByHash(userId, contentHash);
  return memExecutionsByHash.get(userKey(userId, contentHash)) || null;
}

export async function saveComparisonRecord(userId, result, comparisonId = null) {
  if (isDbConfigured) return pgRepo.saveComparisonRecord(userId, result, comparisonId);
  const id = comparisonId || crypto.randomUUID();
  const stored = { ...result, comparison_id: id, created_at: result.created_at || nowIso() };
  memComparisons.set(userKey(userId, id), {
    userId,
    comparisonId: id,
    comparisonKind: String(result.comparison_kind || 'peer'),
    createdAt: Date.now(),
    result: stored,
  });
  return id;
}

export async function getComparisonRecord(userId, comparisonId) {
  if (isDbConfigured) return pgRepo.getComparisonRecord(userId, comparisonId);
  return memComparisons.get(userKey(userId, comparisonId))?.result || null;
}

export async function listComparisonRecords(userId, { comparisonKind = null, limit = 50 } = {}) {
  if (isDbConfigured) return pgRepo.listComparisonRecords(userId, { comparisonKind, limit });
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  return [...memComparisons.values()]
    .filter((c) => c.userId === userId && (!comparisonKind || c.comparisonKind === comparisonKind))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, safeLimit)
    .map((c) => c.result);
}

export async function getChatHistoryMessages(userId, executionId) {
  if (isDbConfigured) return pgRepo.getChatHistoryMessages(userId, executionId);
  return memChats.get(userKey(userId, executionId)) || [];
}

export async function appendChatTurn(userId, executionId, userQuestion, assistantAnswer, provider, citations) {
  if (isDbConfigured) return pgRepo.appendChatTurn(userId, executionId, userQuestion, assistantAnswer, provider, citations);
  const key = userKey(userId, executionId);
  const list = memChats.get(key) || [];
  const ts = nowIso();
  list.push(
    { role: 'user', content: userQuestion, created_at: ts },
    { role: 'assistant', content: assistantAnswer, provider, citations, created_at: ts },
  );
  memChats.set(key, list);
  return list;
}

export async function clearChatHistoryMessages(userId, executionId) {
  if (isDbConfigured) return pgRepo.clearChatHistoryMessages(userId, executionId);
  memChats.delete(userKey(userId, executionId));
}

export async function recordGeneratedReport(userId, executionId, reportType, format, filename, byteSize) {
  if (isDbConfigured) return pgRepo.recordGeneratedReport(userId, executionId, reportType, format, filename, byteSize);
  return { recorded: true, warning: null };
}

export async function recordDisagreementReview(userId, executionId, entry = {}) {
  if (isDbConfigured) return pgRepo.recordDisagreementReview(userId, executionId, entry);
  const exec = memExecutions.get(userKey(userId, executionId));
  if (!exec) {
    const err = new Error('Execution not found for authenticated user.');
    err.status = 404;
    throw err;
  }
  const key = userKey(userId, executionId);
  const list = memDisagreementReviews.get(key) || [];
  const reviewId = String(entry.review_id || crypto.randomUUID());
  const disagreementId = String(entry.disagreement_id || '');
  const itemId = entry.item_id ? String(entry.item_id) : null;
  const status = entry.status === 'open' ? 'open' : 'reviewed';
  const note = entry.note ? String(entry.note).slice(0, 2000) : null;
  const reviewedBy = entry.reviewed_by ? String(entry.reviewed_by).slice(0, 200) : null;
  const reviewerUid = entry.reviewer_uid ? String(entry.reviewer_uid).slice(0, 200) : null;

  const existing = list.find(
    (r) =>
      r.review_id === reviewId ||
      (r.disagreement_id === disagreementId &&
        r.item_id === itemId &&
        r.status === status &&
        r.note === note &&
        r.reviewer_uid === reviewerUid),
  );
  if (existing) {
    return { ...existing, duplicate_prevented: true };
  }

  const saved = {
    review_id: reviewId,
    execution_id: executionId,
    disagreement_id: disagreementId,
    item_id: itemId,
    status,
    note,
    reviewed_by: reviewedBy,
    reviewer_uid: reviewerUid,
    reviewed_at: entry.reviewed_at ? String(entry.reviewed_at) : nowIso(),
    duplicate_prevented: false,
  };
  list.unshift(saved);
  memDisagreementReviews.set(key, list);
  return saved;
}

export async function listDisagreementReviews(userId, executionId) {
  if (isDbConfigured) return pgRepo.listDisagreementReviews(userId, executionId);
  return memDisagreementReviews.get(userKey(userId, executionId)) || [];
}

export async function saveEvaluationRunRecord(userId, runRecord = {}) {
  if (isDbConfigured) {
    const saved = await pgRepo.saveAiEvaluationRun(userId, runRecord);
    return { saved, backend: 'postgresql', durable: true, duplicate_prevented: Boolean(saved?.duplicate_prevented) };
  }
  const key = String(userId);
  const list = memEvaluationRuns.get(key) || [];
  const runId = String(runRecord.run_id || crypto.randomUUID());
  const existing = list.find((r) => r.run_id === runId);
  if (existing) {
    return { saved: { ...existing, duplicate_prevented: true }, backend: 'in_memory', durable: false, duplicate_prevented: true };
  }
  const entry = { ...runRecord, run_id: runId };
  list.unshift(entry);
  if (list.length > 25) list.length = 25;
  memEvaluationRuns.set(key, list);
  return { saved: { ...entry, duplicate_prevented: false }, backend: 'in_memory', durable: false, duplicate_prevented: false };
}

export async function getLatestEvaluationRunRecord(userId) {
  if (isDbConfigured) return pgRepo.getLatestAiEvaluationRun(userId);
  const list = memEvaluationRuns.get(String(userId)) || [];
  return list[0] || null;
}

export async function listEvaluationRunRecords(userId, limit = 15) {
  if (isDbConfigured) return pgRepo.listAiEvaluationRuns(userId, limit);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 15, 25));
  const list = memEvaluationRuns.get(String(userId)) || [];
  return list.slice(0, safeLimit);
}

export function resetEvaluationRunsMemoryForTests() {
  memEvaluationRuns.clear();
}

function usageKey(docId, userId) {
  return userKey(userId ?? 'anon', docId);
}

function getOrInitUsage(docId, userId) {
  const key = usageKey(docId, userId);
  let row = memUsageByDoc.get(key);
  if (!row) {
    row = {
      userId: userId ?? null,
      docId,
      total_requests: 0,
      successful_requests: 0,
      failed_requests: 0,
      retry_count: 0,
      total_tokens: 0,
      cache_hits: 0,
      cache_misses: 0,
      processing_duration_seconds: 0,
    };
    memUsageByDoc.set(key, row);
  }
  return row;
}

export async function recordCacheEvent(hit, docId = null, userId = null) {
  if (isDbConfigured) return pgRepo.recordCacheEvent(hit, docId, userId);
  if (!docId) return;
  const row = getOrInitUsage(docId, userId);
  if (hit) row.cache_hits += 1;
  else row.cache_misses += 1;
}

export async function recordDurationEvent(docId, seconds, userId = null) {
  if (isDbConfigured) return pgRepo.recordDurationEvent(docId, seconds, userId);
  if (!docId) return;
  const row = getOrInitUsage(docId, userId);
  row.processing_duration_seconds += Math.max(0, Number(seconds) || 0);
}

export async function recordProviderCallEvent(event) {
  if (isDbConfigured) return pgRepo.recordProviderCallEvent(event);
  memAiHistory.unshift({
    id: event.requestId || crypto.randomUUID(),
    userId: event.userId ?? null,
    executionId: event.docId ?? null,
    task: event.task || 'ai_call',
    provider: event.provider ?? null,
    model: event.model ?? null,
    status: event.success ? 'completed' : event.errorStatus || 'failed',
    success: event.success,
    retries: event.retries || 0,
    tokens: event.tokens || 0,
    estimatedInputTokens: event.estimatedInput || 0,
    reservedOutputTokens: event.reservedOutput || 0,
    errorStatus: event.errorStatus ?? null,
    createdAt: Date.now(),
  });
  if (memAiHistory.length > 500) memAiHistory.length = 500;
  if (event.docId) {
    const row = getOrInitUsage(event.docId, event.userId);
    row.total_requests += 1;
    if (event.success) row.successful_requests += 1;
    else row.failed_requests += 1;
    row.retry_count += event.retries || 0;
    row.total_tokens += event.tokens || 0;
  }
}

export async function recordQueueStateEvent(entry) {
  if (isDbConfigured) return pgRepo.recordQueueStateEvent(entry);
  memAiHistory.unshift({
    id: entry.id,
    userId: entry.userId ?? null,
    executionId: entry.docId ?? null,
    task: entry.task,
    provider: entry.provider ?? null,
    status: entry.status,
    success: null,
    createdAt: Date.now(),
  });
  if (memAiHistory.length > 500) memAiHistory.length = 500;
}

export async function getUsageStats(docId = null, userId = null) {
  if (isDbConfigured) return pgRepo.getUsageStats(docId, userId);
  if (docId) {
    const r = memUsageByDoc.get(usageKey(docId, userId));
    return {
      total_requests: r?.total_requests ?? 0,
      successful_requests: r?.successful_requests ?? 0,
      failed_requests: r?.failed_requests ?? 0,
      retry_count: r?.retry_count ?? 0,
      total_tokens: r?.total_tokens ?? 0,
      cache_hits: r?.cache_hits ?? 0,
      cache_misses: r?.cache_misses ?? 0,
      processing_duration_seconds: r?.processing_duration_seconds ?? 0,
    };
  }
  const agg = {
    total_requests: 0,
    successful_requests: 0,
    failed_requests: 0,
    retry_count: 0,
    total_tokens: 0,
    cache_hits: 0,
    cache_misses: 0,
    processing_duration_seconds: 0,
  };
  for (const r of memUsageByDoc.values()) {
    if (userId != null && r.userId !== userId) continue;
    agg.total_requests += r.total_requests;
    agg.successful_requests += r.successful_requests;
    agg.failed_requests += r.failed_requests;
    agg.retry_count += r.retry_count;
    agg.total_tokens += r.total_tokens;
    agg.cache_hits += r.cache_hits;
    agg.cache_misses += r.cache_misses;
    agg.processing_duration_seconds += r.processing_duration_seconds;
  }
  return agg;
}

export async function getProviderUsageStats(userId = null) {
  if (isDbConfigured) return pgRepo.getProviderUsageStats(userId);
  const dayAgo = Date.now() - 86400000;
  const minuteAgo = Date.now() - 60000;
  const out = {};
  for (const r of memAiHistory) {
    if (userId != null && r.userId !== userId) continue;
    if (r.createdAt < dayAgo || !r.provider || r.success === null) continue;
    if (!out[r.provider]) {
      out[r.provider] = {
        requests: 0,
        requests_last_minute: 0,
        requests_last_24h: 0,
        estimated_input_tokens: 0,
        reserved_output_tokens: 0,
        usage_reports: 0,
        reported_tokens_last_minute: 0,
        total_tokens: 0,
        token_usage_available: false,
        successes: 0,
        failures: 0,
        retries: 0,
        status: r.success ? 'healthy' : r.errorStatus || 'error',
        remaining_requests: null,
        remaining_tokens: null,
      };
    }
    const p = out[r.provider];
    p.requests += 1;
    p.requests_last_24h += 1;
    const isRecent = r.createdAt >= minuteAgo;
    if (isRecent) p.requests_last_minute += 1;
    p.estimated_input_tokens += r.estimatedInputTokens || 0;
    p.reserved_output_tokens += r.reservedOutputTokens || 0;
    if (r.tokens > 0) {
      p.total_tokens += r.tokens;
      p.usage_reports += 1;
      p.token_usage_available = true;
      if (isRecent) p.reported_tokens_last_minute += r.tokens;
    }
    if (r.success) p.successes += 1;
    else p.failures += 1;
    p.retries += r.retries || 0;
  }
  return out;
}

export async function listQueueStateEvents(userId = null, limit = 50) {
  if (isDbConfigured) return pgRepo.listQueueStateEvents(userId, limit);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
  return memAiHistory
    .filter((r) => userId == null || r.userId === userId)
    .slice(0, safeLimit)
    .map((r) => ({
      id: r.id,
      task: r.task,
      provider: r.provider,
      status: r.status,
      updated_at: new Date(r.createdAt).toISOString(),
    }));
}
