// Quantitative Retrieval Quality Evaluation Suite.
// Measures Recall@K, Precision@K, MRR, Evidence Relevance, Citation Accuracy, and Period Match Accuracy.
import { vectorStore, tokenizeForSearch } from './vectorStore.js';

function normalizePeriod(value) {
  return String(value || '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function tokenOverlapFraction(expectedText, actualText) {
  const expected = new Set(tokenizeForSearch(expectedText));
  if (!expected.size) return 0;
  const actual = new Set(tokenizeForSearch(actualText));
  let hits = 0;
  for (const t of expected) {
    if (actual.has(t)) hits += 1;
  }
  return hits / expected.size;
}

export async function evaluateRetrieval(testCases, { userId, topK = 5, mode = 'hybrid' } = {}) {
  if (!Array.isArray(testCases) || !testCases.length) {
    return {
      status: 'no_cases',
      total_queries: 0,
      metrics: {},
      per_query: [],
    };
  }

  const perQuery = [];
  let recallSum = 0;
  let precisionSum = 0;
  let mrrSum = 0;
  let evidenceSum = 0;
  let citationHits = 0;
  let citationTotal = 0;
  let periodQueries = 0;
  let periodMatchSum = 0;

  const docChunksCache = new Map();
  const getCachedDocChunks = async (docId) => {
    const key = String(docId);
    if (!docChunksCache.has(key)) {
      docChunksCache.set(key, await vectorStore.getDocumentChunks(userId, key));
    }
    return docChunksCache.get(key);
  };

  for (const tc of testCases) {
    const query = String(tc.query || '').trim();
    if (!query) continue;
    const filters = tc.filters || {};
    const expectedPages = new Set((tc.expected_pages || []).map(Number).filter(Number.isFinite));
    const expectedSheets = new Set((tc.expected_sheets || []).map((s) => String(s).toLowerCase()));
    const expectedDocIds = new Set(tc.expected_document_ids || []);
    const expectedPhrases = Array.isArray(tc.expected_evidence) ? tc.expected_evidence : [];
    const expectedPeriod = tc.expected_period || filters.period || null;

    const searchOut = await vectorStore.search(query, { userId, filters, topK, mode });
    const retrieved = searchOut.results || [];

    const isRelevant = (chunk) => {
      if (expectedDocIds.size && !expectedDocIds.has(chunk.document_id)) return false;
      if (expectedPages.size && chunk.page !== null && expectedPages.has(Number(chunk.page))) return true;
      if (expectedSheets.size && chunk.sheet && expectedSheets.has(String(chunk.sheet).toLowerCase())) return true;
      if (!expectedPages.size && !expectedSheets.size && expectedPhrases.length) {
        return expectedPhrases.some((p) => chunk.text.toLowerCase().includes(String(p).toLowerCase()) || tokenOverlapFraction(p, chunk.text) >= 0.6);
      }
      if (!expectedPages.size && !expectedSheets.size && !expectedPhrases.length && expectedDocIds.size) {
        return expectedDocIds.has(chunk.document_id);
      }
      return false;
    };

    const relevantFlags = retrieved.map(isRelevant);
    const hitCount = relevantFlags.filter(Boolean).length;
    const totalExpected = Math.max(1, expectedPages.size + expectedSheets.size + (!expectedPages.size && !expectedSheets.size ? expectedDocIds.size || expectedPhrases.length || 1 : 0));

    const recalledKeys = new Set();
    for (let i = 0; i < retrieved.length; i++) {
      if (!relevantFlags[i]) continue;
      const c = retrieved[i];
      if (expectedPages.size && expectedPages.has(Number(c.page))) recalledKeys.add(`p:${c.page}`);
      else if (expectedSheets.size && c.sheet) recalledKeys.add(`s:${String(c.sheet).toLowerCase()}`);
      else if (expectedDocIds.size) recalledKeys.add(`d:${c.document_id}`);
      else recalledKeys.add(`c:${c.id}`);
    }

    const recall = Math.min(1, recalledKeys.size / totalExpected);
    const precision = retrieved.length ? hitCount / retrieved.length : 0;
    const firstRelIdx = relevantFlags.findIndex(Boolean);
    const rr = firstRelIdx >= 0 ? 1 / (firstRelIdx + 1) : 0;

    let evidenceRelevance = 0;
    if (expectedPhrases.length && retrieved.length) {
      const combined = retrieved.map((r) => r.text).join('\n');
      const phraseScores = expectedPhrases.map((p) =>
        combined.toLowerCase().includes(String(p).toLowerCase()) ? 1 : tokenOverlapFraction(p, combined)
      );
      evidenceRelevance = phraseScores.reduce((s, x) => s + x, 0) / phraseScores.length;
    } else {
      evidenceRelevance = precision;
    }

    for (const c of retrieved) {
      citationTotal += 1;
      const docChunks = await getCachedDocChunks(c.document_id);
      const verified = docChunks.some(
        (rec) => rec.id === c.id && rec.source === c.source && rec.page === c.page && rec.sheet === c.sheet && rec.text === c.text
      );
      if (verified) citationHits += 1;
    }

    let periodMatch = null;
    if (expectedPeriod && retrieved.length) {
      periodQueries += 1;
      const normExpected = normalizePeriod(expectedPeriod);
      const matching = retrieved.filter((c) =>
        (c.periods || []).some((p) => normalizePeriod(p) === normExpected || normalizePeriod(p).includes(normExpected))
      ).length;
      periodMatch = matching / retrieved.length;
      periodMatchSum += periodMatch;
    }

    recallSum += recall;
    precisionSum += precision;
    mrrSum += rr;
    evidenceSum += evidenceRelevance;

    perQuery.push({
      query,
      retrieval_mode: searchOut.retrieval_mode,
      semantic_search_active: searchOut.semantic_search_active,
      vector_used: searchOut.vector_used,
      embedding_status: searchOut.embedding_status,
      embedding_error: searchOut.embedding_error,
      retrieved_count: retrieved.length,
      recall_at_k: Math.round(recall * 1000) / 1000,
      precision_at_k: Math.round(precision * 1000) / 1000,
      reciprocal_rank: Math.round(rr * 1000) / 1000,
      evidence_relevance: Math.round(evidenceRelevance * 1000) / 1000,
      period_match_accuracy: periodMatch !== null ? Math.round(periodMatch * 1000) / 1000 : null,
      top_citations: retrieved.slice(0, 3).map((c) => ({
        document_id: c.document_id,
        source: c.source,
        page: c.page,
        sheet: c.sheet,
        section: c.section,
        score: c.score,
      })),
    });
  }

  const n = Math.max(1, perQuery.length);
  return {
    status: 'completed',
    total_queries: perQuery.length,
    top_k: topK,
    requested_mode: mode,
    metrics: {
      recall_at_k: Math.round((recallSum / n) * 1000) / 1000,
      precision_at_k: Math.round((precisionSum / n) * 1000) / 1000,
      mrr: Math.round((mrrSum / n) * 1000) / 1000,
      evidence_relevance: Math.round((evidenceSum / n) * 1000) / 1000,
      citation_accuracy: citationTotal ? Math.round((citationHits / citationTotal) * 1000) / 1000 : 1,
      period_match_accuracy: periodQueries ? Math.round((periodMatchSum / periodQueries) * 1000) / 1000 : null,
    },
    store_stats: await vectorStore.stats(userId),
    per_query: perQuery,
  };
}
